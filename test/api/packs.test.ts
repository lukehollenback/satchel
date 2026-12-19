import assert from "node:assert/strict";
import { test } from "node:test";

import { sql } from "kysely";

import {
  changedPacksSchema,
  packDetailsSchema,
  reviewedPacksSchema,
} from "../../src/api/contract.ts";
import { assertRefused, errorOf, openTestApi, type TestApi } from "../support/api.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";

const GONE = "01JAAAAAAAAAAAAAAAAAAAAAAA";

test("AC-L37 a purchase is saved, refused when it changed, and removed", async (t) => {
  const api = await openTestApi(t);
  const packId = await addPack(api.ctx, "Trees");
  const path = `/packs/${packId}/entitlement`;
  const save = (revision: string | null, entitlement: unknown) =>
    api.post(path, { revision, entitlement }, "PUT");
  const shown = async () => (await api.read(`/packs/${packId}`, packDetailsSchema)).entitlement;
  await assertRefused(await save(null, { store: "Shop" }), 400, "bad_request", /has no license/);
  await propose(api.ctx, packId, await licenseIdOf(api.ctx, "mit"));
  assert.equal((await save(null, { store: " Shop ", seats: 3, account: "" })).status, 204);
  const first = (await shown()) ?? assert.fail();
  assert.deepEqual([first.store, first.seats, first.account], ["Shop", 3, null]);
  await assertRefused(await save(null, { store: "Other" }), 409, "conflict", /Look at it again/);
  // What is wrong with a field is told there (AC-D17).
  for (const wrong of [{ seats: 0 }, { seats: 1.5 }, { store: "a\nb" }]) {
    const { status, fields } = await errorOf(await save(first.revision, wrong));
    assert.deepEqual([status, Object.keys(fields ?? {})], [400, Object.keys(wrong)]);
  }
  await assertRefused(await save(first.revision, { price: 3 }), 400, "bad_request");
  assert.equal((await save(first.revision, null)).status, 204);
  assert.equal(await shown(), null);
});

const shownPacks = (api: TestApi, ids: readonly string[]) =>
  Promise.all(
    ids.map(async (id) => ({
      id,
      revision: (await api.read(`/packs/${id}`, packDetailsSchema)).reviewRevision,
    })),
  );

test("AC-R4 AC-R8 packs are reviewed and sent back through the API", async (t) => {
  const api = await openTestApi(t);
  const packIds = [await addPack(api.ctx, "Trees"), await addPack(api.ctx, "Doors")];
  const review = async (packs: unknown) =>
    reviewedPacksSchema.parse(await (await api.post("/packs/reviewed", { packs })).json());
  const sendBack = async () =>
    changedPacksSchema.parse(await (await api.post("/packs/imported", { packIds })).json());
  const statuses = async () =>
    (await api.ctx.db.selectFrom("packs").select("status").execute()).map((row) => row.status);
  const shown = await shownPacks(api, packIds);
  assert.deepEqual(await review(shown), { changed: 2, outdated: [] });
  assert.deepEqual(await statuses(), ["reviewed", "reviewed"]);
  assert.deepEqual(await review(shown), { changed: 0, outdated: [] });
  assert.deepEqual(await sendBack(), { changed: 2 });
  assert.deepEqual(await statuses(), ["imported", "imported"]);
  assert.deepEqual(await review(shown), { changed: 0, outdated: packIds }, "It changed since.");
  const packs = [...shown, { id: GONE, revision: "1" }];
  for (const [path, empty, unknown] of [
    ["/packs/reviewed", { packs: [] }, { packs }],
    ["/packs/imported", { packIds: [] }, { packIds: [...packIds, GONE] }],
  ] as const) {
    await assertRefused(await api.post(path, empty), 400, "bad_request");
    await assertRefused(await api.post(path, unknown), 404, "not_found");
  }
  await assertRefused(await api.post("/packs/reviewed", { packIds }), 400, "bad_request");
});

test("AC-R9 a review that stops halfway says how far it came, and is reported", async (t) => {
  const api = await openTestApi(t);
  const packIds = [await addPack(api.ctx, "Trees"), await addPack(api.ctx, "Doors")];
  await sql`CREATE TRIGGER broken BEFORE INSERT ON events
    WHEN EXISTS (SELECT 1 FROM events WHERE type = 'pack.reviewed')
    BEGIN SELECT RAISE(ABORT, 'secret detail'); END`.execute(api.ctx.db);
  const packs = await shownPacks(api, packIds);
  const stopped = await api.post("/packs/reviewed", { packs });
  const message = await assertRefused(stopped, 500, "internal", /^Only 1 of 2 packs were done/);
  assert.doesNotMatch(message, /secret/);
  assert.equal(api.errors.length, 1);
  const [error] = api.errors.splice(0);
  assert.match(String((error as Error).cause), /secret detail/, "The log says why.");
  await sql`DROP TRIGGER broken`.execute(api.ctx.db);
  const rest = await api.post("/packs/reviewed", { packs });
  assert.deepEqual(await rest.json(), { changed: 1, outdated: [] });
});
