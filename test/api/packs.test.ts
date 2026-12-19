import assert from "node:assert/strict";
import { test } from "node:test";

import { packDetailsSchema } from "../../src/api/contract.ts";
import { assertRefused, openTestApi } from "../support/api.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";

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
