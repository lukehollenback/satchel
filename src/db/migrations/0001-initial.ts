import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";

// Raw DDL keeps the constraints readable. Every table gets an ULID id and the four audit columns
// (spec AC-D1), appended by `table()` so no table can forget them.

export const quoted = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(", ");

const STATUSES = quoted(["staged", "imported", "analyzed", "reviewed", "ignored"]);
const LICENSE_STATES = quoted(["unknown", "proposed", "confirmed"]);
const SOURCES = quoted(["human", "agent", "importer"]);
const TERM_VALUES = quoted(["yes", "no", "unknown"]);
const ARCHIVE_STATES = quoted(["queued", "held", "imported", "ignored", "failed"]);
const JOB_STATES = quoted(["queued", "running", "done", "failed"]);
const ASSET_KINDS = quoted([
  "sprite",
  "spritesheet",
  "tileset",
  "background",
  "icon",
  "texture",
  "material",
  "model",
  "animation",
  "hdri",
  "audio_sfx",
  "audio_music",
  "font",
  "ui",
  "vfx",
  "shader",
  "other",
]);

export function table(name: string, columns: string, constraints = ""): string {
  return `CREATE TABLE ${name} (
    id TEXT PRIMARY KEY,
    ${columns},
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL${constraints ? `,\n    ${constraints}` : ""}
  )`;
}

const STATEMENTS: readonly string[] = [
  table("collections", `name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE`),

  table(
    "licenses",
    `slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, version TEXT, publisher TEXT, spdx_id TEXT,
    url TEXT, text TEXT, credit_text TEXT, catalog_version TEXT,
    is_curated INTEGER NOT NULL DEFAULT 0 CHECK (is_curated IN (0, 1))`,
  ),

  table("term_definitions", `key TEXT NOT NULL UNIQUE, question TEXT NOT NULL`),

  table(
    "license_terms",
    `license_id TEXT NOT NULL REFERENCES licenses(id),
    term_key TEXT NOT NULL REFERENCES term_definitions(key),
    value TEXT NOT NULL CHECK (value IN (${TERM_VALUES})),
    note TEXT, source_text TEXT`,
    "UNIQUE (license_id, term_key)",
  ),

  table(
    "entitlements",
    `license_id TEXT NOT NULL REFERENCES licenses(id), store TEXT, account TEXT, order_ref TEXT,
    purchased_at TEXT, seats INTEGER, receipt TEXT, notes TEXT`,
  ),

  table(
    "packs",
    `collection_id TEXT REFERENCES collections(id), name TEXT NOT NULL, slug TEXT NOT NULL,
    description TEXT, vendor TEXT, source_url TEXT, version TEXT,
    root_path TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN (${STATUSES})),
    license_id TEXT REFERENCES licenses(id),
    license_state TEXT NOT NULL DEFAULT 'unknown' CHECK (license_state IN (${LICENSE_STATES})),
    entitlement_id TEXT REFERENCES entitlements(id)`,
  ),

  table(
    "archives",
    `path TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'archive' CHECK (kind IN ('archive', 'folder')),
    sha256 TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, mtime_ms INTEGER,
    file_count INTEGER NOT NULL DEFAULT 1,
    first_seen_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (${ARCHIVE_STATES})),
    error TEXT, failure TEXT CHECK (failure IN ('source_missing', 'source_changed')),
    kept_folders TEXT NOT NULL DEFAULT '[]',
    report TEXT, sidecar_path TEXT, sidecar_sha256 TEXT,
    sidecar_pending INTEGER NOT NULL DEFAULT 0 CHECK (sidecar_pending IN (0, 1)),
    sidecar_refused TEXT, sidecar_error TEXT,
    pack_id TEXT REFERENCES packs(id), possible_update_of TEXT REFERENCES packs(id)`,
  ),

  table(
    "archive_copies",
    `path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('archive', 'folder')),
    sha256 TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms INTEGER NOT NULL,
    file_count INTEGER NOT NULL`,
  ),

  table(
    "assets",
    `pack_id TEXT NOT NULL REFERENCES packs(id), name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN (${ASSET_KINDS})),
    description TEXT, style TEXT,
    status TEXT NOT NULL DEFAULT 'imported' CHECK (status IN (${STATUSES})),
    primary_file_id TEXT,
    license_id TEXT REFERENCES licenses(id),
    license_state TEXT CHECK (license_state IN (${LICENSE_STATES})),
    preview_path TEXT`,
  ),
  "CREATE INDEX assets_pack_id ON assets (pack_id)",

  table(
    "files",
    `pack_id TEXT NOT NULL REFERENCES packs(id), asset_id TEXT REFERENCES assets(id),
    rel_path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, mime TEXT,
    width INTEGER, height INTEGER, duration_ms INTEGER, frame_count INTEGER, frame_index INTEGER,
    form TEXT, texture_refs TEXT, missing INTEGER NOT NULL DEFAULT 0 CHECK (missing IN (0, 1))`,
    "UNIQUE (pack_id, rel_path)",
  ),
  "CREATE INDEX files_sha256 ON files (sha256)",
  "CREATE INDEX files_asset_id ON files (asset_id)",
  "CREATE INDEX files_rel_path_size ON files (rel_path, size)",

  table("tags", "name TEXT NOT NULL, category TEXT", "UNIQUE (name, category)"),

  table(
    "pack_tags",
    `pack_id TEXT NOT NULL REFERENCES packs(id), tag_id TEXT NOT NULL REFERENCES tags(id),
    source TEXT NOT NULL CHECK (source IN (${SOURCES})), confidence REAL`,
    "UNIQUE (pack_id, tag_id)",
  ),

  table(
    "asset_tags",
    `asset_id TEXT NOT NULL REFERENCES assets(id), tag_id TEXT NOT NULL REFERENCES tags(id),
    source TEXT NOT NULL CHECK (source IN (${SOURCES})), confidence REAL`,
    "UNIQUE (asset_id, tag_id)",
  ),

  // The latest write only. History lives in events.
  table(
    "provenance",
    `entity TEXT NOT NULL CHECK (entity IN ('pack', 'asset')), entity_id TEXT NOT NULL,
    field TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN (${SOURCES})), actor TEXT NOT NULL,
    confidence REAL, evidence TEXT, set_at TEXT NOT NULL, accepted_at TEXT`,
    "UNIQUE (entity, entity_id, field)",
  ),

  table(
    "license_evidence",
    `pack_id TEXT NOT NULL REFERENCES packs(id), license_id TEXT REFERENCES licenses(id),
    kind TEXT NOT NULL CHECK (kind IN ('license_file', 'url')),
    file_id TEXT REFERENCES files(id), url TEXT, note TEXT`,
  ),

  table(
    "events",
    `type TEXT NOT NULL, actor_source TEXT NOT NULL CHECK (actor_source IN (${SOURCES})),
    actor TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL, payload TEXT,
    ts TEXT NOT NULL`,
  ),

  table("users", `display_name TEXT NOT NULL, role TEXT NOT NULL`),

  table(
    "jobs",
    `type TEXT NOT NULL, payload TEXT,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN (${JOB_STATES})),
    attempts INTEGER NOT NULL DEFAULT 0, error TEXT, dedupe_key TEXT`,
  ),
  // Only one queued or running job may hold a dedupe key at a time.
  `CREATE UNIQUE INDEX jobs_dedupe_key ON jobs (dedupe_key)
    WHERE dedupe_key IS NOT NULL AND state IN ('queued', 'running')`,
];

async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of STATEMENTS) {
    await sql.raw(statement).execute(db);
  }
}

async function down(): Promise<void> {
  throw new Error("The initial migration cannot be reversed.");
}

export const initialMigration: Migration = { up, down };
