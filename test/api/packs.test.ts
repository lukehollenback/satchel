import assert from "node:assert/strict";
import { test } from "node:test";

import { sql } from "kysely";

import { changedPacksSchema, packDetailsSchema } from "../../src/api/contract.ts";
import { assertRefused, openTestApi } from "../support/api.ts";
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
  for (const wrong of [{ seats: 0 }, { seats: 1.5 }, { store: "a\nb" }, { price: 3 }]) {
    await assertRefused(await save(first.revision, wrong), 400, "bad_request");
  }
  assert.equal((await save(first.revision, null)).status, 204);
  assert.equal(await shown(), null);
});

test("AC-R4 AC-R8 packs are reviewed and sent back through the API", async (t) => {
  const api = await openTestApi(t);
  const packIds = [await addPack(api.ctx, "Trees"), await addPack(api.ctx, "Doors")];
  const ask = async (path: string) =>
    changedPacksSchema.parse(await (await api.post(path, { packIds })).json());
  const statuses = async () =>
    (await api.ctx.db.selectFrom("packs").select("status").execute()).map((row) => row.status);
  assert.deepEqual(await ask("/packs/reviewed"), { changed: 2 });
  assert.deepEqual(await statuses(), ["reviewed", "reviewed"]);
  assert.deepEqual(await ask("/packs/reviewed"), { changed: 0 });
  assert.deepEqual(await ask("/packs/imported"), { changed: 2 });
  assert.deepEqual(await statuses(), ["imported", "imported"]);
  for (const path of ["/packs/reviewed", "/packs/imported"]) {
    await assertRefused(await api.post(path, { packIds: [] }), 400, "bad_request");
    const unknown = { packIds: [...packIds, GONE] };
    await assertRefused(await api.post(path, unknown), 404, "not_found");
  }
});

test("AC-R9 a review that stops halfway says how far it came, and is reported", async (t) => {
  const api = await openTestApi(t);
  const packIds = [await addPack(api.ctx, "Trees"), await addPack(api.ctx, "Doors")];
  await sql`CREATE TRIGGER broken BEFORE INSERT ON events
    WHEN EXISTS (SELECT 1 FROM events WHERE type = 'pack.reviewed')
    BEGIN SELECT RAISE(ABORT, 'secret detail'); END`.execute(api.ctx.db);
  const stopped = await api.post("/packs/reviewed", { packIds });
  const message = await assertRefused(stopped, 500, "internal", /^Only 1 of 2 packs were done/);
  assert.doesNotMatch(message, /secret/);
  assert.equal(api.errors.length, 1);
  const [error] = api.errors.splice(0);
  assert.match(String((error as Error).cause), /secret detail/, "The log says why.");
  await sql`DROP TRIGGER broken`.execute(api.ctx.db);
  const rest = await api.post("/packs/reviewed", { packIds });
  assert.deepEqual(await rest.json(), { changed: 1 });
});
