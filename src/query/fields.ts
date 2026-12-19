import type { ExpressionBuilder, Updateable } from "kysely";

import { actorLabel, assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { AssetsTable, DatabaseSchema, PacksTable } from "../db/schema.ts";
import { slugify } from "../paths.ts";
import { inChunks } from "./chunks.ts";
import { NotFoundError } from "./errors.ts";

export type FieldEntity = "pack" | "asset";

export interface FieldOrigin {
  readonly confidence?: number;
  readonly evidence?: string;
}

export interface FieldWriteResult {
  readonly written: readonly string[];
  readonly protected: readonly string[];
}

const ALLOWED_FIELDS: Readonly<Record<FieldEntity, readonly string[]>> = {
  asset: ["name", "description", "kind", "style"],
  pack: ["name", "description", "source_url", "version"],
};

/**
 * Writes metadata fields with provenance. A person's value, or any value a person accepted, is
 * protected from agents and the importer (spec §3, AC-D4); those fields are reported, not written.
 */
export async function writeFields(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  values: Readonly<Record<string, string | null>>,
  origin: FieldOrigin = {},
): Promise<FieldWriteResult> {
  return inTransaction(ctx, async (tx) => {
    const result = await storeFields(tx, entity, id, values, origin);
    if (result.written.length > 0) {
      await tx.events.record(tx, {
        type: "metadata.changed",
        entity,
        entityId: id,
        payload: { fields: result.written, protected: result.protected },
      });
    }
    return result;
  });
}

/** The same without an event, as a part of a change that records its own. Needs a transaction. */
export async function storeFields(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  values: Readonly<Record<string, string | null>>,
  origin: FieldOrigin = {},
): Promise<FieldWriteResult> {
  const allowed = ALLOWED_FIELDS[entity];
  for (const field of Object.keys(values)) {
    if (!allowed.includes(field)) {
      throw new Error(
        `Cannot write field "${field}" on a ${entity}. Allowed: ${allowed.join(", ")}.`,
      );
    }
  }

  const locked = await listProtectedFields(ctx, entity, id);
  const fields = Object.keys(values);
  const written = fields.filter((field) => !locked.has(field));
  const blocked = fields.filter((field) => locked.has(field));
  if (written.length > 0) {
    await updateEntity(
      ctx,
      entity,
      id,
      Object.fromEntries(written.map((field) => [field, values[field] ?? null])),
    );
    await recordProvenance(ctx, entity, [id], written, origin);
  }
  return { written, protected: blocked };
}

/**
 * Marks every field of the entity as accepted by a person, which protects it from agents. Only a
 * person can accept a value, so any other actor is refused.
 */
export async function acceptFields(ctx: Context, entity: FieldEntity, id: string): Promise<void> {
  assertHuman(ctx, "accept metadata");
  await inTransaction(ctx, async (tx) => {
    const at = tx.now().toISOString();
    const result = await tx.db
      .updateTable("provenance")
      .set({ accepted_at: at, updated_at: at, updated_by: actorLabel(tx.actor) })
      .where("entity", "=", entity)
      .where("entity_id", "=", id)
      .executeTakeFirst();
    if (result.numUpdatedRows > 0n) {
      await tx.events.record(tx, { type: "metadata.accepted", entity, entityId: id });
    }
  });
}

/**
 * Accepts what agents and the importer said about many packs or assets at once, and says how many
 * values that were. A license is left out, because only a confirmation stands for it (AC-R7). It is
 * one part of a review, which records its own event.
 */
export async function acceptValues(
  ctx: Context,
  entity: FieldEntity,
  ids: readonly string[],
): Promise<number> {
  assertHuman(ctx, "accept metadata");
  let accepted = 0;
  for (const chunk of inChunks(ids)) {
    const { numUpdatedRows } = await acceptOpen(ctx, entity, chunk)
      .where("field", "!=", "license")
      .executeTakeFirstOrThrow();
    accepted += Number(numUpdatedRows);
  }
  return accepted;
}

/**
 * Marks those of these values as accepted that an agent or the importer gave, and returns their
 * fields. It is a part of a change that records its own event, for which the caller has checked
 * that a person acts.
 */
export async function acceptGiven(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  fields: readonly string[],
): Promise<readonly string[]> {
  if (fields.length === 0) return [];
  const rows = await acceptOpen(ctx, entity, [id])
    .where("field", "in", fields)
    .returning("field")
    .execute();
  return rows.map((row) => row.field);
}

/** Accepts the values of these entities that no person gave or accepted. */
function acceptOpen(ctx: Context, entity: FieldEntity, ids: readonly string[]) {
  return ctx.db
    .updateTable("provenance")
    .set({ accepted_at: ctx.now().toISOString(), ...touchStamp(ctx) })
    .where("entity", "=", entity)
    .where("entity_id", "in", ids)
    .where("source", "!=", "human")
    .where("accepted_at", "is", null);
}

/**
 * The fields of an entity that the acting party may not change, because a person wrote or accepted
 * their value (spec §3). Nothing is protected from a person.
 */
export async function listProtectedFields(
  ctx: Context,
  entity: FieldEntity,
  id: string,
): Promise<ReadonlySet<string>> {
  if (ctx.actor.source === "human") return new Set();
  const rows = await ctx.db
    .selectFrom("provenance")
    .select("field")
    .where("entity", "=", entity)
    .where("entity_id", "=", id)
    .where((eb) => eb.or([eb("source", "=", "human"), eb("accepted_at", "is not", null)]))
    .execute();
  return new Set(rows.map((row) => row.field));
}

/** Those of these entities about whose `field` a person decided. */
export async function findDecided(
  ctx: Context,
  entity: FieldEntity,
  ids: readonly string[],
  field: string,
): Promise<ReadonlySet<string>> {
  const decided = new Set<string>();
  for (const chunk of inChunks(ids)) {
    const rows = await ctx.db
      .selectFrom("provenance")
      .select("entity_id")
      .where("entity", "=", entity)
      .where("entity_id", "in", chunk)
      .where("field", "=", field)
      .where((eb) => eb.or([eb("source", "=", "human"), eb("accepted_at", "is not", null)]))
      .execute();
    for (const row of rows) decided.add(row.entity_id);
  }
  return decided;
}

/**
 * Records that the acting party set these fields on each of the entities. `writeFields` does it by
 * itself. Use this for what is not a plain field, such as a status, a collection, a vendor or
 * a license.
 */
export async function recordProvenance(
  ctx: Context,
  entity: FieldEntity,
  ids: readonly string[],
  fields: readonly string[],
  origin: FieldOrigin = {},
): Promise<void> {
  const stamp = auditStamp(ctx);
  for (const chunk of inChunks(ids)) {
    await ctx.db
      .insertInto("provenance")
      .values(
        chunk.flatMap((id) =>
          fields.map((field) => ({
            id: ctx.newId(),
            entity,
            entity_id: id,
            field,
            source: ctx.actor.source,
            actor: ctx.actor.name,
            confidence: origin.confidence ?? null,
            evidence: origin.evidence ?? null,
            set_at: stamp.created_at,
            accepted_at: null,
            ...stamp,
          })),
        ),
      )
      .onConflict((conflict) =>
        conflict.columns(["entity", "entity_id", "field"]).doUpdateSet((eb) => ({
          source: eb.ref("excluded.source"),
          actor: eb.ref("excluded.actor"),
          confidence: eb.ref("excluded.confidence"),
          evidence: eb.ref("excluded.evidence"),
          set_at: eb.ref("excluded.set_at"),
          accepted_at: null,
          updated_at: eb.ref("excluded.updated_at"),
          updated_by: eb.ref("excluded.updated_by"),
        })),
      )
      .execute();
  }
}

/** Gives an asset the record of where a value came from that its pack or another asset has. */
export async function copyProvenance(
  ctx: Context,
  from: { readonly entity: FieldEntity; readonly id: string },
  toId: string,
  field: string,
): Promise<void> {
  const row = await ctx.db
    .selectFrom("provenance")
    .selectAll()
    .where("entity", "=", from.entity)
    .where("entity_id", "=", from.id)
    .where("field", "=", field)
    .executeTakeFirst();
  if (!row) return;
  await dropProvenance(ctx, "asset", toId, field);
  await ctx.db
    .insertInto("provenance")
    .values({ ...row, id: ctx.newId(), entity: "asset", entity_id: toId, ...auditStamp(ctx) })
    .execute();
}

/**
 * Protects a value of an asset that a person is known to have accepted, when the record of it does
 * not show that. To accept a value for a person, use `acceptFields`.
 */
export async function markAccepted(ctx: Context, assetId: string, field: string): Promise<void> {
  const accept = () =>
    ctx.db
      .updateTable("provenance")
      .set({ accepted_at: ctx.now().toISOString(), ...touchStamp(ctx) })
      .where("entity", "=", "asset")
      .where("entity_id", "=", assetId)
      .where("field", "=", field)
      .executeTakeFirst();
  if ((await accept()).numUpdatedRows > 0n) return;
  await recordProvenance(ctx, "asset", [assetId], [field]);
  await accept();
}

/** Forgets where a value came from, for one that is not what somebody chose any more. */
export async function dropProvenance(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  field: string,
): Promise<void> {
  await ctx.db
    .deleteFrom("provenance")
    .where("entity", "=", entity)
    .where("entity_id", "=", id)
    .where("field", "=", field)
    .execute();
}

/**
 * Moves what a person wrote or accepted on one asset to another, before the first one is removed.
 * Returns the fields that could not move, because a person had decided about them there too.
 */
export async function inheritDecisions(
  ctx: Context,
  fromId: string,
  toId: string,
): Promise<readonly string[]> {
  const decided = await listProtectedFields(ctx, "asset", fromId);
  if (decided.size === 0) return [];
  const taken = await listProtectedFields(ctx, "asset", toId);
  const movable = [...decided].filter(
    (field) => ALLOWED_FIELDS.asset.includes(field) && !taken.has(field),
  );
  if (movable.length > 0) {
    const from: Readonly<Record<string, unknown>> = await ctx.db
      .selectFrom("assets")
      .selectAll()
      .where("id", "=", fromId)
      .executeTakeFirstOrThrow();
    const values = movable.map((field) => [field, from[field] as string | null]);
    await updateEntity(ctx, "asset", toId, Object.fromEntries(values));
    const rowsOf = (id: string) => (eb: ExpressionBuilder<DatabaseSchema, "provenance">) =>
      eb.and([eb("entity", "=", "asset"), eb("entity_id", "=", id), eb("field", "in", movable)]);
    await ctx.db.deleteFrom("provenance").where(rowsOf(toId)).execute();
    await ctx.db
      .updateTable("provenance")
      .set({ entity_id: toId, ...touchStamp(ctx) })
      .where(rowsOf(fromId))
      .execute();
  }
  return [...decided].filter((field) => !movable.includes(field));
}

async function updateEntity(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  changes: Record<string, string | null>,
): Promise<void> {
  const stamp = touchStamp(ctx);
  // A pack's slug follows its name. Its folder does not (spec §4).
  const slug = entity === "pack" && changes.name ? { slug: slugify(changes.name) } : {};
  // The allow-list above guarantees the keys are real columns, which the type system cannot see
  // through a string-keyed record, so the cast is confined to these two lines.
  const result =
    entity === "asset"
      ? await ctx.db
          .updateTable("assets")
          .set({ ...changes, ...stamp } as Updateable<AssetsTable>)
          .where("id", "=", id)
          .executeTakeFirst()
      : await ctx.db
          .updateTable("packs")
          .set({ ...changes, ...slug, ...stamp } as Updateable<PacksTable>)
          .where("id", "=", id)
          .executeTakeFirst();
  if (result.numUpdatedRows === 0n) {
    throw new NotFoundError(entity, id);
  }
}
