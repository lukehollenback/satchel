import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { writeFields } from "../../src/query/fields.ts";
import { listInbox } from "../../src/query/inbox.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { createStagedPack, type PackStatus, refreshPackStatus } from "../../src/query/packs.ts";
import { reviewPacks, sendPacksBack } from "../../src/query/reviews.ts";
import { countFacets } from "../../src/query/search.ts";
import { refreshStatus } from "../../src/query/search-index.ts";
import { deferred } from "../support/deferred.ts";
import { openTestLibrary } from "../support/library.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";
import { withQueryHook, writtenTable } from "../support/query-hook.ts";

const AGENT = { source: "agent", name: "indexer" } as const;

async function withLibrary(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

/** The status of each asset of a pack and of the pack itself, with the index beside it. */
async function statusesOf({ db }: Context, packId: string) {
  const rows = await db
    .selectFrom("assets")
    .innerJoin("asset_search", "asset_search.asset_id", "assets.id")
    .select(["assets.name", "assets.status", "asset_search.status as indexed"])
    .where("assets.pack_id", "=", packId)
    .orderBy("assets.name")
    .execute();
  for (const row of rows) assert.equal(row.indexed, row.status, row.name);
  const pack = await db
    .selectFrom("packs")
    .select("status")
    .where("id", "=", packId)
    .executeTakeFirstOrThrow();
  return { pack: pack.status, assets: rows.map((row) => row.status) };
}

async function setStatus(ctx: Context, name: string, status: PackStatus): Promise<void> {
  const { db } = ctx;
  const assets = await db.selectFrom("assets").select("id").where("name", "=", name).execute();
  const ids = assets.map(({ id }) => id);
  await db.updateTable("assets").set({ status }).where("id", "in", ids).execute();
  await refreshStatus(ctx, ids, status);
}

/** Everything that a review could change, without the pack that was chosen. */
async function everythingBut({ db }: Context, packId: string) {
  const assets = await db.selectFrom("assets").selectAll().orderBy("id").execute();
  const others = assets.filter((asset) => asset.pack_id !== packId);
  const ids = new Set([...others.map((asset) => asset.id)]);
  const packs = await db.selectFrom("packs").selectAll().where("id", "!=", packId).execute();
  for (const pack of packs) ids.add(pack.id);
  const provenance = await db.selectFrom("provenance").selectAll().orderBy("id").execute();
  const search = await db.selectFrom("asset_search").selectAll().orderBy("id").execute();
  return {
    others,
    packs,
    provenance: provenance.filter((row) => ids.has(row.entity_id)),
    search: search.filter((row) => ids.has(row.asset_id)),
  };
}

/** The events of what a person did. The library was filled by others. */
const events = ({ db }: Context) =>
  db.selectFrom("events").selectAll().where("actor_source", "=", "human").orderBy("id").execute();

test("AC-R7 a review accepts what agents said, and confirms no license", () =>
  withLibrary(async (ctx) => {
    const agent = withActor(ctx, AGENT);
    const mit = await licenseIdOf(ctx, "mit");
    const packs = [await addPack(ctx, "Trees", ["Elm", "Oak"]), await addPack(ctx, "Doors")];
    for (const packId of packs) {
      await propose(ctx, packId, mit);
      await writeFields(agent, "pack", packId, { description: "Of an agent." });
    }
    await propose(ctx, packs[0] ?? "", mit, ["Elm"]);
    assert.deepEqual(await reviewPacks(ctx, packs), { changed: 2 });
    for (const packId of packs) {
      assert.equal((await getPack(ctx, packId)).license?.state, "proposed");
    }
    const { licenseStates } = await countFacets(ctx, {});
    assert.deepEqual(licenseStates, [{ value: "proposed", count: 3 }]);
    const open = await ctx.db
      .selectFrom("provenance")
      .select(["entity", "field"])
      .distinct()
      .where("source", "!=", "human")
      .where("accepted_at", "is", null)
      .orderBy("entity")
      .execute();
    assert.deepEqual(open, [
      { entity: "asset", field: "license" },
      { entity: "pack", field: "license" },
    ]);
  }));

test("AC-R8 only the chosen packs are reviewed, with one event for each, and once", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees", ["Ash", "Elm", "Fir", "Oak"]);
    await addPack(ctx, "Doors");
    await setStatus(ctx, "Ash", "ignored");
    await setStatus(ctx, "Elm", "analyzed");
    await setStatus(ctx, "Fir", "reviewed");
    const others = await everythingBut(ctx, trees);
    assert.deepEqual(await reviewPacks(ctx, [trees, trees]), { changed: 1 });
    assert.deepEqual(await everythingBut(ctx, trees), others);
    assert.deepEqual(await statusesOf(ctx, trees), {
      pack: "reviewed",
      assets: ["ignored", "reviewed", "reviewed", "reviewed"],
    });
    const [event, ...more] = await events(ctx);
    assert.deepEqual(
      [event?.type, event?.entity, event?.entity_id, event?.actor, more.length],
      ["pack.reviewed", "pack", trees, "tester", 0],
    );
    const provenance = await ctx.db.selectFrom("provenance").selectAll().execute();
    assert.deepEqual(await reviewPacks(ctx, [trees]), { changed: 0 });
    assert.equal((await events(ctx)).length, 1);
    assert.deepEqual(await ctx.db.selectFrom("provenance").selectAll().execute(), provenance);
  }));

test("AC-R4 a pack that is sent back is offered again and keeps what a person accepted", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees", ["Ash", "Elm", "Oak"]);
    await writeFields(withActor(ctx, AGENT), "pack", packId, { description: "Of an agent." });
    await setStatus(ctx, "Ash", "ignored");
    await setStatus(ctx, "Elm", "analyzed");
    await reviewPacks(ctx, [packId]);
    assert.deepEqual(await sendPacksBack(ctx, [packId]), { changed: 1 });
    assert.deepEqual(await statusesOf(ctx, packId), {
      pack: "imported",
      assets: ["ignored", "imported", "imported"],
    });
    const origins = await ctx.db
      .selectFrom("provenance")
      .select(["entity", "field", "source", "accepted_at"])
      .where("field", "in", ["status", "description"])
      .execute();
    const statuses = origins.filter((row) => row.field === "status" && row.entity === "asset");
    assert.equal(statuses.length, 3);
    assert.ok(statuses.every((row) => row.source !== "human" && row.accepted_at === null));
    const description = origins.find((row) => row.field === "description");
    assert.ok(description?.accepted_at, "It was accepted, and that stays.");
    assert.deepEqual(
      (await events(ctx)).map((event) => event.type),
      ["pack.reviewed", "pack.sent_back"],
    );
    assert.deepEqual(await sendPacksBack(ctx, [packId]), { changed: 0 });
    assert.equal((await events(ctx)).length, 2);
  }));

test("a review takes a pack out of what the Inbox says is ready for one", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees");
    await setStatus(ctx, "Oak", "analyzed");
    await refreshPackStatus(ctx, packId);
    const ready = async () =>
      (await listInbox(ctx)).filter((item) => item.type === "ready-for-review").length;
    assert.equal(await ready(), 1);
    await reviewPacks(ctx, [packId]);
    assert.equal(await ready(), 0);
  }));

test("a pack that is unknown or not imported yet refuses the whole request", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees");
    const staged = await createStagedPack(withActor(ctx, IMPORTER), "Doors", "Doors");
    for (const change of [reviewPacks, sendPacksBack]) {
      await assert.rejects(change(ctx, [trees, "gone"]), { name: "NotFoundError" });
      await assert.rejects(change(ctx, [trees, staged]), {
        name: "EditConflictError",
        message: 'These packs are not imported yet, so nothing was changed: "Doors".',
      });
      const agent = withActor(ctx, AGENT);
      await assert.rejects(async () => change(agent, [trees]), /Only a human can/);
    }
    assert.deepEqual(await statusesOf(ctx, trees), { pack: "imported", assets: ["imported"] });
    assert.deepEqual(await events(ctx), []);
  }));

test("AC-R9 other work is done between two packs, and not after all of them", () =>
  withLibrary(async (ctx) => {
    const packs: string[] = [];
    for (let n = 0; n < 6; n += 1) packs.push(await addPack(ctx, `Pack ${n}`));
    const began = deferred();
    let finished = false;
    const slow = withQueryHook(ctx, {
      before: (node) => {
        if (writtenTable(node) === "events") began.resolve();
      },
    });
    const review = reviewPacks(slow, packs).then((result) => {
      finished = true;
      return result;
    });
    await began.promise;
    await ctx.db.updateTable("packs").set({ description: "Meanwhile." }).execute();
    assert.equal(finished, false, "A change of something else did not wait for all packs.");
    assert.deepEqual(await review, { changed: 6 });
  }));

test("AC-R9 a review that stops halfway says how far it came, and the next one does the rest", () =>
  withLibrary(async (ctx) => {
    const packs: string[] = [];
    for (const name of ["Ash", "Elm", "Oak"]) packs.push(await addPack(ctx, name, [name, "Leaf"]));
    let written = 0;
    const failing = (at: number) =>
      withQueryHook(ctx, {
        before: (node) => {
          if (writtenTable(node) !== "events") return;
          written += 1;
          if (written === at) throw new Error("The disk is gone.");
        },
      });
    await assert.rejects(reviewPacks(failing(1), packs), /The disk is gone/, "Nothing was done.");
    written = 0;
    await assert.rejects(reviewPacks(failing(3), packs), {
      name: "StoppedHalfwayError",
      message:
        "Only 2 of 3 packs were done, because something went wrong in Satchel. Try again to do the rest.",
    });
    const all = await Promise.all(packs.map((packId) => statusesOf(ctx, packId)));
    assert.deepEqual(
      all.map(({ pack, assets }) => [pack, ...assets]),
      [
        ["reviewed", "reviewed", "reviewed"],
        ["reviewed", "reviewed", "reviewed"],
        ["imported", "imported", "imported"],
      ],
    );
    assert.deepEqual(await reviewPacks(ctx, packs), { changed: 1 });
    assert.equal((await events(ctx)).length, 3);
  }));
