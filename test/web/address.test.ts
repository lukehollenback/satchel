import assert from "node:assert/strict";
import { test } from "node:test";

import { facetsQuerySchema } from "../../src/api/contract.ts";
import { ASSET_KINDS } from "../../src/rules/kinds.ts";
import {
  type Address,
  clearFilter,
  filterParams,
  idInPanel,
  isNarrowed,
  type LibraryFilter,
  readAddress,
  withPanel,
  writeAddress,
} from "../../web/src/address.ts";
import { pick, seededRandom } from "../support/generated-packs.ts";

const SUBJECTS = ["license", "pack", "asset", "archive"] as const;
const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_ID = "01BX5ZZKBKACTAV9WEVGEMMVRZ";
const TEXTS = [
  "a&b",
  "#1",
  "50%",
  "%26",
  "a+b c",
  " wall ",
  "🏰",
  "é",
  "=",
  "?x=1",
  "שלום",
  "/../",
];

const read = (path: string): Address => readAddress(new URL(path, "http://localhost:8480"));

function some<T>(random: () => number, items: readonly T[]): readonly T[] {
  return items.filter(() => random() < 0.4);
}

function generatedFilter(random: () => number): LibraryFilter {
  const [kind, tag] = [some(random, ASSET_KINDS), some(random, TEXTS)];
  const licenseState = some(random, ["unknown", "proposed", "confirmed"] as const);
  const status = some(random, ["staged", "imported", "reviewed"] as const);
  const result =
    random() < 0.5 ? { policyResult: pick(random, ["allowed", "blocked"] as const) } : {};
  return {
    ...(random() < 0.6 ? { query: pick(random, TEXTS) + pick(random, TEXTS) } : {}),
    ...(kind.length > 0 ? { kind } : {}),
    ...(random() < 0.3 ? { collectionId: OTHER_ID } : {}),
    ...(tag.length > 0 ? { tag } : {}),
    ...(random() < 0.3 ? { tagMode: "any" } : {}),
    ...(licenseState.length > 0 ? { licenseState } : {}),
    ...(status.length > 0 ? { status } : {}),
    ...(random() < 0.5 ? { policy: ID, ...result } : {}),
  };
}

test("AC-U16 every address is read back as it was written", () => {
  const random = seededRandom(16);
  for (let n = 0; n < 1000; n += 1) {
    const asset = random() < 0.5 ? { asset: OTHER_ID } : {};
    const filter = generatedFilter(random);
    const addresses: readonly Address[] = [
      { page: "library", ...asset, filter },
      { page: "pack", id: ID, ...asset, filter },
      { page: "pack", id: ID, info: true, filter },
      { page: pick(random, ["inbox", "licenses", "new-policy", "settings"] as const), filter: {} },
      { page: pick(random, ["license", "policy"] as const), id: ID, filter: {} },
      { page: "inbox", about: pick(random, SUBJECTS), filter: {} },
    ];
    for (const address of addresses) {
      const path = writeAddress(address);
      assert.deepEqual(read(path), address, path);
      assert.equal(writeAddress(read(path)), path);
    }
    // The API takes the same names and values.
    const params = filterParams(filter);
    const query = Object.fromEntries([...params.keys()].map((name) => [name, params.getAll(name)]));
    assert.deepEqual(facetsQuerySchema.parse(query), filter);
  }
});

test("AC-U16 an address is as short as it can be", () => {
  assert.equal(writeAddress({ page: "library", filter: {} }), "/");
  assert.equal(writeAddress({ page: "library", filter: { query: "", kind: [], tag: [] } }), "/");
  const filter: LibraryFilter = { query: "stone wall", kind: ["icon", "ui"] };
  assert.equal(
    writeAddress({ page: "pack", id: ID, asset: OTHER_ID, filter }),
    `/packs/${ID}?query=stone+wall&kind=icon&kind=ui&asset=${OTHER_ID}`,
  );
});

test("AC-U212 an address has one panel, and an asset comes before the pack", () => {
  const pack: Address = { page: "pack", id: ID, filter: {} };
  const asset: Address = { ...pack, asset: OTHER_ID };
  assert.deepEqual(read(`/packs/${ID}?info=true&asset=${OTHER_ID}`), asset);
  assert.equal(writeAddress({ ...asset, info: true }), `/packs/${ID}?asset=${OTHER_ID}`);
  assert.equal(writeAddress(withPanel(asset, ID)), `/packs/${ID}?info=true`);
  // The form is in the same panel, with the info below it or without.
  for (const query of ["edit=true", "info=true&edit=true"]) {
    const form = read(`/packs/${ID}?${query}`);
    assert.equal(idInPanel(form), ID);
    assert.equal(writeAddress(form), `/packs/${ID}?${query}`);
    assert.equal(writeAddress(withPanel(form, undefined)), `/packs/${ID}`);
    assert.deepEqual(read(`/packs/${ID}?${query}&asset=${OTHER_ID}`), asset);
  }
  for (const id of [ID, OTHER_ID, undefined]) {
    assert.equal(idInPanel(withPanel({ ...asset, info: true }, id)), id);
  }
  // Only a pack has one.
  assert.deepEqual(read("/?info=true"), { page: "library", filter: {} });
  assert.deepEqual(read(`/packs/${ID}?info=yes`), pack);
});

test("what an address holds that Satchel does not know is left out", () => {
  const library: Address = { page: "library", filter: {} };
  for (const path of [
    "/unknown",
    "/packs/forest",
    "/packs",
    "/policies",
    "/policies/old",
    "/inbox/",
    "/?kind=dragon&licenseState=maybe&status=lost&collectionId=1&asset=x&tagMode=all&color=red",
    "/?query=&tag=&kind=",
    "/?kind=toString",
    "/?policy=strict",
    // The server refuses a result without the policy that it is of.
    "/?policyResult=allowed",
  ]) {
    assert.deepEqual(read(path), library, path);
  }
  assert.deepEqual(read("/inbox?query=a&asset=1"), { page: "inbox", filter: {} });
  assert.deepEqual(read("/inbox?about=vendor"), { page: "inbox", filter: {} });
  assert.deepEqual(read("/licenses?about=pack"), { page: "licenses", filter: {} });
  // The server refuses more than this, and a page that only shows an error helps nobody.
  const long = read(`/?query=${"a".repeat(1000)}&tag=${"b".repeat(1000)}&kind=ui&kind=ui`);
  assert.deepEqual(long.filter, { query: "a".repeat(300), kind: ["ui"] });
  const many = Array.from({ length: 30 }, (_, n) => `tag=t${n}`).join("&");
  assert.equal(read(`/?${many}`).filter.tag?.length, 20);
});

test("AC-U192 a policy narrows nothing and is kept, and its result is cleared", () => {
  assert.equal(isNarrowed({}), false);
  assert.equal(isNarrowed({ policy: ID }), false);
  for (const filter of [
    { policyResult: "blocked" },
    { query: "wall" },
    { tag: ["old"] },
  ] as const) {
    assert.equal(isNarrowed({ policy: ID, ...filter }), true, JSON.stringify(filter));
    assert.deepEqual(clearFilter({ policy: ID, ...filter }), { policy: ID });
  }
  assert.deepEqual(clearFilter({ query: "wall", kind: ["icon"] }), {});
});
