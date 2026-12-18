import type { Kysely } from "kysely";

import type { DatabaseSchema } from "./db/schema.ts";

export type ActorSource = "human" | "agent" | "importer";

export interface Actor {
  readonly source: ActorSource;
  readonly name: string;
}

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

/** The four audit columns for a new row, so no query has to spell them out. */
export function auditStamp(ctx: Context): AuditStamp {
  const at = ctx.now().toISOString();
  const by = actorLabel(ctx.actor);
  return { created_at: at, created_by: by, updated_at: at, updated_by: by };
}
