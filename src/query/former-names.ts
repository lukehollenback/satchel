import { auditStamp, type Context, touchStamp } from "../context.ts";
import { foldName } from "../rules/words.ts";

// Names that a person took away. A sidecar does not know that, so it goes on to use them (spec
// §3.1, AC-D14). No name is here that something has now, because whoever gives it drops it.

export type NamedEntity = "collection" | "vendor" | "tag" | "license";

/** Nothing for a person, who means what they say. */
export async function listFormerNames(
  ctx: Context,
  entity: NamedEntity,
): Promise<ReadonlyMap<string, string | null>> {
  return ctx.actor.source === "human" ? new Map() : readFormerNames(ctx, entity);
}

/**
 * All former names by their `foldName`, with what has another name now, or null for a tag that was
 * removed. It is for names that a person did not type, such as those of a sidecar.
 */
export async function readFormerNames(
  ctx: Context,
  entity: NamedEntity,
): Promise<ReadonlyMap<string, string | null>> {
  const rows = await ctx.db
    .selectFrom("former_names")
    .select(["name_key", "target_id"])
    .where("entity", "=", entity)
    .execute();
  return new Map(rows.map((row) => [row.name_key, row.target_id]));
}

/** What a name that somebody else still uses means now, or undefined when it has no such meaning. */
export async function findByFormerName(
  ctx: Context,
  entity: NamedEntity,
  name: string,
): Promise<string | undefined> {
  return (await listFormerNames(ctx, entity)).get(foldName(name)) ?? undefined;
}

/** Keeps the name that something had. Null means that it is gone for good. */
export async function keepFormerName(
  ctx: Context,
  entity: NamedEntity,
  name: string,
  targetId: string | null,
): Promise<void> {
  await ctx.db
    .insertInto("former_names")
    .values({
      id: ctx.newId(),
      entity,
      name_key: foldName(name),
      target_id: targetId,
      ...auditStamp(ctx),
    })
    .onConflict((conflict) =>
      conflict
        .columns(["entity", "name_key"])
        .doUpdateSet({ target_id: targetId, ...touchStamp(ctx) }),
    )
    .execute();
}

/** Call it for each name that is given, so that the name means what has it now. */
export async function dropFormerName(
  ctx: Context,
  entity: NamedEntity,
  name: string,
): Promise<void> {
  await ctx.db
    .deleteFrom("former_names")
    .where("entity", "=", entity)
    .where("name_key", "=", foldName(name))
    .execute();
}

/** Lets the former names of something that goes away mean another one, or nothing. */
export async function passFormerNames(
  ctx: Context,
  entity: NamedEntity,
  fromIds: readonly string[],
  toId: string | null,
): Promise<void> {
  await ctx.db
    .updateTable("former_names")
    .set({ target_id: toId, ...touchStamp(ctx) })
    .where("entity", "=", entity)
    .where("target_id", "in", fromIds)
    .execute();
}

/** For something that is gone and whose names are free again. */
export async function forgetFormerNames(
  ctx: Context,
  entity: NamedEntity,
  targetId: string,
): Promise<void> {
  await ctx.db
    .deleteFrom("former_names")
    .where("entity", "=", entity)
    .where("target_id", "=", targetId)
    .execute();
}
