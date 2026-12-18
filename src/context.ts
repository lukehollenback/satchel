import type { Kysely } from "kysely";

import type { DatabaseSchema } from "./db/schema.ts";

export type ActorSource = "human" | "agent" | "importer";

export interface Actor {
  readonly source: ActorSource;
  readonly name: string;
}

/** Who scans and imports act as, whoever started them. */
export const IMPORTER: Actor = { source: "importer", name: "import" };

export interface DomainEvent {
  readonly type: string;
  readonly entity: string;
  readonly entityId: string;
  readonly payload?: unknown;
}

export interface EventSink {
  record(ctx: Context, event: DomainEvent): Promise<void>;
}

export interface IdentityProvider {
  currentActor(): Actor;
}

/** Everything a query needs: the database (or open transaction), who is acting, and ports. */
export interface Context {
  readonly db: Kysely<DatabaseSchema>;
  readonly actor: Actor;
  readonly now: () => Date;
  readonly newId: () => string;
  readonly events: EventSink;
}

export interface AuditStamp {
  readonly created_at: string;
  readonly created_by: string;
  readonly updated_at: string;
  readonly updated_by: string;
}

export function withActor(ctx: Context, actor: Actor): Context {
  return { ...ctx, actor };
}

export function actorLabel(actor: Actor): string {
  return `${actor.source}:${actor.name}`;
}

/** Refuses what only a person may do, wherever the call came from. `action` completes the sentence. */
export function assertHuman({ actor }: Context, action: string): void {
  if (actor.source === "human") return;
  throw new Error(`Only a human can ${action}, but the actor is ${actorLabel(actor)}.`);
}

/** The four audit columns for a new row, so no query has to spell them out. */
export function auditStamp(ctx: Context): AuditStamp {
  const at = ctx.now().toISOString();
  const by = actorLabel(ctx.actor);
  return { created_at: at, created_by: by, updated_at: at, updated_by: by };
}

/** The two audit columns an update changes. */
export function touchStamp(ctx: Context): Pick<AuditStamp, "updated_at" | "updated_by"> {
  return { updated_at: ctx.now().toISOString(), updated_by: actorLabel(ctx.actor) };
}
