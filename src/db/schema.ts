import type { Generated } from "kysely";

/** Every table carries these, so each table type extends it. */
interface Audited {
  created_at: string;
  created_by: string;
  updated_at: string;
  updated_by: string;
}

export interface CollectionsTable extends Audited {
  id: string;
  name: string;
  slug: string;
}

export interface PacksTable extends Audited {
  id: string;
  collection_id: string | null;
  name: string;
  slug: string;
  description: string | null;
  vendor: string | null;
  source_url: string | null;
  version: string | null;
  root_path: string;
  status: Generated<string>;
  license_id: string | null;
  license_state: Generated<string>;
  entitlement_id: string | null;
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
  /** A JSON list of folders that this import may have made, but that were not its to remove. */
  kept_folders: Generated<string>;
  report: string | null;
  sidecar_path: string | null;
  /** The sidecar that was applied last. */
  sidecar_sha256: string | null;
  /** Set when a sidecar changed after one was applied. A person decides about it. */
  sidecar_pending: Generated<number>;
  /** The fingerprint of the last sidecar that could not be used, so it is not tried again. */
  sidecar_refused: string | null;
  sidecar_error: string | null;
  pack_id: string | null;
  possible_update_of: string | null;
}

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
  state: Generated<string>;
  attempts: Generated<number>;
  error: string | null;
  dedupe_key: string | null;
}

export interface DatabaseSchema {
  collections: CollectionsTable;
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
  events: EventsTable;
  users: UsersTable;
  jobs: JobsTable;
}
