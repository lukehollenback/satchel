import { isDeepStrictEqual } from "node:util";
import { type SqlBool, sql } from "kysely";

import { auditStamp, type Context, touchStamp } from "../context.ts";
import { slugify } from "../paths.ts";
import { Turns } from "../turns.ts";
import { inChunks } from "./chunks.ts";
import { assignPackGroup, PACK_GROUP_KINDS } from "./pack-groups.ts";
import type { AssetRecord, EntitlementRecord, PackRecord, ValueRecord } from "./pack-record.ts";
import { type FilePlace, placeFiles, removeAssets, renewLosses } from "./regroup.ts";
import { ensureTags } from "./tags.ts";

type Entity = "pack" | "asset";

/** A pack or an asset before and after. `before` is null for a new asset. */
interface Change<T extends PackRecord | AssetRecord = PackRecord | AssetRecord> {
  readonly before: T | null;
  readonly after: T;
}

/**
 * Makes a pack what `after` says, and writes nothing but the differences to `before`, which must be
 * what the database has. Nothing is protected, so it is only for what a person decided. `after` can
 * have assets with new ids. It must have the same files as `before`, each in one asset.
 *
 * The licenses are only assigned and not written, and the status of the pack and the search index
 * are up to the caller.
 */
export async function writePackRecord(
  ctx: Context,
  before: PackRecord,
  after: PackRecord,
): Promise<void> {
  const known = new Map(before.assets.map((asset) => [asset.id, asset]));
  const assets = after.assets.map((asset) => ({
    before: known.get(asset.id) ?? null,
    after: asset,
  }));
  const kept = new Set(after.assets.map((asset) => asset.id));
  const changed: AssetChange[] = [];
  const turns = new Turns();
  for (const change of assets) {
    await turns.pass();
    if (!isDeepStrictEqual(change.before, change.after)) changed.push(change);
  }

  await writePackValues(ctx, before, after);
  await writeProvenance(ctx, "pack", [{ before, after }]);
  await writeTags(ctx, "pack", [{ before, after }]);

  await insertNewAssets(ctx, after.id, changed);
  await placeFiles(ctx, findMoved(before, changed));
  await updateAssets(ctx, changed);
  await writeProvenance(ctx, "asset", changed);
  await writeTags(ctx, "asset", changed);
  await removeAssets(
    ctx,
    before.assets.filter((asset) => !kept.has(asset.id)).map((asset) => asset.id),
  );
}

async function writePackValues(ctx: Context, before: PackRecord, after: PackRecord): Promise<void> {
  const { id } = after;
  const { status: _, collection: __, vendor: ___, name, ...values } = after.values;
  const licensing = {
    license_id: after.license?.id ?? null,
    license_state: after.license?.state ?? "unknown",
    confirmed_copy_id: after.license?.confirmedCopyId ?? null,
  };
  const isSame =
    isDeepStrictEqual(before.values, after.values) &&
    isDeepStrictEqual(before.license, after.license);
  if (!isSame) {
    const changedName = name && name !== before.values.name ? { name, slug: slugify(name) } : {};
    await ctx.db
      .updateTable("packs")
      .set({ ...values, ...changedName, ...licensing, ...touchStamp(ctx) })
      .where("id", "=", id)
      .execute();
  }
  for (const kind of PACK_GROUP_KINDS) {
    const groupName = after.values[kind] ?? null;
    if (groupName !== before.values[kind]) await assignPackGroup(ctx, kind, id, groupName);
  }
  await writeEntitlement(ctx, id, before.entitlement, after.entitlement);
}

async function writeEntitlement(
  ctx: Context,
  packId: string,
  before: EntitlementRecord | null,
  after: EntitlementRecord | null,
): Promise<void> {
  if (isDeepStrictEqual(before, after)) return;
  const pointTo = (entitlementId: string | null) =>
    ctx.db
      .updateTable("packs")
      .set({ entitlement_id: entitlementId, ...touchStamp(ctx) })
      .where("id", "=", packId)
      .execute();
  if (after === null) {
    await pointTo(null);
    await ctx.db
      .deleteFrom("entitlements")
      .where("id", "=", before?.id ?? "")
      .execute();
    return;
  }
  const { id, licenseId, ...rest } = after;
  const values = { ...rest, license_id: licenseId };
  if (before === null) {
    await ctx.db
      .insertInto("entitlements")
      .values({ id, ...values, ...auditStamp(ctx) })
      .execute();
    await pointTo(id);
  } else {
    await ctx.db
      .updateTable("entitlements")
      .set({ ...values, ...touchStamp(ctx) })
      .where("id", "=", before.id)
      .execute();
  }
}

type AssetChange = Change<AssetRecord>;

function columnsOf({ values, license, isGroupedByPerson, primaryPath, files }: AssetRecord) {
  const { name, kind, status } = values;
  if (!name || !kind || !status) throw new Error("An asset needs a name, a kind and a status.");
  return {
    name,
    kind,
    status,
    description: values.description ?? null,
    style: values.style ?? null,
    grouped_by: isGroupedByPerson ? "human" : null,
    license_id: license?.id ?? null,
    license_state: license?.state ?? null,
    confirmed_copy_id: license?.confirmedCopyId ?? null,
    primary_file_id: files.find((file) => file.path === primaryPath)?.id ?? null,
  };
}

async function insertNewAssets(
  ctx: Context,
  packId: string,
  changes: readonly AssetChange[],
): Promise<void> {
  const stamp = auditStamp(ctx);
  for (const chunk of inChunks(changes.filter((change) => change.before === null))) {
    const rows = chunk.map(({ after }) => ({
      id: after.id,
      pack_id: packId,
      ...columnsOf(after),
      ...stamp,
    }));
    await ctx.db.insertInto("assets").values(rows).execute();
  }
}

/** The files that are in another asset or place than before. */
function findMoved(before: PackRecord, changes: readonly AssetChange[]): readonly FilePlace[] {
  const places = new Map(
    before.assets.flatMap((asset) =>
      asset.files.map((file) => [file.id, { ...file, assetId: asset.id }] as const),
    ),
  );
  return changes.flatMap(({ after }) =>
    after.files.flatMap(({ id, frameIndex, form }): FilePlace[] => {
      const was = places.get(id);
      const isInPlace =
        was?.assetId === after.id && was.frameIndex === frameIndex && was.form === form;
      return isInPlace ? [] : [{ id, assetId: after.id, frameIndex, form }];
    }),
  );
}

async function updateAssets(ctx: Context, changes: readonly AssetChange[]): Promise<void> {
  const rows: ({ readonly id: string } & ReturnType<typeof columnsOf>)[] = [];
  const turns = new Turns();
  for (const { before, after } of changes) {
    await turns.pass();
    const columns = columnsOf(after);
    if (before === null || isDeepStrictEqual(columnsOf(before), columns)) continue;
    rows.push({ id: after.id, ...columns });
  }
  const shown = changes.filter(({ after }) => after.values.status !== "ignored");
  const wasIgnored = shown.filter(({ before }) => before?.values.status === "ignored");
  for (const chunk of inChunks(wasIgnored)) {
    await renewLosses(
      ctx,
      chunk.map(({ after }) => after.id),
    );
  }
  const stamp = touchStamp(ctx);
  const read = (column: string) => sql<string>`changed.value ->> ${sql.lit(`$.${column}`)}`;
  // Thousands of assets can change, so they are not written one by one.
  for (const chunk of inChunks(rows)) {
    const list = sql`json_each(${JSON.stringify(chunk)})`.as<"changed">(sql.ref("changed"));
    await ctx.db
      .updateTable("assets")
      .from(list)
      .set({
        name: read("name"),
        kind: read("kind"),
        status: read("status"),
        description: read("description"),
        style: read("style"),
        grouped_by: read("grouped_by"),
        license_id: read("license_id"),
        license_state: read("license_state"),
        confirmed_copy_id: read("confirmed_copy_id"),
        primary_file_id: read("primary_file_id"),
        ...stamp,
      })
      .where("assets.id", "=", read("id"))
      .execute();
  }
}

async function writeProvenance(
  ctx: Context,
  entity: Entity,
  changes: readonly Change[],
): Promise<void> {
  const stale: [string, string][] = [];
  const added: (ValueRecord & { readonly entityId: string; readonly field: string })[] = [];
  const turns = new Turns();
  for (const { before, after } of changes) {
    await turns.pass();
    const fields = new Set([...(before?.provenance.keys() ?? []), ...after.provenance.keys()]);
    for (const field of fields) {
      const was = before?.provenance.get(field);
      const is = after.provenance.get(field);
      if (isDeepStrictEqual(was, is)) continue;
      if (was) stale.push([after.id, field]);
      if (is) added.push({ ...is, entityId: after.id, field });
    }
  }
  for (const chunk of inChunks(stale)) {
    await ctx.db
      .deleteFrom("provenance")
      .where("entity", "=", entity)
      .where(
        sql<SqlBool>`(entity_id, field) IN (
          SELECT stale.value ->> 0, stale.value ->> 1 FROM json_each(${JSON.stringify(chunk)}) AS stale
        )`,
      )
      .execute();
  }
  const stamp = auditStamp(ctx);
  for (const chunk of inChunks(added)) {
    await ctx.db
      .insertInto("provenance")
      .values(
        chunk.map(
          ({ entityId, field, source, actor, confidence, evidence, setAt, acceptedAt }) => ({
            id: ctx.newId(),
            entity,
            entity_id: entityId,
            field,
            source,
            actor,
            confidence,
            evidence,
            set_at: setAt,
            accepted_at: acceptedAt,
            ...stamp,
          }),
        ),
      )
      .execute();
  }
}

/** Those of a person go too, because `after` says whose each tag is. */
async function writeTags(ctx: Context, entity: Entity, changes: readonly Change[]): Promise<void> {
  const changed = changes.filter(
    ({ before, after }) => !isDeepStrictEqual(before?.tags ?? [], after.tags),
  );
  if (changed.length === 0) return;
  for (const chunk of inChunks(changed.map((change) => change.after.id))) {
    if (entity === "pack") {
      await ctx.db.deleteFrom("pack_tags").where("pack_id", "in", chunk).execute();
    } else {
      await ctx.db.deleteFrom("asset_tags").where("asset_id", "in", chunk).execute();
    }
  }
  const idOf = await ensureTags(
    ctx,
    changed.flatMap(({ after }) => after.tags.map((tag) => tag.name)),
  );
  const stamp = auditStamp(ctx);
  const rows = changed.flatMap(({ after }) => {
    // Two spellings of one tag are one, and the first one says whose it is.
    const tags = new Map([...after.tags].reverse().map((tag) => [idOf(tag.name), tag]));
    return [...tags].map(([tagId, { name, source, confidence }]) => {
      if (tagId === null) throw new Error(`The tag "${name}" has no id.`);
      return {
        entityId: after.id,
        row: { id: ctx.newId(), tag_id: tagId, source, confidence, ...stamp },
      };
    });
  });
  for (const chunk of inChunks(rows)) {
    if (entity === "pack") {
      const values = chunk.map(({ entityId, row }) => ({ ...row, pack_id: entityId }));
      await ctx.db.insertInto("pack_tags").values(values).execute();
    } else {
      const values = chunk.map(({ entityId, row }) => ({ ...row, asset_id: entityId }));
      await ctx.db.insertInto("asset_tags").values(values).execute();
    }
  }
}
