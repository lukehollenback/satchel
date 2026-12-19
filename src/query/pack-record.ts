import type { ActorSource, Context } from "../context.ts";
import type { LicenseTermKey, LicenseTermValue } from "../rules/license-terms.ts";
import { compareText } from "../rules/path-parts.ts";
import { inTurns, mapInSteps } from "../turns.ts";
import { inChunks } from "./chunks.ts";
import { NotFoundError } from "./errors.ts";
import type { LicenseCopySource } from "./license-copies.ts";
import type { LicenseState } from "./licenses.ts";
import { listPackFiles } from "./regroup.ts";

// Everything that a library knows about one pack and that a backup has to carry (spec §6.5).

/** Who wrote a value and when, and whether a person accepted it. */
export interface ValueRecord {
  readonly source: ActorSource;
  readonly actor: string;
  readonly confidence: number | null;
  readonly evidence: string | null;
  readonly setAt: string;
  readonly acceptedAt: string | null;
}

export interface TagRecord {
  readonly name: string;
  readonly source: ActorSource;
  readonly confidence: number | null;
}

/** A license that a pack or an asset has itself. */
export interface LicenseChoice {
  readonly id: string;
  readonly state: LicenseState;
  readonly confirmedCopyId: string | null;
}

interface Described {
  readonly id: string;
  /** By the name that the field has in a sidecar. An empty text is none. */
  readonly values: Readonly<Record<string, string | null>>;
  readonly tags: readonly TagRecord[];
  readonly license: LicenseChoice | null;
  /** By field. One without a record is not in it. */
  readonly provenance: ReadonlyMap<string, ValueRecord>;
}

export interface FileRecord {
  readonly id: string;
  readonly path: string;
  readonly frameIndex: number | null;
  readonly form: string | null;
}

export interface AssetRecord extends Described {
  readonly isGroupedByPerson: boolean;
  readonly primaryPath: string | null;
  /** In the order of the asset. */
  readonly files: readonly FileRecord[];
}

export interface EntitlementRecord {
  readonly id: string;
  readonly licenseId: string;
  readonly store: string | null;
  readonly account: string | null;
  readonly order_ref: string | null;
  readonly purchased_at: string | null;
  readonly seats: number | null;
  readonly receipt: string | null;
  readonly notes: string | null;
}

export interface TermRecord {
  readonly value: LicenseTermValue;
  readonly note: string | null;
  readonly sourceText: string | null;
}

export interface CopyRecord {
  readonly id: string;
  readonly source: LicenseCopySource;
  readonly url: string | null;
  readonly sha256: string;
  readonly mediaType: string;
  readonly text: string | null;
  readonly takenAt: string;
  readonly takenBy: string;
  /** The path of the file that it is, when that is in this pack. */
  readonly file: string | null;
}

export interface LicenseRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly version: string | null;
  readonly publisher: string | null;
  readonly spdx_id: string | null;
  readonly url: string | null;
  readonly credit_text: string | null;
  readonly isCurated: boolean;
  readonly terms: ReadonlyMap<LicenseTermKey, TermRecord>;
  /** The oldest first. */
  readonly copies: readonly CopyRecord[];
}

export interface PackRecord extends Described {
  readonly entitlement: EntitlementRecord | null;
  /** By the path of their first file. */
  readonly assets: readonly AssetRecord[];
  /** Those that the pack, its assets and its entitlement have, by id. */
  readonly licenses: ReadonlyMap<string, LicenseRecord>;
}

/** Call it in a transaction or a snapshot, because it reads in several steps. */
export async function readPackRecord(ctx: Context, packId: string): Promise<PackRecord> {
  const pack = await ctx.db
    .selectFrom("packs")
    .leftJoin("collections", "collections.id", "packs.collection_id")
    .leftJoin("vendors", "vendors.id", "packs.vendor_id")
    .select(["packs.name", "packs.description", "vendors.name as vendor", "source_url"])
    .select(["packs.version", "packs.status"])
    .select(["collections.name as collection", "license_id", "license_state"])
    .select(["confirmed_copy_id", "entitlement_id"])
    .where("packs.id", "=", packId)
    .executeTakeFirst();
  if (!pack) throw new NotFoundError("pack", packId);
  const { license_id, license_state, confirmed_copy_id, entitlement_id, ...values } = pack;
  const entitlement = await readEntitlement(ctx, entitlement_id);
  const assets = await readAssets(ctx, packId);
  const license = toChoice({ license_id, license_state, confirmed_copy_id });
  const licenseIds = new Set(
    [license?.id, entitlement?.licenseId, ...assets.map((asset) => asset.license?.id)].filter(
      (id) => id !== undefined,
    ),
  );
  return {
    id: packId,
    values: withoutEmpty(values),
    license,
    entitlement,
    tags: (await readTags(ctx, "pack", [packId])).get(packId) ?? [],
    provenance: (await readProvenance(ctx, "pack", [packId])).get(packId) ?? new Map(),
    assets,
    licenses: await readLicenses(ctx, [...licenseIds], packId),
  };
}

function withoutEmpty(values: Readonly<Record<string, string | null>>) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value || null]));
}

function toChoice(row: {
  readonly license_id: string | null;
  readonly license_state: string | null;
  readonly confirmed_copy_id: string | null;
}): LicenseChoice | null {
  if (row.license_id === null) return null;
  return {
    id: row.license_id,
    state: (row.license_state ?? "unknown") as LicenseState,
    confirmedCopyId: row.confirmed_copy_id,
  };
}

async function readEntitlement(
  { db }: Context,
  id: string | null,
): Promise<EntitlementRecord | null> {
  if (id === null) return null;
  return db
    .selectFrom("entitlements")
    .select(["id", "license_id as licenseId", "store", "account", "order_ref", "purchased_at"])
    .select(["seats", "receipt", "notes"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

async function readAssets(ctx: Context, packId: string): Promise<readonly AssetRecord[]> {
  const rows = await ctx.db
    .selectFrom("assets")
    .select(["id", "name", "kind", "description", "style", "status", "grouped_by"])
    .select(["license_id", "license_state", "confirmed_copy_id"])
    .where("pack_id", "=", packId)
    .execute();
  const files = Map.groupBy(await listPackFiles(ctx, packId), (file) => file.assetId);
  const ids = rows.map((row) => row.id);
  const tags = await readTags(ctx, "asset", ids);
  const provenance = await readProvenance(ctx, "asset", ids);
  const assets = await inTurns(
    mapInSteps(
      rows,
      ({ id, name, kind, description, style, status, grouped_by, ...license }): AssetRecord => {
        const own = files.get(id) ?? [];
        return {
          id,
          values: withoutEmpty({ name, kind, description, style, status }),
          isGroupedByPerson: grouped_by !== null,
          license: toChoice(license),
          tags: tags.get(id) ?? [],
          provenance: provenance.get(id) ?? new Map(),
          primaryPath: own.find((file) => file.isPrimary)?.path ?? null,
          files: own.map((file) => ({
            id: file.id,
            path: file.path,
            frameIndex: file.frameIndex,
            form: file.form,
          })),
        };
      },
    ),
  );
  return assets.sort((a, b) => compareText(a.files[0]?.path ?? "", b.files[0]?.path ?? ""));
}

/**
 * The tags of packs or assets by their ids, in the order of their names. They are read in chunks,
 * as their provenance is, because one statement for a large pack would hold up everything else.
 */
async function readTags(
  { db }: Context,
  entity: "pack" | "asset",
  ids: readonly string[],
): Promise<ReadonlyMap<string, readonly TagRecord[]>> {
  const tags = new Map<string, readonly TagRecord[]>();
  for (const chunk of inChunks(ids)) {
    const rows =
      entity === "pack"
        ? await db
            .selectFrom("pack_tags")
            .innerJoin("tags", "tags.id", "pack_tags.tag_id")
            .select(["pack_id as id", "tags.name", "source", "confidence"])
            .where("pack_id", "in", chunk)
            .execute()
        : await db
            .selectFrom("asset_tags")
            .innerJoin("tags", "tags.id", "asset_tags.tag_id")
            .select(["asset_id as id", "tags.name", "source", "confidence"])
            .where("asset_id", "in", chunk)
            .execute();
    rows.sort((a, b) => compareText(a.name, b.name));
    const own = groupById(rows, ({ name, source, confidence }) => ({
      name,
      source: source as ActorSource,
      confidence,
    }));
    for (const [id, list] of own) tags.set(id, list);
  }
  return tags;
}

async function readProvenance(
  { db }: Context,
  entity: "pack" | "asset",
  ids: readonly string[],
): Promise<ReadonlyMap<string, ReadonlyMap<string, ValueRecord>>> {
  const provenance = new Map<string, ReadonlyMap<string, ValueRecord>>();
  for (const chunk of inChunks(ids)) {
    const rows = await db
      .selectFrom("provenance")
      .select(["entity_id as id", "field", "source", "actor", "confidence", "evidence"])
      .select(["set_at", "accepted_at"])
      .where("entity", "=", entity)
      .where("entity_id", "in", chunk)
      .orderBy("field")
      .execute();
    const records = groupById(rows, (row): [string, ValueRecord] => [
      row.field,
      {
        source: row.source as ActorSource,
        actor: row.actor,
        confidence: row.confidence,
        evidence: row.evidence || null,
        setAt: row.set_at,
        acceptedAt: row.accepted_at,
      },
    ]);
    for (const [id, fields] of records) provenance.set(id, new Map(fields));
  }
  return provenance;
}

function groupById<R extends { readonly id: string }, T>(
  rows: readonly R[],
  convert: (row: R) => T,
): ReadonlyMap<string, readonly T[]> {
  return new Map(
    [...Map.groupBy(rows, (row) => row.id)].map(([id, own]) => [id, own.map(convert)]),
  );
}

/** Licenses in full. A copy names its file when that is in the pack. */
export async function readLicenses(
  { db }: Context,
  ids: readonly string[],
  packId: string,
): Promise<ReadonlyMap<string, LicenseRecord>> {
  const licenses = new Map<string, LicenseRecord>();
  for (const chunk of inChunks(ids)) {
    const rows = await db
      .selectFrom("licenses")
      .select(["id", "slug", "name", "version", "publisher", "spdx_id", "url", "credit_text"])
      .select("is_curated")
      .where("id", "in", chunk)
      .execute();
    const terms = await db
      .selectFrom("license_terms")
      .select(["license_id as id", "term_key as key", "value", "note"])
      .select("source_text as sourceText")
      .where("license_id", "in", chunk)
      .execute();
    const copies = await db
      .selectFrom("license_copies")
      .leftJoin("files", (join) =>
        join.onRef("files.id", "=", "license_copies.file_id").on("files.pack_id", "=", packId),
      )
      .select(["license_id", "license_copies.id", "source", "url", "license_copies.sha256"])
      .select(["media_type as mediaType", "text", "taken_at as takenAt", "taken_by as takenBy"])
      .select("files.rel_path as file")
      .where("license_id", "in", chunk)
      .orderBy("taken_at")
      .orderBy("license_copies.id")
      .execute();
    for (const { is_curated, ...row } of rows) {
      licenses.set(row.id, {
        ...row,
        version: row.version || null,
        publisher: row.publisher || null,
        spdx_id: row.spdx_id || null,
        url: row.url || null,
        credit_text: row.credit_text || null,
        isCurated: is_curated === 1,
        terms: new Map(
          terms
            .filter((term) => term.id === row.id)
            .map(({ key, value, note, sourceText }) => [
              key as LicenseTermKey,
              {
                value: value as LicenseTermValue,
                note: note || null,
                sourceText: sourceText || null,
              },
            ]),
        ),
        copies: copies
          .filter((copy) => copy.license_id === row.id)
          .map(({ license_id: _, ...copy }) => ({
            ...copy,
            source: copy.source as LicenseCopySource,
          })),
      });
    }
  }
  return licenses;
}
