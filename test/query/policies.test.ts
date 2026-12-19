import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { getAsset } from "../../src/query/asset-details.ts";
import { assignLicense, createLicense } from "../../src/query/license-admin.ts";
import { LICENSE_STATES, type LicenseState } from "../../src/query/licenses.ts";
import { getPack } from "../../src/query/pack-details.ts";
import {
  createPolicy,
  deletePolicy,
  editPolicy,
  foretellPolicy,
  getPolicy,
  listPolicies,
  makeDefaultPolicy,
  type PolicyInput,
} from "../../src/query/policies.ts";
import {
  type AssetFilter,
  countFacets,
  listPackAssets,
  searchShelves,
} from "../../src/query/search.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { LICENSE_TERMS, type LicenseTermValue } from "../../src/rules/license-terms.ts";
import { type BlockReason, evaluatePolicy, type PolicyRules } from "../../src/rules/policy.ts";
import { editAssetShown, editPackShown } from "../support/edits.ts";
import { pick, seededRandom } from "../support/generated-packs.ts";
import { openDatabaseFolder, openTestLibrary } from "../support/library.ts";
import {
  addPack,
  confirmShown,
  editShown,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
} from "../support/licenses.ts";
import { recordStatements, withQueryHook } from "../support/query-hook.ts";

const AGENT = { source: "agent", name: "indexer" } as const;

async function withLibrary(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

const policyNamed = async (ctx: Context, name: string) =>
  (await listPolicies(ctx)).find((policy) => policy.name === name) ?? assert.fail(name);

/** Saves another policy right after the page was opened. */
async function editNow(ctx: Context, id: string, changes: Partial<PolicyInput>): Promise<void> {
  const { name, rules, allowUnconfirmed, revision } = await getPolicy(ctx, id);
  await editPolicy(ctx, { id, revision, name, rules, allowUnconfirmed, ...changes });
}

async function countEvents(ctx: Context): Promise<number> {
  return (await ctx.db.selectFrom("events").select("id").execute()).length;
}

/** Each asset that is not ignored with what blocks it, worked out from the tables alone. */
async function judgeAll(
  { db }: Context,
  policy: PolicyInput,
): Promise<
  ReadonlyMap<string, { readonly pack: string; readonly reasons: readonly BlockReason[] }>
> {
  const terms = await db.selectFrom("license_terms").selectAll().execute();
  const termsOf = Map.groupBy(terms, (term) => term.license_id);
  const rows = await db
    .selectFrom("assets")
    .innerJoin("packs", "packs.id", "assets.pack_id")
    .select(["assets.id", "packs.id as pack", "assets.license_id as own", "packs.license_id"])
    .select(["assets.license_state as ownState", "packs.license_state as packState"])
    .where("assets.status", "!=", "ignored")
    .execute();
  return new Map(
    rows.map((row) => {
      const id = row.own ?? row.license_id;
      const state = (row.own === null ? row.packState : row.ownState) ?? "unknown";
      const answers = termsOf.get(id ?? "") ?? [];
      const license =
        id === null
          ? null
          : {
              state,
              terms: Object.fromEntries(
                answers.map((term) => [term.term_key, term.value as LicenseTermValue]),
              ),
            };
      return [row.id, { pack: row.pack, reasons: evaluatePolicy(policy, license) }];
    }),
  );
}

const sumOf = (numbers: readonly number[]): number => numbers.reduce((sum, n) => sum + n, 0);

/** Every place that says what a policy allows has to agree with the one function. */
async function assertAllAgree(ctx: Context, step: string): Promise<void> {
  const packIds = (await ctx.db.selectFrom("packs").select("id").execute()).map(({ id }) => id);
  for (const policy of await listPolicies(ctx)) {
    const label = `${step}, ${policy.name}`;
    const expected = await judgeAll(ctx, policy);
    const passes = (id: string) => expected.get(id)?.reasons.length === 0;
    const allowed = [...expected.keys()].filter(passes);
    assert.deepEqual([policy.passing, policy.total], [allowed.length, expected.size], label);

    const { blockedBy } = await getPolicy(ctx, policy.id);
    const reasons = [...expected.values()].flatMap((one) => one.reasons);
    const byReason = Map.groupBy(reasons, (reason) => reason);
    assert.deepEqual(
      Object.fromEntries(blockedBy.map(({ reason, assets }) => [reason, assets])),
      Object.fromEntries([...byReason].map(([reason, all]) => [reason, all.length])),
      label,
    );

    for (const result of [undefined, "allowed", "blocked"] as const) {
      const filter: AssetFilter = {
        policy: { id: policy.id, ...(result === undefined ? {} : { result }) },
      };
      const wanted = [...expected.keys()].filter(
        (id) => result === undefined || passes(id) === (result === "allowed"),
      );
      const found: string[] = [];
      for (const packId of packIds) {
        const { items } = await listPackAssets(ctx, { ...filter, packId }, { limit: 99 });
        for (const card of items) {
          found.push(card.id);
          assert.deepEqual(card.blockedBy, expected.get(card.id)?.reasons, label);
        }
      }
      assert.deepEqual(found.sort(), wanted.toSorted(), `${label}, ${result}`);

      const facets = await countFacets(ctx, filter);
      const blocked = expected.size - allowed.length;
      assert.deepEqual(facets.policy, { allowed: allowed.length, blocked }, label);
      assert.equal(facets.total, wanted.length, label);
      assert.equal(sumOf(facets.kinds.map(({ count }) => count)), wanted.length, label);
      const shelves = (await searchShelves(ctx, filter, { limit: 50, perShelf: 99 })).items;
      assert.equal(shelves.length, facets.packs, label);
      for (const shelf of shelves) {
        const own = (ids: readonly string[]) =>
          ids.filter((id) => expected.get(id)?.pack === shelf.packId);
        assert.deepEqual([shelf.total, shelf.allowed], [own(wanted).length, own(allowed).length]);
        assert.deepEqual(shelf.assets.map(({ id }) => id).sort(), own(wanted).sort(), label);
      }
    }
    for (const [id, { reasons }] of [...expected].slice(0, 5)) {
      const view = { id: policy.id, name: policy.name, blockedBy: reasons };
      assert.deepEqual((await getAsset(ctx, id, policy.id)).policy, view, label);
    }
  }
}

test("AC-L32 AC-L7 AC-Q18 search, counts, cards and pages agree with the one function", () =>
  withLibrary(async (ctx) => {
    const random = seededRandom(32);
    const values: readonly LicenseTermValue[] = ["yes", "no", "unknown"];
    const randomTerms = () =>
      Object.fromEntries(LICENSE_TERMS.map(({ key }) => [key, { value: pick(random, values) }]));
    const licenses = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
    for (let n = 0; n < 5; n += 1) {
      licenses.push(await createLicense(ctx, { name: `License ${n}`, terms: randomTerms() }));
    }
    const names = ["Ash", "Elm", "Fir", "Oak"];
    const packs: string[] = [];
    for (let n = 0; n < 14; n += 1) {
      const packId = await addPack(ctx, `Pack ${n}`, names);
      packs.push(packId);
      if (n % 4 !== 0) {
        await propose(ctx, packId, pick(random, licenses), "pack", pick(random, LICENSE_STATES));
      }
      for (const name of names.filter(() => random() < 0.3)) {
        await propose(ctx, packId, pick(random, licenses), [name], pick(random, LICENSE_STATES));
      }
    }
    await ctx.db
      .updateTable("assets")
      .set({ status: "ignored" })
      .where("pack_id", "=", packs[0] ?? "")
      .where("name", "=", "Ash")
      .execute();
    for (let n = 0; n < 12; n += 1) {
      const rules = Object.fromEntries(
        LICENSE_TERMS.filter(() => random() < 0.2).map(({ key }) => [
          key,
          pick(random, [["yes"], ["no"], ["yes", "no"]] as const),
        ]),
      ) as PolicyRules;
      await createPolicy(ctx, { name: `Policy ${n}`, rules, allowUnconfirmed: n % 2 === 0 });
    }
    // The states of an index are written by what changes a pack, so the ignored one needs that too.
    await assignLicense(ctx, packs.slice(0, 1), licenses[0] ?? "", PAGES_ALLOWED);
    await refreshPackSearch(ctx, packs[0] ?? "");
    await assertAllAgree(ctx, "at first");

    const local = await editShown(ctx, licenses[0] ?? "", { commercial_use: { value: "no" } });
    await assertAllAgree(ctx, "after the terms of a curated license changed");
    await editShown(ctx, licenses[3] ?? "", { commercial_use: { value: "yes" } });
    await assertAllAgree(ctx, "after other terms");
    await assignLicense(ctx, packs.slice(0, 5), local, PAGES_ALLOWED);
    await assertAllAgree(ctx, "after another license");
    await confirmShown(ctx, local, packs.slice(0, 5));
    await assertAllAgree(ctx, "after a confirmation");
    const editNext = (index: number, fields: Parameters<typeof editPackShown>[2]) =>
      editPackShown(ctx, packs[index] ?? assert.fail(), fields);
    await editNext(6, { licenseId: null });
    await editNext(7, { licenseId: local });
    await editNext(8, { isIgnored: true });
    // A new name writes the words of the pack again, and has to take the license along.
    await editNext(9, { name: "Renamed", licenseId: licenses[4] ?? null });
    await assertAllAgree(ctx, "after edits of packs");

    const { items } = await listPackAssets(ctx, { packId: packs[9] ?? "" }, { limit: 9 });
    const inRenamed = (name: string) => items.find((card) => card.name === name)?.id ?? "";
    await editAssetShown(ctx, inRenamed("Elm"), { licenseId: licenses[5] ?? null });
    await editAssetShown(ctx, inRenamed("Fir"), { licenseId: local });
    await editAssetShown(ctx, inRenamed("Oak"), { isIgnored: true });
    await assertAllAgree(ctx, "after edits of assets");
    await editAssetShown(ctx, inRenamed("Elm"), { name: "Elm Tree", licenseId: null });
    await editNext(8, { isIgnored: false });
    await assertAllAgree(ctx, "after a license was taken back and a pack, too");
    for (const { id, allowUnconfirmed } of await listPolicies(ctx)) {
      const rules: PolicyRules = { commercial_use: [pick(random, ["yes", "no"] as const)] };
      await editNow(ctx, id, { rules, allowUnconfirmed: !allowUnconfirmed });
    }
    await assertAllAgree(ctx, "after other rules");
  }));

const YES = { commercial_use: { value: "yes" } } as const;
const NO = { commercial_use: { value: "no" } } as const;

/**
 * Reads again and again on one connection, while another one writes after the first statement, then
 * after the second and so on, until a read has fewer statements. Each time it is about a new pack.
 */
async function readAtEachMoment(
  t: TestContext,
  { terms, state }: { readonly terms: typeof YES | typeof NO; readonly state: LicenseState },
  write: (ctx: Context, licenseId: string, packId: string) => Promise<unknown>,
  read: (ctx: Context, packId: string, policyId: string) => Promise<void>,
): Promise<void> {
  const { open } = await openDatabaseFolder(t);
  const [writing, reading] = [await open(), await open()];
  const rules: PolicyRules = { commercial_use: ["yes"] };
  const policyId = await createPolicy(writing, { name: "Shop", rules, allowUnconfirmed: false });
  let moments = 0;
  for (let isWritten = true; isWritten; moments += 1) {
    const licenseId = await createLicense(writing, { name: `License ${moments}`, terms });
    const packId = await addPack(writing, `Pack ${moments}`, ["One"]);
    await propose(writing, packId, licenseId, "pack", state);
    isWritten = false;
    let statements = 0;
    const after = async () => {
      statements += 1;
      if (statements !== moments + 1) return;
      isWritten = true;
      await write(writing, licenseId, packId);
    };
    await read(withQueryHook(reading, { after }), packId, policyId);
  }
  assert.ok(moments > 3, `Only ${moments} moments were tried.`);
}

test("AC-L32 a pack shows the terms that its result is about, whatever is edited meanwhile", (t) =>
  readAtEachMoment(
    t,
    { terms: YES, state: "confirmed" },
    (ctx, licenseId) => editShown(ctx, licenseId, NO),
    async (ctx, packId, policyId) => {
      const { license, policy } = await getPack(ctx, packId, policyId);
      const answer = license?.terms.find((term) => term.key === "commercial_use")?.value;
      assert.deepEqual(policy?.blockedBy, answer === "yes" ? [] : ["commercial_use"]);
    },
  ));

test("AC-L32 a shelf and its cards agree, whatever is confirmed meanwhile", (t) =>
  readAtEachMoment(
    t,
    { terms: YES, state: "proposed" },
    (ctx, licenseId, packId) => confirmShown(ctx, licenseId, [packId]),
    async (ctx, packId, policyId) => {
      const filter = { packId, policy: { id: policyId } };
      const { items } = await searchShelves(ctx, filter, { limit: 5, perShelf: 5 });
      const [shelf = assert.fail()] = items;
      const allowed = shelf.assets.filter((card) => card.blockedBy?.length === 0).length;
      assert.equal(shelf.allowed, allowed);
    },
  ));

/** How many assets each page says that a policy allows. */
async function listAllowedCounts(ctx: Context, policyId: string, packId: string) {
  const filter = { packId, policy: { id: policyId, result: "allowed" } } as const;
  const { rules, allowUnconfirmed, passing } = await getPolicy(ctx, policyId);
  return [
    passing,
    (await foretellPolicy(ctx, { rules, allowUnconfirmed })).passing,
    (await policyNamed(ctx, "Shop")).passing,
    (await countFacets(ctx, filter)).policy?.allowed,
    (await searchShelves(ctx, filter, { limit: 5, perShelf: 5 })).items.length,
    (await listPackAssets(ctx, filter, { limit: 5 })).items.length,
  ];
}

async function assertNoneAllowed(ctx: Context, packId: string, policyId: string): Promise<void> {
  assert.deepEqual(new Set(await listAllowedCounts(ctx, policyId, packId)), new Set([0]));
}

test("AC-L32 an asset whose license is confirmed only without its terms is never allowed", (t) =>
  readAtEachMoment(
    t,
    { terms: YES, state: "proposed" },
    async (ctx, licenseId, packId) => {
      await editShown(ctx, licenseId, NO);
      await confirmShown(ctx, licenseId, [packId]);
    },
    assertNoneAllowed,
  ));

test("AC-L32 an asset whose license gets its terms only unconfirmed is never allowed", (t) =>
  readAtEachMoment(
    t,
    { terms: NO, state: "confirmed" },
    async (ctx, licenseId, packId) => {
      await propose(ctx, packId, licenseId);
      await editShown(ctx, licenseId, YES);
    },
    assertNoneAllowed,
  ));

test("AC-L32 a read ends with one state also while others write without a pause", {
  timeout: 60_000,
}, async (t) => {
  const { open } = await openDatabaseFolder(t);
  const [writing, reading] = [await open(), await open()];
  const rules: PolicyRules = { commercial_use: ["yes"] };
  const policyId = await createPolicy(writing, { name: "Shop", rules, allowUnconfirmed: false });
  const licenseId = await createLicense(writing, { name: "License", terms: YES });
  const packId = await addPack(writing, "Trees", ["Oak"]);
  await propose(writing, packId, licenseId);
  // The license allows something or is confirmed, but never both.
  const writes = [
    () => editShown(writing, licenseId, NO),
    () => confirmShown(writing, licenseId, [packId]),
    () => propose(writing, packId, licenseId),
    () => editShown(writing, licenseId, YES),
  ];
  let written = 0;
  const writeNext = async () => {
    const write = writes[written % writes.length];
    written += 1;
    await write?.();
  };
  const busy = withQueryHook(reading, { after: writeNext });
  for (let round = 0; round < writes.length; round += 1) {
    await assertNoneAllowed(busy, packId, policyId);
    // So that the next round meets the writes at other statements.
    await writeNext();
  }
});

test("AC-L3 an asset's own license counts and not its pack's, with its state", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees", ["Elm", "Oak"]);
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"), "pack", "confirmed");
    await propose(ctx, packId, await licenseIdOf(ctx, "cc0-1.0"), ["Oak"], "proposed");
    const policy = await policyNamed(ctx, "Commercial, No Attribution");
    const read = async () => {
      const filter = { packId, policy: { id: policy.id } };
      const { items } = await listPackAssets(ctx, filter, { limit: 9 });
      return Object.fromEntries(items.map((card) => [card.name, card.blockedBy]));
    };
    assert.deepEqual(await read(), {
      Elm: ["attribution_required"],
      Oak: ["license_unconfirmed"],
    });
    const page = await getPack(ctx, packId, policy.id);
    assert.deepEqual(page.policy?.blockedBy, ["attribution_required"], "The pack has its own.");
    await confirmShown(ctx, await licenseIdOf(ctx, "cc0-1.0"), [packId]);
    assert.deepEqual(await read(), { Elm: ["attribution_required"], Oak: [] });
  }));

test("AC-Q2 the result of a policy combines with the other filters, and the numbers add up", () =>
  withLibrary(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const trees = await addPack(ctx, "Trees", ["Elm", "Oak", "Old Oak"]);
    const doors = await addPack(ctx, "Doors", ["Oak Door", "Iron Door"]);
    await propose(ctx, trees, mit, "pack", "confirmed");
    const { id } = await policyNamed(ctx, "Commercial Game");
    const facets = (filter: AssetFilter) => countFacets(ctx, { query: "oak", ...filter });
    const all = await facets({ policy: { id } });
    assert.deepEqual([all.total, all.policy], [3, { allowed: 2, blocked: 1 }]);
    const allowed = await facets({ policy: { id, result: "allowed" } });
    assert.deepEqual([allowed.total, allowed.packs, allowed.policy], [2, 1, all.policy]);
    assert.deepEqual(allowed.licenseStates, [{ value: "confirmed", count: 2 }]);
    const narrow = await facets({
      licenseStates: ["unknown"],
      policy: { id, result: "allowed" },
    });
    assert.deepEqual([narrow.total, narrow.policy], [0, { allowed: 0, blocked: 1 }]);
    const without = await facets({});
    assert.equal(without.policy, null);

    const page = { limit: 9, perShelf: 9 };
    const blocked = { query: "oak", policy: { id, result: "blocked" } } as const;
    const shelves = (await searchShelves(ctx, blocked, page)).items;
    assert.deepEqual(
      shelves.map((shelf) => [shelf.packId, shelf.total, shelf.allowed]),
      [[doors, 1, 0]],
    );
    const plain = (await searchShelves(ctx, {}, page)).items;
    assert.ok(plain.every((shelf) => shelf.allowed === null));
    assert.ok(plain.every((shelf) => shelf.assets.every((card) => card.blockedBy === null)));
  }));

test("AC-Q3 the assets that a policy allows are read in parts without a gap", () =>
  withLibrary(async (ctx) => {
    const names = Array.from({ length: 9 }, (_, n) => `Tree ${n}`);
    const packId = await addPack(ctx, "Trees", names);
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, packId, mit, "pack", "confirmed");
    await propose(ctx, packId, mit, ["Tree 1", "Tree 4"], "proposed");
    const { id } = await policyNamed(ctx, "Commercial Game");
    for (const query of ["", "tree"]) {
      const filter = { packId, query, policy: { id, result: "allowed" } } as const;
      const found: string[] = [];
      let cursor: string | undefined;
      do {
        const page = { limit: 2, ...(cursor === undefined ? {} : { cursor }) };
        const { items, nextCursor } = await listPackAssets(ctx, filter, page);
        found.push(...items.map((card) => card.name));
        cursor = nextCursor ?? undefined;
      } while (cursor !== undefined);
      assert.deepEqual(
        found,
        names.filter((name) => !["Tree 1", "Tree 4"].includes(name)),
      );
      const { nextCursor } = await listPackAssets(ctx, filter, { limit: 2 });
      const other = { ...filter, policy: { id, result: "blocked" } } as const;
      await assert.rejects(
        listPackAssets(ctx, other, { limit: 2, cursor: nextCursor ?? assert.fail() }),
        /./,
        "A cursor belongs to one search.",
      );
    }
  }));

test("AC-Q18 another policy and an edit of one need no new count of the matches", () =>
  withLibrary(async (ctx) => {
    await addPack(ctx, "Trees", ["Elm", "Oak"]);
    const ids = (await listPolicies(ctx)).map((policy) => policy.id);
    const statements = await recordStatements(ctx, async (hooked) => {
      await countFacets(hooked, {});
      for (const id of ids) {
        for (const result of ["allowed", "blocked"] as const) {
          await countFacets(hooked, { policy: { id, result } });
          await searchShelves(hooked, { policy: { id, result } }, { limit: 5, perShelf: 5 });
        }
        await getPolicy(hooked, id);
      }
      await foretellPolicy(hooked, { rules: {}, allowUnconfirmed: true });
      await listPolicies(hooked);
    });
    assert.equal(
      statements.filter((text) => /FROM asset_search AS s\b.*GROUP BY/is.test(text)).length,
      1,
    );
  }));

test("the starter policies have the rules of the spec, and one is the default", () =>
  withLibrary(async (ctx) => {
    const yes = ["yes"];
    assert.deepEqual(
      (await listPolicies(ctx)).map(({ name, rules, allowUnconfirmed, isDefault }) => [
        name,
        rules,
        allowUnconfirmed,
        isDefault,
      ]),
      [
        ["AI Training", { ai_training: yes }, false, false],
        ["Commercial Game", { commercial_use: yes, modification: yes }, false, true],
        [
          "Commercial, No Attribution",
          { commercial_use: yes, modification: yes, attribution_required: ["no"] },
          false,
          false,
        ],
        [
          "Open-Source Repo",
          { commercial_use: yes, modification: yes, redistribute_source: yes },
          false,
          false,
        ],
      ],
    );
  }));

test("AC-L36 a starter policy that a person changed or deleted is as they left it", async (t) => {
  const { open } = await openDatabaseFolder(t);
  const ctx = await open();
  const training = await policyNamed(ctx, "AI Training");
  const repo = await policyNamed(ctx, "Open-Source Repo");
  const game = await policyNamed(ctx, "Commercial Game");
  await deletePolicy(ctx, training.id, training.revision);
  await makeDefaultPolicy(ctx, repo.id);
  await deletePolicy(ctx, game.id, game.revision);
  await editNow(ctx, repo.id, { name: "My Repo", rules: { modification: ["yes", "no"] } });
  const left = await listPolicies(ctx);
  assert.deepEqual(
    left.map((policy) => policy.name),
    ["Commercial, No Attribution", "My Repo"],
  );
  await ctx.db.destroy();
  assert.deepEqual(await listPolicies(await open()), left);
});

test("AC-L33 there is always one default policy, and it cannot be deleted", () =>
  withLibrary(async (ctx) => {
    const defaults = async () =>
      (await listPolicies(ctx)).filter((policy) => policy.isDefault).map(({ name }) => name);
    const game = await policyNamed(ctx, "Commercial Game");
    await assert.rejects(deletePolicy(ctx, game.id, game.revision), {
      name: "EditConflictError",
      message:
        'The policy "Commercial Game" is the default, so it was not deleted. Make another policy the default first.',
    });
    assert.deepEqual(await defaults(), ["Commercial Game"]);

    const training = await policyNamed(ctx, "AI Training");
    await makeDefaultPolicy(ctx, training.id);
    assert.deepEqual(await defaults(), ["AI Training"]);
    const events = await countEvents(ctx);
    await makeDefaultPolicy(ctx, training.id);
    assert.equal(await countEvents(ctx), events, "It was the default already.");
    await assert.rejects(makeDefaultPolicy(ctx, "gone"), { name: "NotFoundError" });
    assert.deepEqual(await defaults(), ["AI Training"]);
    assert.equal((await policyNamed(ctx, "Commercial Game")).revision, game.revision);
    await deletePolicy(ctx, game.id, game.revision);
    assert.equal((await listPolicies(ctx)).length, 3);
  }));

test("AC-L34 a policy that changed since is neither saved nor deleted", () =>
  withLibrary(async (ctx) => {
    const { id, revision, allowUnconfirmed } = await policyNamed(ctx, "AI Training");
    const rules: PolicyRules = { ai_training: ["yes"], ai_generation_input: ["yes"] };
    await editNow(ctx, id, { rules });
    const saved = await getPolicy(ctx, id);
    assert.deepEqual(saved.rules, rules);
    const old = { id, revision, name: "Mine", rules: {}, allowUnconfirmed };
    await assert.rejects(editPolicy(ctx, old), {
      name: "EditConflictError",
      message:
        'The policy "AI Training" changed since the page was opened, so nothing was saved. Look at it again.',
    });
    await assert.rejects(deletePolicy(ctx, id, revision), /so it was not deleted\. Look at it/);
    assert.deepEqual(await getPolicy(ctx, id), saved);

    const events = await countEvents(ctx);
    const sameRules: PolicyRules = { ai_generation_input: ["yes"], ai_training: ["yes", "yes"] };
    await editNow(ctx, id, { rules: sameRules });
    assert.equal(await countEvents(ctx), events, "The same rules in another order are no change.");
  }));

test("AC-L34 a name that is taken is refused, whatever its case, spacing and hidden characters", () =>
  withLibrary(async (ctx) => {
    const input = { rules: {}, allowUnconfirmed: false };
    await assert.rejects(createPolicy(ctx, { name: "ai  training", ...input }), {
      name: "NameTakenError",
      message:
        'The name "ai  training" already means the policy "AI Training". Choose another name.',
    });
    const id = await createPolicy(ctx, { name: "Mine", ...input });
    await assert.rejects(editNow(ctx, id, { name: "AI TRAINING" }), /already means the policy/);
    await assert.rejects(createPolicy(ctx, { name: "Mi\u200bne", ...input }), {
      name: "NameTakenError",
    });
    await editNow(ctx, id, { name: "MINE" });
    assert.equal((await getPolicy(ctx, id)).name, "MINE", "Its own name is free for it.");
    assert.equal((await listPolicies(ctx)).length, 5);
  }));

test("AC-L35 what rules would do is what the saved policy does, and asking changes nothing", () =>
  withLibrary(async (ctx) => {
    const trees = await addPack(ctx, "Trees", ["Elm", "Oak"]);
    await addPack(ctx, "Doors", ["Iron Door"]);
    await propose(ctx, trees, await licenseIdOf(ctx, "mit"));
    const rules: PolicyRules = { ai_training: ["yes"], commercial_use: ["yes"] };
    for (const allowUnconfirmed of [true, false]) {
      const before = [await countEvents(ctx), await listPolicies(ctx)];
      const foretold = await foretellPolicy(ctx, { rules, allowUnconfirmed });
      assert.deepEqual([await countEvents(ctx), await listPolicies(ctx)], before);
      const name = `Policy ${allowUnconfirmed}`;
      const id = await createPolicy(ctx, { name, rules, allowUnconfirmed });
      const { passing, total, blockedBy } = await getPolicy(ctx, id);
      assert.deepEqual({ passing, total, blockedBy }, foretold);
    }
    const { blockedBy } = await foretellPolicy(ctx, { rules, allowUnconfirmed: false });
    assert.deepEqual(blockedBy, [
      { reason: "ai_training", assets: 3 },
      { reason: "license_unconfirmed", assets: 2 },
      { reason: "license_missing", assets: 1 },
      { reason: "commercial_use", assets: 1 },
    ]);
  }));

test("only a person changes policies, and each change is an event", () =>
  withLibrary(async (ctx) => {
    const { id, revision } = await policyNamed(ctx, "AI Training");
    const input = { name: "Mine", rules: {}, allowUnconfirmed: true };
    for (const actor of [AGENT, IMPORTER]) {
      const other = withActor(ctx, actor);
      for (const attempt of [
        () => createPolicy(other, input),
        () => editPolicy(other, { id, revision, ...input }),
        () => deletePolicy(other, id, revision),
        () => makeDefaultPolicy(other, id),
      ]) {
        await assert.rejects(attempt, /Only a human can/);
      }
    }
    assert.equal(await countEvents(ctx), 0);
    const added = await createPolicy(ctx, input);
    await editNow(ctx, added, { name: "Ours" });
    await makeDefaultPolicy(ctx, added);
    await deletePolicy(ctx, id, revision);
    const events = await ctx.db.selectFrom("events").selectAll().orderBy("id").execute();
    assert.deepEqual(
      events.map((event) => [event.type, event.entity, event.entity_id, event.actor]),
      [
        ["policy.created", "policy", added, "tester"],
        ["policy.edited", "policy", added, "tester"],
        ["policy.made_default", "policy", added, "tester"],
        ["policy.deleted", "policy", id, "tester"],
      ],
    );
  }));
