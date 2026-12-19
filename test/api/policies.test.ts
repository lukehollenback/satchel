import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assetDetailsSchema,
  type CreatePolicyRequest,
  createdSchema,
  facetsSchema,
  packAssetsSchema,
  packDetailsSchema,
  policiesSchema,
  policyDetailsSchema,
  policyEffectSchema,
  shelvesSchema,
} from "../../src/api/contract.ts";
import { assertRefused, errorOf, openTestApi, type TestApi } from "../support/api.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";

const GONE = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const MINE: CreatePolicyRequest = {
  name: " Mine ",
  rules: { attribution_required: ["no"], commercial_use: ["yes"] },
  allowUnconfirmed: true,
};

const policyNamed = async (api: TestApi, name: string) =>
  (await api.read("/policies", policiesSchema)).items.find((policy) => policy.name === name) ??
  assert.fail(name);

test("AC-L33 AC-L34 policies are added, changed, chosen and deleted through the API", async (t) => {
  const api = await openTestApi(t);
  const created = await api.post("/policies", MINE);
  assert.equal(created.status, 201);
  const { id } = createdSchema.parse(await created.json());
  const path = `/policies/${id}`;
  const shown = await api.read(path, policyDetailsSchema);
  assert.deepEqual([shown.name, shown.rules], ["Mine", MINE.rules]);
  await assertRefused(await api.post("/policies", MINE), 409, "conflict", /already means/);

  const edit = { ...MINE, name: "Ours", revision: shown.revision };
  assert.equal((await api.post(path, edit, "PUT")).status, 204);
  await assertRefused(await api.post(path, edit, "PUT"), 409, "conflict", /changed since/);
  const { revision } = await policyNamed(api, "Ours");

  const remove = (of: string, seen: string) =>
    api.post(`/policies/${of}?revision=${seen}`, {}, "DELETE");
  await assertRefused(await remove(id, shown.revision), 409, "conflict", /changed since/);
  assert.equal((await api.post(`${path}/default`)).status, 204);
  await assertRefused(await remove(id, revision), 409, "conflict", /is the default/);
  const game = await policyNamed(api, "Commercial Game");
  assert.equal(game.isDefault, false);
  assert.equal((await remove(game.id, game.revision)).status, 204);
  const { items } = await api.read("/policies", policiesSchema);
  assert.deepEqual(
    items.filter((policy) => policy.isDefault).map((policy) => policy.name),
    ["Ours"],
  );
  assert.equal(items.length, 4);
});

test("rules that mean nothing are refused", async (t) => {
  const api = await openTestApi(t);
  for (const rules of [
    { commercial_use: [] },
    { commercial_use: ["unknown"] },
    { commercial_use: "yes" },
    { something_else: ["yes"] },
  ]) {
    const conditions = { rules, allowUnconfirmed: false };
    await assertRefused(await api.post("/policies/foretold", conditions), 400, "bad_request");
    const policy = { name: "Mine", ...conditions };
    await assertRefused(await api.post("/policies", policy), 400, "bad_request");
  }
  for (const name of ["", "  ", "two\nlines", "\u200b", " \u2800\u00ad"]) {
    // The name is told as a field, so that the form can say it there (AC-D17).
    const refused = await errorOf(await api.post("/policies", { ...MINE, name }));
    assert.deepEqual([refused.status, Object.keys(refused.fields ?? {})], [400, ["name"]]);
  }
});

test("AC-L35 AC-Q18 every page says what a policy allows, and they agree", async (t) => {
  const api = await openTestApi(t);
  const trees = await addPack(api.ctx, "Trees", ["Elm", "Oak"]);
  await propose(api.ctx, trees, await licenseIdOf(api.ctx, "mit"), "pack", "confirmed");
  await propose(api.ctx, trees, await licenseIdOf(api.ctx, "cc0-1.0"), ["Oak"], "confirmed");
  await addPack(api.ctx, "Doors");
  const policy = await policyNamed(api, "Commercial, No Attribution");
  const { id, name, rules, allowUnconfirmed } = policy;
  assert.deepEqual([policy.passing, policy.total], [1, 3]);

  const foretold = await api.post("/policies/foretold", { rules, allowUnconfirmed });
  const effect = policyEffectSchema.parse(await foretold.json());
  const details = await api.read(`/policies/${id}`, policyDetailsSchema);
  assert.deepEqual(effect, { passing: 1, total: 3, blockedBy: details.blockedBy });

  const facets = await api.read(`/facets?policy=${id}&policyResult=allowed`, facetsSchema);
  assert.deepEqual([facets.total, facets.policy], [1, { allowed: 1, blocked: 2 }]);
  const all = await api.read(`/shelves?policy=${id}`, shelvesSchema);
  assert.deepEqual(
    all.items.map((shelf) => [shelf.name, shelf.total, shelf.allowed]),
    [
      ["Doors", 1, 0],
      ["Trees", 2, 1],
    ],
  );
  const blocked = `policy=${id}&policyResult=blocked`;
  const { items } = await api.read(`/packs/${trees}/assets?${blocked}`, packAssetsSchema);
  assert.deepEqual(
    items.map((card) => [card.name, card.blockedBy]),
    [["Elm", ["attribution_required"]]],
  );

  const result = { id, name, blockedBy: ["attribution_required"] };
  const packPath = `/packs/${trees}`;
  const assetPath = `/assets/${items[0]?.id}`;
  const query = `?policy=${id}`;
  assert.deepEqual((await api.read(packPath + query, packDetailsSchema)).policy, result);
  assert.deepEqual((await api.read(assetPath + query, assetDetailsSchema)).policy, result);
  assert.equal((await api.read(packPath, packDetailsSchema)).policy, null);
  assert.equal((await api.read(assetPath, assetDetailsSchema)).policy, null);
});

test("a policy that is gone is 404, and a result needs a policy", async (t) => {
  const api = await openTestApi(t);
  const packId = await addPack(api.ctx, "Trees");
  for (const path of ["/shelves", "/facets", `/packs/${packId}/assets`]) {
    await assertRefused(await api.send(`${path}?policy=${GONE}`), 404, "not_found", /policy/);
    await assertRefused(await api.send(`${path}?policy=x`), 400, "bad_request", /policy/);
    const alone = await api.send(`${path}?policyResult=allowed`);
    await assertRefused(alone, 400, "bad_request", /only be chosen with a policy/);
  }
  await assertRefused(await api.send(`/packs/${packId}?policy=${GONE}`), 404, "not_found");
});
