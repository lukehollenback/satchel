import assert from "node:assert/strict";
import { test } from "node:test";

import { facetsQuerySchema } from "../../src/api/contract.ts";
import { ASSET_KINDS } from "../../src/rules/kinds.ts";
import {
  type Address,
  clearFilter,
  filterParams,
  type Info,
  inPanel,
  isNarrowed,
  keyOfPanel,
  type LibraryFilter,
  narrowTo,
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
    ...(random() < 0.3 ? { collectionId: pick(random, [[OTHER_ID], [ID, OTHER_ID]]) } : {}),
    ...(random() < 0.3 ? { vendorId: [OTHER_ID] } : {}),
    ...(random() < 0.3 ? { licenseId: [ID, OTHER_ID] } : {}),
    ...(tag.length > 0 ? { tag } : {}),
    ...(random() < 0.3 ? { tagMode: "any" } : {}),
    ...(licenseState.length > 0 ? { licenseState } : {}),
    ...(status.length > 0 ? { status } : {}),
    ...(random() < 0.5 ? { policy: ID, ...result } : {}),
  };
}

const INFOS: readonly Info[] = [
  { kind: "pack", value: ID },
  { kind: "collection", value: OTHER_ID },
  { kind: "vendor", value: ID },
  { kind: "license", value: OTHER_ID },
  ...["old", "a:b", "pack:1", ...TEXTS].map((value) => ({ kind: "tag", value }) as const),
];

test("AC-U16 AC-U215 every address is read back as it was written", () => {
  const random = seededRandom(16);
  for (let n = 0; n < 1000; n += 1) {
    const asset = random() < 0.5 ? { asset: OTHER_ID } : {};
    const filter = generatedFilter(random);
    const addresses: readonly Address[] = [
      { page: "library", ...asset, filter },
      { page: "library", filter: { ...filter, packId: [ID, OTHER_ID] } },
      { page: "library", info: pick(random, INFOS), filter },
      { page: "library", info: { kind: "tag", value: "a:b" }, edit: true, filter },
      { page: "pack", id: ID, ...asset, filter },
      { page: "pack", id: ID, info: { kind: "pack", value: ID }, filter },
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
    const { collectionId: _, vendorId: __, licenseId: ___, ...known } = filter;
    const params = filterParams(known);
    const query = Object.fromEntries([...params.keys()].map((name) => [name, params.getAll(name)]));
    assert.deepEqual(facetsQuerySchema.parse(query), known);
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

test("AC-U212 AC-U215 an address has one panel, and an asset comes before an info", () => {
  const asset: Address = { page: "library", asset: OTHER_ID, filter: {} };
  for (const info of INFOS) {
    const { kind, value } = info;
    const path = `/?${new URLSearchParams({ info: `${kind}:${value}` })}`;
    const open = read(path);
    assert.deepEqual(open, { page: "library", info, filter: {} });
    assert.equal(keyOfPanel(open), `${kind}:${value}`);
    assert.deepEqual(withPanel(asset, info), open);
    assert.deepEqual(withPanel(open, { kind: "asset", value: OTHER_ID }), asset);
    assert.deepEqual(withPanel({ ...open, edit: true }, undefined), {
      page: "library",
      filter: {},
    });
    assert.deepEqual(read(`${path}&asset=${OTHER_ID}`), asset);
    assert.equal(writeAddress({ ...asset, info }), `/?asset=${OTHER_ID}`);
    // A license is edited on its own page.
    const form = kind === "license" ? open : { ...open, edit: true };
    assert.deepEqual(read(`${path}&edit=true`), form);
  }
  for (const unknown of ["true", "pack", "pack:", "pack:1", "asset:1", `asset:${ID}`, "tag:"]) {
    const path = `/?${new URLSearchParams({ info: unknown, edit: "true" })}`;
    assert.deepEqual(read(path), { page: "library", filter: {} }, unknown);
  }
  assert.deepEqual(read(`/?info=tag:${"b".repeat(301)}`), { page: "library", filter: {} });
});

test("AC-U212 the address of a pack names its own panel and form", () => {
  const pack: Address = { page: "pack", id: ID, filter: {} };
  const info: Info = { kind: "pack", value: ID };
  assert.deepEqual(read(`/packs/${ID}?info=true`), { ...pack, info });
  assert.deepEqual(read(`/packs/${ID}?info=yes`), pack);
  assert.deepEqual(read(`/packs/${ID}?edit=true`), { ...pack, edit: true });
  assert.deepEqual(read(`/packs/${ID}?info=true&edit=true`), { ...pack, info, edit: true });
  assert.deepEqual(inPanel(read(`/packs/${ID}?edit=true`)), info);
  assert.deepEqual(read(`/packs/${ID}?info=true&edit=true&asset=${OTHER_ID}`), {
    ...pack,
    asset: OTHER_ID,
  });
});

test("AC-U216 narrowing to a value takes the place of its group and keeps all else", () => {
  const filter: LibraryFilter = {
    query: "wall",
    kind: ["icon", "ui"],
    packId: [ID],
    collectionId: [ID, OTHER_ID],
    vendorId: [ID],
    licenseId: [ID],
    tag: ["old", "wood"],
    tagMode: "any",
    licenseState: ["confirmed"],
    policy: ID,
    policyResult: "allowed",
  };
  const address: Address = { page: "library", info: { kind: "vendor", value: ID }, filter };
  const narrowed = (to: Parameters<typeof narrowTo>[1]) => narrowTo(address, to);
  for (const kind of ["pack", "collection", "vendor", "license"] as const) {
    assert.deepEqual(narrowed({ kind, value: OTHER_ID }), {
      ...address,
      filter: { ...filter, [`${kind}Id`]: [OTHER_ID] },
    });
  }
  assert.deepEqual(narrowed({ kind: "kind", value: "sprite" }), {
    ...address,
    filter: { ...filter, kind: ["sprite"] },
  });
  // With one tag, all and any are the same.
  const { tagMode: _, ...others } = filter;
  assert.deepEqual(narrowed({ kind: "tag", value: "wood" }), {
    ...address,
    filter: { ...others, tag: ["wood"] },
  });
  // From any other page it leads to the library.
  assert.deepEqual(
    narrowTo({ page: "license", id: ID, filter: {} }, { kind: "license", value: ID }),
    { page: "library", filter: { licenseId: [ID] } },
  );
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
  const ids = Array.from({ length: 30 }, (_, n) => `vendorId=${ID.slice(0, 24)}${n + 10}`).join(
    "&",
  );
  assert.equal(read(`/?${ids}`).filter.vendorId?.length, 20);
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
