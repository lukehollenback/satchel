import type { Context, DomainEvent, EventSink } from "../context.ts";
import { auditStamp } from "../context.ts";

/** Writes events to the `events` table, inside whatever transaction the context holds. */
export const databaseEventSink: EventSink = {
  async record(ctx: Context, event: DomainEvent): Promise<void> {
    await ctx.db
      .insertInto("events")
      .values({
        id: ctx.newId(),
        type: event.type,
        actor_source: ctx.actor.source,
        actor: ctx.actor.name,
        entity: event.entity,
        entity_id: event.entityId,
        payload: event.payload === undefined ? null : JSON.stringify(event.payload),
        ts: ctx.now().toISOString(),
        ...auditStamp(ctx),
      })
      .execute();
  },
};
