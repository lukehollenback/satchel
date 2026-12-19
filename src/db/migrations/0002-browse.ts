import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

// The helpers come from the frozen migration, so nobody changes them under this one either.
import { quoted, table } from "./0001-initial.ts";

const COPY_SOURCES = quoted(["pack_file", "web_page", "person", "sidecar"]);
const ATTEMPT_STATES = quoted(["saved", "unchanged", "refused", "failed"]);

const STATEMENTS: readonly string[] = [
  table(
    "license_copies",
    `license_id TEXT NOT NULL REFERENCES licenses(id),
    source TEXT NOT NULL CHECK (source IN (${COPY_SOURCES})),
    url TEXT, file_id TEXT REFERENCES files(id), sha256 TEXT NOT NULL, media_type TEXT NOT NULL,
    text TEXT, taken_at TEXT NOT NULL, taken_by TEXT NOT NULL`,
  ),
  // The same text can come twice, when a page goes back to it.
  "CREATE INDEX license_copies_license_id ON license_copies (license_id, taken_at)",

  table(
    "license_copy_attempts",
    `license_id TEXT NOT NULL UNIQUE REFERENCES licenses(id), url TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN (${ATTEMPT_STATES})), reason TEXT,
    tried_at TEXT NOT NULL`,
  ),

  table("inbox_dismissals", "item_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL"),

  table("preview_failures", "content_key TEXT NOT NULL UNIQUE, reason TEXT NOT NULL"),

  "ALTER TABLE packs ADD COLUMN confirmed_copy_id TEXT REFERENCES license_copies(id)",
  "ALTER TABLE assets ADD COLUMN confirmed_copy_id TEXT REFERENCES license_copies(id)",
  "ALTER TABLE assets ADD COLUMN grouped_by TEXT CHECK (grouped_by IN ('human'))",

  // Only a held archive has the numbers, and only a listed sidecar its content (spec §5.1, §6.3).
  "ALTER TABLE archives ADD COLUMN held_files INTEGER",
  "ALTER TABLE archives ADD COLUMN held_same_files INTEGER",
  "ALTER TABLE archives ADD COLUMN sidecar_listed TEXT",
  // They tell one occurrence in the Inbox from the next one with the same content (spec §11.1).
  "ALTER TABLE archives ADD COLUMN sidecar_noted_at TEXT",
  "ALTER TABLE archives ADD COLUMN failed_at TEXT",

  // What to do once more after a running job, because it was asked for meanwhile.
  "ALTER TABLE jobs ADD COLUMN next_payload TEXT",

  // Evidence from before was not looked at for this, so it is not marked.
  `ALTER TABLE license_evidence ADD COLUMN is_address_only INTEGER NOT NULL DEFAULT 0
    CHECK (is_address_only IN (0, 1))`,

  // What speaks for the license of a pack is read for each page of it.
  "CREATE INDEX license_evidence_pack_id ON license_evidence (pack_id)",
  // A merge looks for the last change of one asset (AC-U143). There is an event for each change.
  "CREATE INDEX events_entity_id ON events (entity_id, id)",

  // The packs of one license are looked up for its page and for each change to it.
  "CREATE INDEX assets_license_id ON assets (license_id, pack_id)",

  // The unique index starts with the asset, so finding the assets of a tag would read every row.
  "CREATE INDEX asset_tags_tag_id ON asset_tags (tag_id, asset_id)",

  // The values were checked where they come from. `row_no` is unique and keeps its value, because
  // the rowid of a table with a text key alone can change when the file is compacted.
  table(
    "asset_search",
    `row_no INTEGER NOT NULL UNIQUE, asset_id TEXT NOT NULL UNIQUE, pack_id TEXT NOT NULL,
    kind TEXT NOT NULL, status TEXT NOT NULL, license_state TEXT NOT NULL, name_key TEXT NOT NULL,
    has_preview INTEGER NOT NULL CHECK (has_preview IN (0, 1))`,
  ),
  `CREATE INDEX asset_search_facets
    ON asset_search (pack_id, kind, license_state, status, row_no)`,
  // Holds both, so that the many assets of a common tag are found without reading their rows.
  "CREATE INDEX asset_search_rows ON asset_search (asset_id, row_no)",
  "CREATE INDEX asset_search_names ON asset_search (pack_id, name_key, asset_id)",

  `CREATE VIRTUAL TABLE assets_fts USING fts5(
    name, tags, description, pack, paths, content='', contentless_delete=1,
    prefix='1 2'
  )`,
];

async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of STATEMENTS) {
    await sql.raw(statement).execute(db);
  }
}

async function down(): Promise<void> {
  throw new Error("The migration for browsing cannot be reversed.");
}

export const browseMigration: Migration = { up, down };
