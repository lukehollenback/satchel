import type { Updateable } from "kysely";

import { actorLabel, type Context } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { AssetsTable, PacksTable } from "../db/schema.ts";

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
  pack: ["name", "description", "vendor", "source_url", "version"],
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
  const allowed = ALLOWED_FIELDS[entity];
  for (const field of Object.keys(values)) {
    if (!allowed.includes(field)) {
      throw new Error(
        `Cannot write field "${field}" on a ${entity}. Allowed: ${allowed.join(", ")}.`,
      );
    }
  }

  return inTransaction(ctx, async (tx) => {
    const written: string[] = [];
    const blocked: string[] = [];
    const changes: Record<string, string | null> = {};
    for (const [field, value] of Object.entries(values)) {
      if (await isProtectedFrom(tx, entity, id, field)) {
        blocked.push(field);
      } else {
        written.push(field);
        changes[field] = value;
      }
    }
    if (written.length === 0) {
      return { written, protected: blocked };
    }

    await updateEntity(tx, entity, id, changes);
    const at = tx.now().toISOString();
    const by = actorLabel(tx.actor);
    for (const field of written) {
      await tx.db
        .insertInto("provenance")
        .values({
          id: tx.newId(),
          entity,
          entity_id: id,
          field,
          source: tx.actor.source,
          actor: tx.actor.name,
          confidence: origin.confidence ?? null,
          evidence: origin.evidence ?? null,
          set_at: at,
          accepted_at: null,
          created_at: at,
          created_by: by,
          updated_at: at,
          updated_by: by,
        })
        .onConflict((conflict) =>
          conflict.columns(["entity", "entity_id", "field"]).doUpdateSet({
            source: tx.actor.source,
            actor: tx.actor.name,
            confidence: origin.confidence ?? null,
            evidence: origin.evidence ?? null,
            set_at: at,
            accepted_at: null,
            updated_at: at,
            updated_by: by,
          }),
        )
        .execute();
    }
    await tx.events.record(tx, {
      type: "metadata.changed",
      entity,
      entityId: id,
      payload: { fields: written, protected: blocked },
    });
    return { written, protected: blocked };
  });
}

/**
 * Marks every field of the entity as accepted by a person, which protects it from agents. Only a
 * person can accept a value, so any other actor is refused.
 */
export async function acceptFields(ctx: Context, entity: FieldEntity, id: string): Promise<void> {
  if (ctx.actor.source !== "human") {
    throw new Error(`Only a human can accept metadata, but the actor is ${actorLabel(ctx.actor)}.`);
  }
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

async function isProtectedFrom(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  field: string,
): Promise<boolean> {
  if (ctx.actor.source === "human") {
    return false;
  }
  const existing = await ctx.db
    .selectFrom("provenance")
    .select(["source", "accepted_at"])
    .where("entity", "=", entity)
    .where("entity_id", "=", id)
    .where("field", "=", field)
    .executeTakeFirst();
  return existing !== undefined && (existing.source === "human" || existing.accepted_at !== null);
}

async function updateEntity(
  ctx: Context,
  entity: FieldEntity,
  id: string,
  changes: Record<string, string | null>,
): Promise<void> {
  const stamp = { updated_at: ctx.now().toISOString(), updated_by: actorLabel(ctx.actor) };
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
          .set({ ...changes, ...stamp } as Updateable<PacksTable>)
          .where("id", "=", id)
          .executeTakeFirst();
  if (result.numUpdatedRows === 0n) {
    throw new Error(`The ${entity} "${id}" does not exist.`);
  }
}
