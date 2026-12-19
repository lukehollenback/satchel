import assert from "node:assert/strict";
import { test } from "node:test";

import { type Actor, type Context, withActor } from "../../src/context.ts";
import { acceptFields, writeFields } from "../../src/query/fields.ts";
import { openTestLibrary } from "../support/library.ts";

const IMPORTER: Actor = { source: "importer", name: "import" };
const AGENT: Actor = { source: "agent", name: "indexer" };

async function withAsset(
  run: (ctx: Context, assetId: string, packId: string) => Promise<void>,
): Promise<void> {
  const lib = await openTestLibrary();
  try {
    const { ctx } = lib;
    const stamp = { created_at: "x", created_by: "x", updated_at: "x", updated_by: "x" };
    const packId = ctx.newId();
    const assetId = ctx.newId();
    await ctx.db
      .insertInto("packs")
      .values({ id: packId, name: "Pack", slug: "pack", root_path: "pack", ...stamp })
      .execute();
    await ctx.db
      .insertInto("assets")
      .values({ id: assetId, pack_id: packId, name: "seed", kind: "other", ...stamp })
      .execute();
    await run(ctx, assetId, packId);
  } finally {
    await lib.close();
  }
}

async function assetRow(ctx: Context, id: string) {
  return ctx.db.selectFrom("assets").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

async function provenanceSource(
  ctx: Context,
  id: string,
  field: string,
): Promise<string | undefined> {
  const row = await ctx.db
    .selectFrom("provenance")
    .select("source")
    .where("entity_id", "=", id)
    .where("field", "=", field)
    .executeTakeFirst();
  return row?.source;
}

test("AC-D4 an importer write never replaces a person's value", () =>
  withAsset(async (ctx, id) => {
    await writeFields(ctx, "asset", id, { name: "Oak Tree" });
    const result = await writeFields(withActor(ctx, IMPORTER), "asset", id, {
      name: "oak_01",
      kind: "sprite",
    });
    assert.deepEqual(result, { written: ["kind"], protected: ["name"] });
    const row = await assetRow(ctx, id);
    assert.equal(row.name, "Oak Tree");
    assert.equal(row.kind, "sprite");
  }));

test("AC-D4 an agent write never replaces an accepted value", () =>
  withAsset(async (ctx, id) => {
    const asAgent = withActor(ctx, AGENT);
    await writeFields(asAgent, "asset", id, { description: "A tree." }, { confidence: 0.8 });
    await acceptFields(ctx, "asset", id);
    const result = await writeFields(asAgent, "asset", id, { description: "A bush." });
    assert.deepEqual(result, { written: [], protected: ["description"] });
    assert.equal((await assetRow(ctx, id)).description, "A tree.");
  }));

test("an agent may replace an importer value", () =>
  withAsset(async (ctx, id) => {
    await writeFields(withActor(ctx, IMPORTER), "asset", id, { name: "oak_01" });
    const result = await writeFields(
      withActor(ctx, AGENT),
      "asset",
      id,
      { name: "Oak" },
      {
        confidence: 0.9,
        evidence: "Looks like an oak.",
      },
    );
    assert.deepEqual(result, { written: ["name"], protected: [] });
    assert.equal(await provenanceSource(ctx, id, "name"), "agent");
    const provenance = await ctx.db
      .selectFrom("provenance")
      .selectAll()
      .where("entity_id", "=", id)
      .where("field", "=", "name")
      .executeTakeFirstOrThrow();
    assert.equal(provenance.confidence, 0.9);
    assert.equal(provenance.evidence, "Looks like an oak.");
  }));

test("a person may replace any value, including an accepted one", () =>
  withAsset(async (ctx, id) => {
    await writeFields(withActor(ctx, AGENT), "asset", id, { name: "Agent Name" });
    await acceptFields(ctx, "asset", id);
    const result = await writeFields(ctx, "asset", id, { name: "Person Name" });
    assert.deepEqual(result, { written: ["name"], protected: [] });
    assert.equal(await provenanceSource(ctx, id, "name"), "human");
  }));

test("writes pack fields and records one metadata.changed event", () =>
  withAsset(async (ctx, _assetId, packId) => {
    await writeFields(withActor(ctx, IMPORTER), "pack", packId, {
      description: "Trees.",
      version: "1.2",
    });
    const events = await ctx.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "metadata.changed")
      .execute();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.entity, "pack");
    assert.equal(events[0]?.entity_id, packId);
    assert.equal(events[0]?.actor_source, "importer");
  }));

test("records no event when everything was protected", () =>
  withAsset(async (ctx, id) => {
    await writeFields(ctx, "asset", id, { name: "Mine" });
    const before = (await ctx.db.selectFrom("events").select("id").execute()).length;
    await writeFields(withActor(ctx, IMPORTER), "asset", id, { name: "theirs" });
    assert.equal((await ctx.db.selectFrom("events").select("id").execute()).length, before);
  }));

test("rejects a field outside the allow-list", () =>
  withAsset(async (ctx, id) => {
    await assert.rejects(writeFields(ctx, "asset", id, { status: "reviewed" }), /status/);
    await assert.rejects(writeFields(ctx, "asset", id, { vendor: "x" }), /vendor/);
  }));

test("rejects a write to an entity that does not exist", () =>
  withAsset(async (ctx) => {
    await assert.rejects(writeFields(ctx, "asset", ctx.newId(), { name: "x" }), /does not exist/);
  }));

test("only a person can accept a value", () =>
  withAsset(async (ctx, id) => {
    await writeFields(withActor(ctx, AGENT), "asset", id, { name: "Agent Name" });
    await assert.rejects(acceptFields(withActor(ctx, AGENT), "asset", id), /human/);
    await assert.rejects(acceptFields(withActor(ctx, IMPORTER), "asset", id), /human/);
    const row = await ctx.db
      .selectFrom("provenance")
      .select("accepted_at")
      .where("entity_id", "=", id)
      .executeTakeFirstOrThrow();
    assert.equal(row.accepted_at, null);
  }));

test("accepting fields records one metadata.accepted event, and none when nothing is accepted", () =>
  withAsset(async (ctx, id) => {
    const acceptedEvents = () =>
      ctx.db.selectFrom("events").selectAll().where("type", "=", "metadata.accepted").execute();
    await acceptFields(ctx, "asset", id);
    assert.equal((await acceptedEvents()).length, 0);

    await writeFields(withActor(ctx, AGENT), "asset", id, { name: "A", kind: "sprite" });
    await acceptFields(ctx, "asset", id);
    const events = await acceptedEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.entity, "asset");
    assert.equal(events[0]?.entity_id, id);
    assert.equal(events[0]?.actor_source, "human");
  }));
