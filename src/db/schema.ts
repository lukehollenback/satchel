import type { Generated } from "kysely";

/** Every table carries these, so each table type extends it. */
interface Audited {
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
}

/** Of the collections and of the vendors. */
export interface PackGroupsTable extends Audited {
  id: string;
  name: string;
  slug: string;
}

export interface PacksTable extends Audited {
  id: string;
  collection_id: string | null;
  vendor_id: string | null;
  name: string;
  slug: string;
  description: string | null;
  source_url: string | null;
  version: string | null;
  root_path: string;
  status: Generated<string>;
  license_id: string | null;
  license_state: Generated<string>;
  entitlement_id: string | null;
  /** When it last became `analyzed`, and with that ready for a review. Null when it never did. */
  ready_at: string | null;
  /**
   * Another number after each change of a value, a tag, a status, a main file or the assets, which
   * is what a review accepts (spec §10). Triggers of the database raise it, so nothing has to write
   * it, except when a pack gets another collection or vendor.
   */
  revision: Generated<number>;
  /** The newest copy of the license's text when a person confirmed it. */
  confirmed_copy_id: string | null;
}

export interface ArchivesTable extends Audited {
  id: string;
  path: string;
  kind: Generated<string>;
  sha256: string;
  size: number;
  mtime_ms: number | null;
  /** Files in a folder pack, and 1 for an archive. A rescan compares it to notice a change. */
  file_count: Generated<number>;
  first_seen_at: string;
  state: Generated<string>;
  error: string | null;
  /** Set when the import failed only because the archive moved or changed. A scan retries those. */
  failure: string | null;
  /** When the last import failed. Null unless the archive is failed. */
  failed_at: string | null;
  /** A JSON list of folders that this import may have made, but that were not its to remove. */
  kept_folders: Generated<string>;
  report: string | null;
  sidecar_path: string | null;
  /** The sidecar that was applied last. */
  sidecar_sha256: string | null;
  /** Set when a sidecar changed after one was applied. A person decides about it. */
  sidecar_pending: Generated<number>;
  /** The fingerprint of that sidecar, so that another change is noticed. Null when none is listed. */
  sidecar_listed: string | null;
  /** When a sidecar was last listed, refused or applied. A scan without news leaves it alone. */
  sidecar_noted_at: string | null;
  /** The fingerprint of the last sidecar that could not be used, so it is not tried again. */
  sidecar_refused: string | null;
  sidecar_error: string | null;
  /** What is known about the claims of the applied sidecar. Null when none was applied. */
  sidecar_trust: SidecarTrust | null;
  /** When they were lowered, because only a person can say them. */
  sidecar_claims_at: string | null;
  /** The sha256 of the sidecar that an export is putting there. Null when none is on its way. */
  sidecar_writing: string | null;
  /** Where in `downloads/` an export last made a file that a kill can leave behind, as on disk. */
  sidecar_hidden: string | null;
  /** The fingerprint of the sidecar that this file was to replace. Null when there was none. */
  sidecar_replaced: string | null;
  pack_id: string | null;
  possible_update_of: string | null;
  /** How many files a held archive has, and how many of them the pack has too. Null otherwise. */
  held_files: number | null;
  held_same_files: number | null;
}

/**
 * Whether a person has seen what a sidecar claims (spec §6.4). An older version that applied it did
 * not write that down, so it is `unknown`. It claimed nothing in vain with `none`, something that
 * was lowered with `lost`, and a person restored it with `settled`. An export wrote the content of a
 * `written` one, so nothing is in it that a person wrote into the file.
 */
export type SidecarTrust = "unknown" | "none" | "lost" | "settled" | "written";

/** Files in `downloads/` that were read once and hold what an archive at another path holds. */
export interface ArchiveCopiesTable extends Audited {
  id: string;
  path: string;
  kind: string;
  sha256: string;
  size: number;
  mtime_ms: number;
  file_count: number;
}

export interface AssetsTable extends Audited {
  id: string;
  pack_id: string;
  name: string;
  kind: string;
  description: string | null;
  style: string | null;
  status: Generated<string>;
  primary_file_id: string | null;
  license_id: string | null;
  license_state: string | null;
  preview_path: string | null;
  /** The same as on a pack, for a license of the asset's own. */
  confirmed_copy_id: string | null;
  /** `human` when a person split or merged it, or null. */
  grouped_by: string | null;
}

export interface FilesTable extends Audited {
  id: string;
  pack_id: string;
  asset_id: string | null;
  rel_path: string;
  sha256: string;
  size: number;
  mime: string | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  frame_count: number | null;
  frame_index: number | null;
  form: string | null;
  /** A JSON list of the pack's files that a model names, because grouping may run again later. */
  texture_refs: string | null;
  missing: Generated<number>;
  /** When it was last found missing. Null unless it is. */
  gone_at: string | null;
}

export interface TagsTable extends Audited {
  id: string;
  name: string;
  category: string | null;
}

export interface PackTagsTable extends Audited {
  id: string;
  pack_id: string;
  tag_id: string;
  source: string;
  confidence: number | null;
}

export interface AssetTagsTable extends Audited {
  id: string;
  asset_id: string;
  tag_id: string;
  source: string;
  confidence: number | null;
}

export interface ProvenanceTable extends Audited {
  id: string;
  entity: string;
  entity_id: string;
  field: string;
  source: string;
  actor: string;
  confidence: number | null;
  evidence: string | null;
  set_at: string;
  accepted_at: string | null;
}

export interface LicensesTable extends Audited {
  id: string;
  slug: string;
  name: string;
  version: string | null;
  publisher: string | null;
  spdx_id: string | null;
  url: string | null;
  text: string | null;
  credit_text: string | null;
  is_curated: Generated<number>;
  catalog_version: string | null;
}

export interface TermDefinitionsTable extends Audited {
  id: string;
  key: string;
  question: string;
}

export interface LicenseTermsTable extends Audited {
  id: string;
  license_id: string;
  term_key: string;
  value: string;
  note: string | null;
  source_text: string | null;
}

export interface EntitlementsTable extends Audited {
  id: string;
  license_id: string;
  store: string | null;
  account: string | null;
  order_ref: string | null;
  purchased_at: string | null;
  seats: number | null;
  receipt: string | null;
  notes: string | null;
}

export interface LicenseEvidenceTable extends Audited {
  id: string;
  pack_id: string;
  license_id: string | null;
  kind: string;
  file_id: string | null;
  url: string | null;
  note: string | null;
  /** 1 for a license file that holds one web address and nothing else. */
  is_address_only: Generated<number>;
}

/** A text of a license as it was at one time (spec §7.1). Rows are only ever added. */
export interface LicenseCopiesTable extends Audited {
  id: string;
  license_id: string;
  source: string;
  url: string | null;
  file_id: string | null;
  sha256: string;
  media_type: string;
  /** Null when the copy is a file that gives no plain text. */
  text: string | null;
  taken_at: string;
  taken_by: string;
}

/** The last time that a license's page could not be saved. */
export interface LicenseCopyAttemptsTable extends Audited {
  id: string;
  license_id: string;
  url: string;
  state: string;
  /** Null when the page was read. */
  reason: string | null;
  tried_at: string;
}

export interface PoliciesTable extends Audited {
  id: string;
  name: string;
  /** JSON of `PolicyRules`, with the terms and values in their own order. */
  rules: string;
  allow_unconfirmed: number;
  /** 1 for exactly one of them. */
  is_default: number;
}

/** A name that a person took away from something, and what it means now (spec §3.1). */
export interface FormerNamesTable extends Audited {
  id: string;
  entity: string;
  /** Without case and spacing. */
  name_key: string;
  /** Null for a tag that the person removed. */
  target_id: string | null;
}

/** An item that a person dismissed from the Inbox. It holds while the fingerprint is the same. */
export interface InboxDismissalsTable extends Audited {
  id: string;
  item_key: string;
  fingerprint: string;
}

/** The running or last export of sidecars. There is at most one row. */
export interface SidecarExportsTable extends Audited {
  id: string;
  started_at: string;
  finished_at: string | null;
  /** How often it gave way to other work. The job with another number has nothing to do. */
  part: number;
}

/** The packs of that export. */
export interface SidecarExportPacksTable extends Audited {
  id: string;
  pack_id: string;
  /** Null while the pack waits. */
  outcome: string | null;
  /** Why it was left out. */
  reason: string | null;
  /** 1 when a sidecar that no export wrote was replaced and kept (spec §6.5). */
  kept_original: number;
}

export interface PreviewFailuresTable extends Audited {
  id: string;
  content_key: string;
  reason: string;
}

/**
 * What searches filter and sort assets by, gathered from their packs, licenses and files. Only
 * `search-index.ts` writes it.
 */
export interface AssetSearchTable extends Audited {
  /** The rowid of the asset's text in `assets_fts`. */
  row_no: number;
  id: string;
  asset_id: string;
  pack_id: string;
  kind: string;
  status: string;
  /** The license that applies to the asset, its own or its pack's, and its state there. */
  license_id: string | null;
  license_state: string;
  /** Sorts names with their numbers in natural order. */
  name_key: string;
  has_preview: number;
}

/** A virtual table without stored text, so its columns can be searched but not read. */
export interface AssetsFtsTable {
  rowid: number;
  name: string;
  tags: string;
  description: string;
  pack: string;
  paths: string;
}

export interface EventsTable extends Audited {
  id: string;
  type: string;
  actor_source: string;
  actor: string;
  entity: string;
  entity_id: string;
  payload: string | null;
  ts: string;
}

export interface UsersTable extends Audited {
  id: string;
  display_name: string;
  role: string;
}

export interface JobsTable extends Audited {
  id: string;
  type: string;
  payload: string | null;
  /** The payload of one more run after the running one. Null in any other state than running. */
  next_payload: Generated<string | null>;
  state: Generated<string>;
  attempts: Generated<number>;
  error: string | null;
  dedupe_key: string | null;
}

export interface DatabaseSchema {
  collections: PackGroupsTable;
  vendors: PackGroupsTable;
  packs: PacksTable;
  archives: ArchivesTable;
  archive_copies: ArchiveCopiesTable;
  assets: AssetsTable;
  files: FilesTable;
  tags: TagsTable;
  pack_tags: PackTagsTable;
  asset_tags: AssetTagsTable;
  provenance: ProvenanceTable;
  licenses: LicensesTable;
  term_definitions: TermDefinitionsTable;
  license_terms: LicenseTermsTable;
  entitlements: EntitlementsTable;
  license_evidence: LicenseEvidenceTable;
  license_copies: LicenseCopiesTable;
  license_copy_attempts: LicenseCopyAttemptsTable;
  policies: PoliciesTable;
  former_names: FormerNamesTable;
  inbox_dismissals: InboxDismissalsTable;
  preview_failures: PreviewFailuresTable;
  sidecar_exports: SidecarExportsTable;
  sidecar_export_packs: SidecarExportPacksTable;
  asset_search: AssetSearchTable;
  assets_fts: AssetsFtsTable;
  events: EventsTable;
  users: UsersTable;
  jobs: JobsTable;
}
