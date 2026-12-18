import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { assignCollection } from "../../src/query/collections.ts";
import { InvalidCursorError, type Page } from "../../src/query/cursors.ts";
import { acceptFields, writeFields } from "../../src/query/fields.ts";
import {
  ensureLicense,
  type LicenseState,
  setAssetLicense,
  setPackLicense,
} from "../../src/query/licenses.ts";
import { createStagedPack, type PackStatus } from "../../src/query/packs.ts";
import {
  type AssetFilter,
  countFacets,
  listPackAssets,
  searchShelves,
} from "../../src/query/search.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import type { AssetKind } from "../../src/rules/kinds.ts";
import { pick, seededRandom } from "../support/generated-packs.ts";
import { openTestLibrary } from "../support/library.ts";

interface AssetSpec {
  readonly name: string;
  /** The first one is the primary file. */
  readonly paths?: readonly string[];
  readonly kind?: AssetKind;
  readonly status?: PackStatus;
  readonly tags?: readonly string[];
  readonly side?: number | null;
  readonly license?: LicenseState;
}

interface PackSpec {
  readonly collection?: string;
  readonly tags?: readonly string[];
  readonly license?: LicenseState;
}

/** Adds a pack as an import would, so a person has decided about nothing in it yet. */
async function addPack(
  person: Context,
  name: string,
  assets: readonly AssetSpec[],
  { collection, tags, license }: PackSpec = {},
): Promise<string> {
  const ctx = withActor(person, IMPORTER);
  const packId = await createStagedPack(ctx, name, `${name}-${ctx.newId()}`);
  const pathsOf = (asset: AssetSpec, index: number) => asset.paths ?? [`${index}/file.png`];
  await insertPackContents(
    ctx,
    packId,
    assets.map((asset, index) => ({
      name: asset.name,
      kind: asset.kind ?? "sprite",
      status: asset.status ?? "imported",
      primary: pathsOf(asset, index)[0] ?? "",
      members: pathsOf(asset, index).map((path) => ({ path, frameIndex: null, form: null })),
    })),
    assets.flatMap((asset, index) =>
      pathsOf(asset, index).map((path) => ({
        path,
        sha256: `sha of ${name}/${path}`,
        size: 1,
        mime: "application/octet-stream",
        width: asset.side === undefined ? 512 : asset.side,
        height: asset.side === undefined ? 512 : asset.side,
        durationMs: null,
        frameCount: null,
        references: [],
      })),
    ),
  );
  const rows = await ctx.db
    .selectFrom("assets")
    .select(["id", "name"])
    .where("pack_id", "=", packId)
    .orderBy("id")
    .execute();
  const { licenseId } = await ensureLicense(ctx, { name: "MIT License" });
  if (license) await setPackLicense(ctx, packId, licenseId, license);
  if (collection) await assignCollection(ctx, packId, collection);
  const origin = { source: "importer", confidence: null } as const;
  if (tags) await replaceTags(ctx, "pack", [{ id: packId, tags, ...origin }]);
  for (const [index, asset] of assets.entries()) {
    const id = rows[index]?.id ?? "";
    if (asset.tags) await replaceTags(ctx, "asset", [{ id, tags: asset.tags, ...origin }]);
    if (asset.license) await setAssetLicense(ctx, id, licenseId, asset.license);
  }
  await refreshPackSearch(ctx, packId);
  return packId;
}

async function withLibrary(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

const FIRST_PAGE = { limit: 50, perShelf: 50 };

/** The names that a search finds, by pack in the order of the shelves. */
async function find(ctx: Context, filter: AssetFilter): Promise<Record<string, string[]>> {
  const { items } = await searchShelves(ctx, filter, FIRST_PAGE);
  return Object.fromEntries(items.map((s) => [s.name, s.assets.map((asset) => asset.name)]));
}

async function readAll<T>(load: (cursor?: string) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await load(cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return items;
}

test('AC-Q1 stone_wall_02.png matches "stone wall"', () =>
  withLibrary(async (ctx) => {
    await addPack(ctx, "Tiles", [
      { name: "One", paths: ["stone_wall_02.png"] },
      { name: "Two", paths: ["StoneWall03.png"] },
      { name: "Three", paths: ["stone.png"] },
    ]);
    for (const query of ["stone wall", "wall STONE", "stonewall", "stone_wall", "stone wa"]) {
      assert.deepEqual(await find(ctx, { query }), { Tiles: ["One", "Two"] }, query);
    }
    for (const query of ["stone_wall_02.png", "stonewall02", "stone 02"]) {
      assert.deepEqual(await find(ctx, { query }), { Tiles: ["One"] }, query);
    }
    // Only the last word may be unfinished.
    assert.deepEqual(await find(ctx, { query: "sto wall" }), {});
  }));

test("a search covers names, tags, descriptions, packs, collections and paths", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(
      ctx,
      "Castle",
      [{ name: "Gate", paths: ["parts/iron.png"], tags: ["medieval"] }, { name: "Tower" }],
      { collection: "Kingdoms", tags: ["stylized"] },
    );
    const { items } = await listPackAssets(ctx, { packId }, { limit: 5 });
    const gate = items.find((asset) => asset.name === "Gate");
    await writeFields(ctx, "asset", gate?.id ?? "", { description: "Opens slowly." });
    await refreshPackSearch(ctx, packId);
    for (const query of ["gate", "medieval", "slowly", "iron", "parts"]) {
      assert.deepEqual(await find(ctx, { query }), { Castle: ["Gate"] }, query);
    }
    for (const query of ["castle", "kingdoms", "stylized"]) {
      assert.equal((await find(ctx, { query })).Castle?.length, 2, query);
    }
  }));

test("AC-Q2 filters combine with AND, and tags with any", () =>
  withLibrary(async (ctx) => {
    const forest = await addPack(
      ctx,
      "Forest",
      [
        { name: "Oak", kind: "sprite", tags: ["tree", "Green"] },
        { name: "Moss", kind: "texture", tags: ["green"] },
        { name: "Rock", kind: "sprite", license: "confirmed" },
      ],
      { collection: "Nature", license: "proposed" },
    );
    await addPack(ctx, "Cave", [{ name: "Bat", kind: "sprite", tags: ["tree"] }], {
      tags: ["dark"],
    });
    const cases: readonly (readonly [AssetFilter, Record<string, string[]>])[] = [
      [{ kinds: ["sprite"] }, { Cave: ["Bat"], Forest: ["Oak", "Rock"] }],
      [{ kinds: ["sprite", "texture"], packId: forest }, { Forest: ["Moss", "Oak", "Rock"] }],
      [{ tags: ["tree", "green"] }, { Forest: ["Oak"] }],
      [
        { tags: ["tree", "GREEN"], tagMode: "any" },
        { Cave: ["Bat"], Forest: ["Moss", "Oak"] },
      ],
      [{ tags: ["tree", "green"], tagMode: "any", kinds: ["texture"] }, { Forest: ["Moss"] }],
      // A tag of the pack is one of each of its assets.
      [{ tags: ["dark", "tree"] }, { Cave: ["Bat"] }],
      [{ tags: ["tree", "no such tag"] }, {}],
      [
        { tags: ["tree", "no such tag"], tagMode: "any" },
        { Cave: ["Bat"], Forest: ["Oak"] },
      ],
      [{ tags: ["no such tag"], tagMode: "any" }, {}],
      // An asset's own license counts instead of its pack's.
      [{ licenseStates: ["confirmed"] }, { Forest: ["Rock"] }],
      [{ licenseStates: ["proposed"] }, { Forest: ["Moss", "Oak"] }],
      [{ licenseStates: ["unknown", "confirmed"] }, { Cave: ["Bat"], Forest: ["Rock"] }],
      [{ licenseStates: ["proposed"], kinds: ["sprite"], query: "oak" }, { Forest: ["Oak"] }],
      [{ query: "oak", kinds: ["texture"] }, {}],
      // An empty list is no filter.
      [{ kinds: [], tags: [], licenseStates: [], statuses: [], query: "bat" }, { Cave: ["Bat"] }],
    ];
    for (const [filter, expected] of cases) {
      assert.deepEqual(await find(ctx, filter), expected, JSON.stringify(filter));
    }
    const { id } = await ctx.db.selectFrom("collections").select("id").executeTakeFirstOrThrow();
    assert.deepEqual(Object.keys(await find(ctx, { collectionId: id })), ["Forest"]);
  }));

test("facets count what each other choice would give", () =>
  withLibrary(async (ctx) => {
    await addPack(
      ctx,
      "Forest",
      [
        { name: "Oak", kind: "sprite" },
        { name: "Moss", kind: "texture" },
        { name: "Old readme", kind: "other", status: "ignored" },
      ],
      { collection: "Nature", license: "proposed" },
    );
    await addPack(ctx, "Cave", [{ name: "Bat", kind: "sprite" }], { collection: "Under" });
    await addPack(ctx, "Loose", [{ name: "Cog", kind: "icon" }]);
    const all = await countFacets(ctx, {});
    assert.deepEqual([all.total, all.packs], [4, 3]);

    const { id } = await ctx.db
      .selectFrom("collections")
      .select("id")
      .where("name", "=", "Nature")
      .executeTakeFirstOrThrow();
    const facets = await countFacets(ctx, {
      kinds: ["sprite"],
      licenseStates: ["proposed"],
      collectionId: id,
    });
    assert.deepEqual([facets.total, facets.packs], [1, 1]);
    assert.deepEqual(facets.kinds, [
      { value: "sprite", count: 1 },
      { value: "texture", count: 1 },
    ]);
    assert.deepEqual(facets.licenseStates, [{ value: "proposed", count: 1 }]);
    assert.deepEqual(facets.collections, [{ value: id, name: "Nature", count: 1 }]);

    const bat = await countFacets(ctx, { query: "bat", kinds: ["texture"] });
    assert.deepEqual([bat.total, bat.packs], [0, 0]);
    assert.deepEqual(bat.kinds, [{ value: "sprite", count: 1 }]);
  }));

/** Packs and assets with many equal names, so that only their ids tell some apart. */
async function addRandomPacks(ctx: Context): Promise<string[]> {
  const random = seededRandom(7);
  const words = ["stone", "wall", "Gate", "tower"];
  const packs: string[] = [];
  for (let n = 0; n < 23; n += 1) {
    const assets = Array.from({ length: 1 + Math.floor(random() * 30) }, (_, index) => ({
      name: `${pick(random, words)} ${Math.floor(random() * 12)}`,
      paths: [`${pick(random, words)}/${index}.png`],
      kind: pick(random, ["icon", "sprite"] as const),
    }));
    packs.push(await addPack(ctx, `${pick(random, words)} ${n % 5}`, assets));
  }
  return packs;
}

test("AC-Q3 AC-Q10 paging over shelves and pack assets neither repeats nor skips", () =>
  withLibrary(async (ctx) => {
    const packs = await addRandomPacks(ctx);
    const filters: readonly AssetFilter[] = [
      {},
      { query: "stone" },
      { query: "sto" },
      { query: "gate 1", kinds: ["icon"] },
      { kinds: ["sprite"] },
    ];
    // With the limit of 1, every query here has too many matches to be ranked.
    const runs = filters.flatMap((filter) => [{ filter }, { filter, maxRanked: 1 }]);
    for (const { filter, ...options } of runs) {
      const label = JSON.stringify({ filter, ...options });
      const whole = await searchShelves(ctx, filter, { limit: 100, perShelf: 100 }, options);
      assert.equal(whole.nextCursor, null, label);
      assert.ok(whole.items.length > 3, label);
      const paged = await readAll((cursor) =>
        searchShelves(ctx, filter, { limit: 3, perShelf: 100, ...(cursor && { cursor }) }, options),
      );
      assert.deepEqual(paged, whole.items, label);

      let found = 0;
      for (const packId of packs) {
        const listed = await readAll((cursor) =>
          listPackAssets(
            ctx,
            { ...filter, packId },
            { limit: 4, ...(cursor && { cursor }) },
            options,
          ),
        );
        const shelf = whole.items.find((item) => item.packId === packId);
        assert.deepEqual(listed, shelf?.assets ?? [], label);
        assert.equal(new Set(listed.map((asset) => asset.id)).size, listed.length, label);
        assert.equal(listed.length, shelf?.total ?? 0, label);
        found += listed.length;
      }
      const facets = await countFacets(ctx, filter);
      assert.deepEqual([facets.total, facets.packs], [found, whole.items.length], label);
      const short = await searchShelves(ctx, filter, { limit: 100, perShelf: 2 }, options);
      assert.deepEqual(
        short.items,
        whole.items.map((shelf) => ({ ...shelf, assets: shelf.assets.slice(0, 2) })),
        label,
      );
    }
  }));

/** Ten matches in one pack and in ten packs, some better than others. */
async function addTenMatches(ctx: Context): Promise<string> {
  const assets = Array.from({ length: 10 }, (_, n) => ({
    name: n % 3 === 0 ? `Wall ${n}` : `Part ${n}`,
    paths: [`wall/${n}.png`],
  }));
  for (const [n, asset] of assets.slice(1).entries()) await addPack(ctx, `Pack ${n}`, [asset]);
  return addPack(ctx, "Pack 9", assets);
}

test("AC-Q3 a list keeps the order it began with when the number of matches changes", () =>
  withLibrary(async (ctx) => {
    const packId = await addTenMatches(ctx);
    const query = "wall";
    const [many, few] = [{ maxRanked: 100 }, { maxRanked: 1 }];
    const shelves = { limit: 100, perShelf: 1 };
    const filter = { query, packId };
    const runs = [
      { before: many, after: few },
      { before: few, after: many },
    ];
    for (const { before, after } of runs) {
      const whole = await searchShelves(ctx, { query }, shelves, before);
      const first = await searchShelves(ctx, { query }, { ...shelves, limit: 4 }, before);
      const cursor = first.nextCursor ?? "";
      const rest = await searchShelves(ctx, { query }, { ...shelves, cursor }, after);
      const idsOf = (items: typeof whole.items) => items.map((shelf) => shelf.packId);
      assert.deepEqual(idsOf([...first.items, ...rest.items]), idsOf(whole.items));

      const all = await listPackAssets(ctx, filter, { limit: 100 }, before);
      assert.equal(all.items.length, 10);
      const start = await listPackAssets(ctx, filter, { limit: 4 }, before);
      const next = start.nextCursor ?? "";
      const end = await listPackAssets(ctx, filter, { limit: 100, cursor: next }, after);
      assert.deepEqual([...start.items, ...end.items], all.items);
    }
  }));

test("AC-Q3 a cursor of another search or of another list is refused", () =>
  withLibrary(async (ctx) => {
    const packId = await addTenMatches(ctx);
    const filter = { query: "Wall_", kinds: ["sprite", "icon"], tags: [] } as const;
    const shelves = { limit: 4, perShelf: 1 };
    const cursor = (await searchShelves(ctx, filter, shelves)).nextCursor ?? "";
    const next = (await listPackAssets(ctx, { ...filter, packId }, { limit: 4 })).nextCursor ?? "";
    const others: readonly AssetFilter[] = [
      {},
      { query: "wall" },
      { ...filter, query: "wall part" },
      { ...filter, kinds: ["sprite"] },
      { ...filter, licenseStates: ["unknown"] },
      { ...filter, statuses: ["imported"] },
      { ...filter, collectionId: "another" },
      { ...filter, tags: ["tree"] },
    ];
    for (const other of others) {
      const label = JSON.stringify(other);
      await assert.rejects(
        searchShelves(ctx, other, { ...shelves, cursor }),
        InvalidCursorError,
        label,
      );
      await assert.rejects(
        listPackAssets(ctx, { ...other, packId }, { limit: 4, cursor: next }),
        InvalidCursorError,
        label,
      );
    }
    const inPack = { ...filter, packId };
    await assert.rejects(listPackAssets(ctx, inPack, { limit: 4, cursor }), InvalidCursorError);
    await assert.rejects(
      searchShelves(ctx, inPack, { ...shelves, cursor: next }),
      InvalidCursorError,
    );
    // The same search in other words.
    const same = { query: " wall", kinds: ["icon", "sprite", "icon"], statuses: [] } as const;
    assert.equal((await searchShelves(ctx, same, { ...shelves, cursor })).items.length, 4);
  }));

test("a cursor that no list made is refused", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Tiles", [{ name: "One" }]);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const cursor of [
      "",
      "nonsense",
      encode(null),
      encode([1, "a"]),
      encode(["1", "a", "b"]),
      encode([1, "a", "b"]),
    ]) {
      await assert.rejects(searchShelves(ctx, {}, { ...FIRST_PAGE, cursor }), InvalidCursorError);
      await assert.rejects(
        listPackAssets(ctx, { packId }, { limit: 1, cursor }),
        InvalidCursorError,
      );
    }
  }));

test("AC-Q5 ignored assets are absent unless asked for", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Tiles", [
      { name: "Wall" },
      { name: "Wall notes", status: "ignored" },
      { name: "Wall checked", status: "reviewed" },
    ]);
    await addPack(ctx, "Notes", [{ name: "Wall readme", status: "ignored" }]);
    for (const filter of [{}, { query: "wall" }]) {
      assert.deepEqual(await find(ctx, filter), { Tiles: ["Wall", "Wall checked"] });
      const { items } = await listPackAssets(ctx, { ...filter, packId }, { limit: 9 });
      assert.equal(items.length, 2);
      assert.equal((await countFacets(ctx, filter)).total, 2);
      assert.deepEqual(await find(ctx, { ...filter, statuses: ["ignored"] }), {
        Notes: ["Wall readme"],
        Tiles: ["Wall notes"],
      });
    }
    assert.deepEqual(await find(ctx, { statuses: ["ignored", "reviewed"], packId }), {
      Tiles: ["Wall checked", "Wall notes"],
    });
  }));

test("AC-U5 a search shows only packs with a match, with their true number, the best first", () =>
  withLibrary(async (ctx) => {
    const others = Array.from({ length: 40 }, (_, n) => ({ name: `Other ${n}` }));
    await addPack(ctx, "Alpha", [
      ...Array.from({ length: 30 }, (_, n) => ({
        name: `Part ${n}`,
        paths: [`knight/${n}.png`],
      })),
      ...others,
    ]);
    await addPack(ctx, "Beta", others);
    await addPack(ctx, "Gamma", [
      { name: "Aardvark", paths: ["knight/a.png"] },
      { name: "Knight" },
      ...others,
    ]);
    const { items } = await searchShelves(ctx, { query: "knight" }, { limit: 10, perShelf: 5 });
    assert.deepEqual(
      items.map((shelf) => [shelf.name, shelf.total, shelf.assets.length]),
      [
        ["Gamma", 2, 2],
        ["Alpha", 30, 5],
      ],
    );
    // A match in the name comes before one in a path, also inside a shelf.
    assert.deepEqual(
      items[0]?.assets.map((asset) => asset.name),
      ["Knight", "Aardvark"],
    );
  }));

test("a query with too many matches to rank keeps the order of names", () =>
  withLibrary(async (ctx) => {
    await addPack(ctx, "Beta", [{ name: "Wall" }]);
    await addPack(ctx, "Alpha", [{ name: "Brick", paths: ["wall/1.png"] }, { name: "Wall" }]);
    const namesOf = async (maxRanked: number) => {
      const { items } = await searchShelves(ctx, { query: "wall" }, FIRST_PAGE, { maxRanked });
      return items.map((shelf) => [shelf.name, ...shelf.assets.map((asset) => asset.name)]);
    };
    assert.deepEqual(await namesOf(2), [
      ["Alpha", "Brick", "Wall"],
      ["Beta", "Wall"],
    ]);
    assert.deepEqual(
      (await namesOf(3)).find(([name]) => name === "Alpha"),
      ["Alpha", "Wall", "Brick"],
    );
  }));

test("shelves and their assets are sorted by name with numbers in natural order", () =>
  withLibrary(async (ctx) => {
    for (const name of ["Pack 12", "pack 2", "Pack 1"]) {
      await addPack(ctx, name, [{ name: "Icon 10" }, { name: "icon 9" }, { name: "Icon 100" }]);
    }
    const { items } = await searchShelves(ctx, {}, FIRST_PAGE);
    assert.deepEqual(
      items.map((shelf) => shelf.name),
      ["Pack 1", "pack 2", "Pack 12"],
    );
    assert.deepEqual(
      items[0]?.assets.map((asset) => asset.name),
      ["icon 9", "Icon 10", "Icon 100"],
    );
  }));

test("AC-Q9 a query of quotes, stars and operators is plain text", () =>
  withLibrary(async (ctx) => {
    await addPack(ctx, "Tiles", [{ name: "Rock or near" }, { name: "Wall" }]);
    const everything = { Tiles: ["Rock or near", "Wall"] };
    // Without a letter or a digit it is no query.
    for (const query of ["", "  ", '"', '"*"', "*", "()", "^-+:{}", "''; --", "\0"]) {
      assert.deepEqual(await find(ctx, { query }), everything, JSON.stringify(query));
    }
    const rock = { Tiles: ["Rock or near"] };
    for (const query of [
      '"rock"',
      "rock*",
      "(rock",
      "^rock",
      "OR",
      "rock OR",
      "NEAR(rock",
      "-rock",
    ]) {
      assert.deepEqual(await find(ctx, { query }), rock, query);
    }
    for (const query of ["rock OR wall", "NOT rock", "name:rock", "rock AND wall", '" OR "wall']) {
      assert.deepEqual(await find(ctx, { query }), {}, query);
    }
    assert.deepEqual(await find(ctx, { query: "wall ".repeat(3000) }), { Tiles: ["Wall"] });

    // Many emoji end in an invisible mark, which is neither a letter nor a digit.
    const emoji = "\u2764\ufe0f";
    await addPack(ctx, "Cards", [{ name: `Heart ${emoji}` }]);
    for (const query of [`Heart ${emoji}`, `${emoji} heart`, `heart${emoji}`]) {
      assert.deepEqual(await find(ctx, { query }), { Cards: [`Heart ${emoji}`] }, query);
    }
    assert.equal(Object.keys(await find(ctx, { query: emoji })).length, 2);
  }));

test("a card says what its asset is shown with", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(
      ctx,
      "Mixed",
      [
        { name: "Coin", paths: ["coin.png"], side: 32 },
        { name: "Hero", paths: ["hero.psd", "hero.png"], license: "confirmed" },
        { name: "Hit", paths: ["hit.wav"], side: null, kind: "audio_sfx" },
      ],
      { license: "proposed" },
    );
    const load = async () => (await listPackAssets(ctx, { packId }, { limit: 9 })).items;
    const [coin, hero, hit] = await load();
    const { id, ...shown } = coin ?? assert.fail("The first asset is missing.");
    assert.deepEqual(shown, {
      packId,
      name: "Coin",
      kind: "sprite",
      path: "coin.png",
      width: 32,
      height: 32,
      isPixelArt: true,
      previewKey: "sha of Mixed/coin.png",
      licenseState: "proposed",
      isAgentNamed: false,
    });
    assert.deepEqual(
      [hero?.path, hero?.previewKey, hero?.licenseState, hero?.isPixelArt],
      ["hero.psd", "sha of Mixed/hero.png", "confirmed", false],
    );
    assert.deepEqual([hit?.previewKey, hit?.width, hit?.isPixelArt], [null, null, false]);

    const agent = withActor(ctx, { source: "agent", name: "helper" });
    await writeFields(agent, "asset", id, { name: "Coin 1" });
    assert.equal((await load())[0]?.isAgentNamed, true);
    await acceptFields(ctx, "asset", id);
    assert.equal((await load())[0]?.isAgentNamed, false);
  }));

test("a shelf carries its pack's vendor and license", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Tiles", [{ name: "One" }], { license: "proposed" });
    await writeFields(ctx, "pack", packId, { vendor: "Some Studio" });
    await addPack(ctx, "Void", [{ name: "Two" }]);
    const { items } = await searchShelves(ctx, {}, FIRST_PAGE);
    assert.deepEqual(
      items.map((shelf) => [shelf.vendor, shelf.licenseName, shelf.licenseState, shelf.total]),
      [
        ["Some Studio", "MIT License", "proposed", 1],
        [null, null, "unknown", 1],
      ],
    );
    assert.ok(items[0]?.licenseId);
    assert.equal(items[1]?.licenseId, null);
  }));
