import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  activitySchema,
  assetDetailsSchema,
  facetsSchema,
  type LicenseDetailsView,
  licenseDetailsSchema,
  licensesSchema,
  mergedSchema,
  packAssetsSchema,
  packDetailsSchema,
  remainingSchema,
  shelvesSchema,
  splitSchema,
  tagsSchema,
} from "../../src/api/contract.ts";
import { inTransaction } from "../../src/db/database.ts";
import { assignPackGroup } from "../../src/query/pack-groups.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { assertRefused, openTestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { deferred } from "../support/deferred.ts";
import { scanAndImport } from "../support/importing.ts";
import {
  addPack as addLicensedPack,
  insertCopy,
  licenseIdOf,
  propose,
} from "../support/licenses.ts";
import { makePng } from "../support/media.ts";
import { addPack } from "../support/searchable-packs.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const UNKNOWN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

test("shelves, facets and the assets of a pack are the same search", async (t) => {
  const api = await openTestApi(t);
  const walls = ["Wall 1", "Wall 2", "Wall 10"].map((name) => ({ name, tags: ["stone", "old"] }));
  const sounds = [{ name: "Wall hit", kind: "audio_sfx", tags: ["old"] }] as const;
  const castle = await addPack(api.ctx, "Castle", walls, {
    ...{ collection: "Buildings", vendor: "Stone Works" },
  });
  const music = await addPack(api.ctx, "Sounds", sounds, { license: "proposed" });

  const first = await api.read("/shelves?limit=1&perShelf=2", shelvesSchema);
  assert.deepEqual(
    first.items.map(({ name, total, assets }) => [name, total, assets.map((a) => a.name)]),
    [["Castle", 3, ["Wall 1", "Wall 2"]]],
  );
  const cursor = encodeURIComponent(first.nextCursor ?? assert.fail("There is another page."));
  const next = await api.read(`/shelves?limit=1&perShelf=2&cursor=${cursor}`, shelvesSchema);
  assert.deepEqual([next.items.map((shelf) => shelf.name), next.nextCursor], [["Sounds"], null]);
  await assertRefused(await api.send(`/shelves?query=door&cursor=${cursor}`), 400, "bad_request");

  const tags = await api.read("/tags?query=o", tagsSchema);
  assert.deepEqual(tags.items, [{ name: "old", count: 4 }]);
  for (const query of ["", "?query=", `?query=${"a".repeat(301)}`]) {
    await assertRefused(await api.send(`/tags${query}`), 400, "bad_request");
  }

  const facets = await api.read("/facets?query=wall", facetsSchema);
  assert.deepEqual([facets.total, facets.packs], [4, 2]);
  assert.deepEqual(
    [...facets.kinds].sort((a, b) => b.count - a.count),
    [
      { value: "sprite", count: 3 },
      { value: "audio_sfx", count: 1 },
    ],
  );

  const total = async (search: string) => (await api.read(`/facets?${search}`, facetsSchema)).total;
  assert.equal(await total("tag=old&tag=stone"), 3);
  assert.equal(await total("tag=old&tag=stone&tagMode=any"), 4);
  assert.equal(await total("kind=audio_sfx&kind=sprite"), 4);
  assert.equal(await total("licenseState=proposed"), 1);
  assert.equal(await total("status=ignored"), 0);
  assert.equal(await total(`packId=${castle}`), 3);
  assert.equal(await total(`collectionId=${facets.collections[0]?.value}`), 3);
  assert.deepEqual(
    first.items.map((shelf) => [shelf.vendor, shelf.collection]),
    [
      [facets.vendors[0], facets.collections[0]].map((row) => ({
        id: row?.value,
        name: row?.name,
      })),
    ],
  );
  assert.equal(await total(`vendorId=${facets.vendors[0]?.value}`), 3);
  assert.equal(await total(`licenseId=${facets.licenses[0]?.value}`), 1);
  assert.equal(await total(`packId=${castle}&packId=${music}`), 4);
  assert.equal(await total(`packId=${castle}&packId=${music}&kind=sprite`), 3);
  for (const name of ["packId", "collectionId", "vendorId", "licenseId"]) {
    const ids = (count: number) => Array(count).fill(`${name}=${UNKNOWN_ID}`).join("&");
    assert.equal(await total(ids(20)), 0, name);
    for (const path of ["/facets", "/shelves", `/packs/${castle}/assets`]) {
      const found = await api.send(`${path}?${ids(1)}`);
      assert.equal(found.status, 200, `${path} with ${name}`);
      for (const bad of [ids(21), `${name}=x`]) {
        await assertRefused(await api.send(`${path}?${bad}`), 400, "bad_request");
      }
    }
  }

  const page = await api.read(`/packs/${castle}/assets?limit=2`, packAssetsSchema);
  assert.deepEqual(
    page.items.map((asset) => asset.name),
    ["Wall 1", "Wall 2"],
  );
  const rest = await api.read(
    `/packs/${castle}/assets?limit=2&cursor=${encodeURIComponent(page.nextCursor ?? "")}`,
    packAssetsSchema,
  );
  assert.deepEqual(
    rest.items.map((asset) => asset.name),
    ["Wall 10"],
  );
});

test("an unknown id is 404 and a malformed one is 400", async (t) => {
  const api = await openTestApi(t);
  const routes = api.app.routes.filter(({ method, path }) => method !== "ALL" && /:id/.test(path));
  assert.ok(routes.length >= 12, `${routes.length} routes`);
  const body = (path: string): unknown => {
    if (/\/(tags|collections|vendors)\/:id$/.test(path)) return { revision: "x", name: "Other" };
    if (path.endsWith("/licenses/:id")) return { revision: "x" };
    if (/\/(assets|packs)\/:id$/.test(path)) return { revision: "x", fields: {} };
    if (path.endsWith("/copies")) return { text: "Terms." };
    if (path.endsWith("/split")) return { revision: "x", fileIds: [UNKNOWN_ID], name: "Part" };
    if (path.endsWith("/foretold")) return { revision: "x", fileIds: [UNKNOWN_ID] };
    if (path.endsWith("/merge")) {
      return { revision: "x", others: [{ assetId: OTHER_ID, revision: "x" }] };
    }
    if (path.endsWith("/entitlement")) return { revision: null, entitlement: null };
    if (path.endsWith("/policies/:id")) {
      return { revision: "x", name: "Mine", rules: {}, allowUnconfirmed: false };
    }
    if (!path.endsWith("/confirmations")) return {};
    return { revision: "x", packs: [{ packId: UNKNOWN_ID, revision: "x" }] };
  };
  for (const { method, path } of routes) {
    const ask = (id: string) => {
      const isUpload = path.includes("/uploads/");
      const isJson = /\/(entitlement|policies\/:id)$/.test(path);
      const full = path
        .replace("/api/v1", "")
        .replace(":id", id)
        .replace(/:path.*/, "a.png");
      const asked = isUpload && path.endsWith("/files") ? `${full}?path=a.zip` : full;
      if (method === "GET") return api.send(asked);
      if (method === "DELETE" && !isUpload) {
        const count = path.endsWith("/tags/:id") ? "&count=1" : "";
        return api.post(`${full}?revision=x${count}`, {}, method);
      }
      if (method !== "PUT" || isJson) return api.post(full, body(path), method);
      const headers = { "content-type": isUpload ? "application/octet-stream" : "image/png" };
      const sent = path.endsWith("/preview") ? `${full}?revision=x` : asked;
      return api.send(sent, { method, headers, body: "png" });
    };
    await assertRefused(await ask(UNKNOWN_ID), 404, "not_found");
    await assertRefused(await ask("nonsense"), 400, "bad_request", /id/);
    await assertRefused(await ask("%2e%2e%2f"), 400, "bad_request", /id/);
  }
  await assertRefused(await api.send("/nothing"), 404, "not_found");
});

test("a pack and an asset tell everything about them", async (t) => {
  const api = await openTestApi(t);
  await writeZip(join(api.config.downloadsDir, "forest.zip"), {
    "trees/oak.png": await makePng(32, 48),
    "trees/fir.png": await makePng(32, 32),
    "LICENSE.txt": "MIT License",
    "docs/Read Me.txt": "Hello",
    "docs/thread message.txt": "no readme",
  });
  await writeSidecar(
    { inDownloads: async (path) => join(api.config.downloadsDir, path) },
    "forest.zip",
    sidecarJson(
      {
        name: "Forest Tiles",
        vendor: "Vendor",
        description: "Trees.",
        tags: ["green"],
        collection: "Nature",
        license: { name: "MIT License" },
      },
      [{ files: ["trees/oak.png"], name: "Old Oak", tags: ["oak"], description: "A tree." }],
    ),
  );
  await scanAndImport(api);

  const shelf = (await api.read("/shelves", shelvesSchema)).items[0];
  const pack = await api.read(`/packs/${shelf?.packId}`, packDetailsSchema);
  assert.deepEqual(
    [pack.name, pack.vendor?.name, pack.description, pack.collection?.name],
    ["Forest Tiles", "Vendor", "Trees.", "Nature"],
  );
  assert.deepEqual([pack.assets, pack.files], [2, 5]);
  assert.deepEqual(
    pack.documents.map(({ path, kind }) => [path, kind]),
    [
      ["LICENSE.txt", "license"],
      ["docs/Read Me.txt", "readme"],
    ],
  );
  assert.equal(pack.moreDocuments, 0);
  const text = await api.send(`/files/${pack.documents[0]?.fileId}/content`);
  assert.equal(await text.text(), "MIT License");
  assert.deepEqual(
    pack.archives.map(({ path, state }) => [path, state]),
    [["forest.zip", "imported"]],
  );
  assert.deepEqual(
    pack.tags.map(({ name, isFromPack }) => [name, isFromPack]),
    [["green", false]],
  );
  assert.deepEqual([pack.license?.name, pack.license?.state], ["MIT License", "proposed"]);
  assert.equal(pack.license?.terms.length, 10);
  assert.ok(pack.provenance.some(({ field }) => field === "name"));

  const card = shelf?.assets.find(({ name }) => name === "Old Oak");
  const asset = await api.read(`/assets/${card?.id}`, assetDetailsSchema);
  const { packName, description, hasOwnLicense, wantsCapture, files, ...rest } = asset;
  assert.deepEqual([asset.vendor, asset.collection], [pack.vendor, pack.collection]);
  assert.deepEqual(
    { packName, description, hasOwnLicense, wantsCapture },
    { packName: "Forest Tiles", description: "A tree.", hasOwnLicense: false, wantsCapture: false },
  );
  assert.deepEqual(
    files.map(({ path, width, height, isPrimary, isMissing }) => [
      path,
      width,
      height,
      isPrimary,
      isMissing,
    ]),
    [["trees/oak.png", 32, 48, true, false]],
  );
  assert.deepEqual(
    rest.tags.map(({ name, isFromPack }) => [name, isFromPack]),
    [
      ["oak", false],
      ["green", true],
    ],
  );
  assert.equal(rest.license?.id, pack.license?.id);
  for (const [key, value] of Object.entries(card ?? {})) {
    assert.deepEqual((rest as Record<string, unknown>)[key], value, key);
  }
});

test("a pack with many documents tells how many more there are, licenses first", async (t) => {
  const api = await openTestApi(t);
  const entries = Object.fromEntries(
    Array.from({ length: 60 }, (_, n) => [`${n}/readme.txt`, `readme ${n}`]),
  );
  const archive = join(api.config.downloadsDir, "many.zip");
  await writeZip(archive, { ...entries, "z/LICENSE.txt": "MIT License", "a.dat": "a" });
  await scanAndImport(api);
  const id = (await api.read("/shelves", shelvesSchema)).items[0]?.packId ?? "";
  const pack = await api.read(`/packs/${id}`, packDetailsSchema);
  assert.deepEqual([pack.documents.length, pack.moreDocuments], [50, 11]);
  assert.equal(pack.documents[0]?.path, "z/LICENSE.txt");
});

test("packs and assets say whether their license has a saved copy", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  const [mit, own] = [await licenseIdOf(ctx, "mit"), await licenseIdOf(ctx, "cc0-1.0")];
  const packId = await addLicensedPack(ctx, "Licensed", ["Oak", "Fir"]);
  await addLicensedPack(ctx, "Without");
  await propose(ctx, packId, mit);
  await propose(ctx, packId, own, ["Fir"]);
  const marks = async () => {
    const { items } = await api.read("/shelves", shelvesSchema);
    return items.map((shelf) => shelf.assets.map((asset) => asset.hasLicenseCopy));
  };
  assert.deepEqual(await marks(), [[false, false], [null]]);
  await insertCopy(ctx, own, { text: "CC0", takenAt: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual((await marks())[0], [true, false]);
  await insertCopy(ctx, mit, { text: "MIT", takenAt: "2026-01-01T00:00:00.000Z" });
  assert.deepEqual((await marks())[0], [true, true]);
  const pack = await api.read(`/packs/${packId}`, packDetailsSchema);
  assert.equal(pack.hasLicenseCopy, true);
});

test("AC-U188 shelves and licenses have the number of notices that their pages show", async (t) => {
  const api = await openTestApi(t);
  const { ctx } = api;
  const mit = await licenseIdOf(ctx, "mit");
  const packId = await addLicensedPack(ctx, "Licensed", ["Oak", "Fir"]);
  await propose(ctx, packId, mit);
  await assignPackGroup(ctx, "collection", packId, "Plants");
  await setPackStatus(ctx, await addLicensedPack(ctx, "Without"), "analyzed");
  const { items: shelves } = await api.read("/shelves", shelvesSchema);
  assert.deepEqual(
    shelves.map((shelf) => [shelf.name, shelf.collection?.name ?? null, shelf.notices]),
    [
      ["Licensed", "Plants", 2],
      ["Without", null, 2],
    ],
  );
  for (const shelf of shelves) {
    const { notices, collection } = await api.read(`/packs/${shelf.packId}`, packDetailsSchema);
    assert.equal(notices.length, shelf.notices);
    assert.deepEqual(collection, shelf.collection);
    const [card] = shelf.assets;
    const asset = await api.read(`/assets/${card?.id}`, assetDetailsSchema);
    assert.deepEqual(asset.notices, notices, "The asset has none of its own.");
  }
  const { items: licenses } = await api.read("/licenses", licensesSchema);
  for (const { id, notices } of licenses) {
    const page = await api.read(`/licenses/${id}`, licenseDetailsSchema);
    assert.equal(page.notices.length, notices);
    assert.equal(notices, id === mit ? 2 : 0);
  }
});

test("AC-L18 AC-L21 a license is edited, given and confirmed only as it was shown", async (t) => {
  const api = await openTestApi(t);
  const packId = await addLicensedPack(api.ctx, "Forest");
  const get = (id: string): Promise<LicenseDetailsView> =>
    api.read(`/licenses/${id}`, licenseDetailsSchema);

  const created = await api.post("/licenses", {
    name: "  House License ",
    url: "https://license.example.test/terms",
    terms: { commercial_use: { value: "yes", note: "Also in games." } },
  });
  assert.equal(created.status, 201);
  const { id } = (await created.json()) as { id: string };
  await assertRefused(await api.post("/licenses", { name: "House License" }), 409, "conflict");
  const { items } = await api.read("/licenses", licensesSchema);
  assert.ok(items.some((license) => license.id === id && license.name === "House License"));

  const given = await api.post("/packs/license", {
    licenseId: id,
    packIds: [packId],
    seenLicenseId: null,
  });
  assert.equal(given.status, 204);
  const shown = await get(id);
  const [use] = shown.uses;
  assert.deepEqual([use?.packId, use?.state, use?.documents], [packId, "proposed", []]);

  const terms = { modification: { value: "no" } };
  const edit = { revision: shown.editRevision, terms };
  const edited = await api.post(`/licenses/${id}`, edit, "PATCH");
  assert.deepEqual([edited.status, await edited.json()], [200, { id }]);
  await assertRefused(await api.post(`/licenses/${id}`, edit, "PATCH"), 409, "conflict");

  const packs = [{ packId, revision: use?.revision }];
  const path = `/licenses/${id}/confirmations`;
  await assertRefused(
    await api.post(path, { revision: shown.revision, packs }),
    409,
    "conflict",
    /changed/,
  );
  const now = await get(id);
  const confirmed = await api.post(path, {
    revision: now.revision,
    packs: now.uses.map((row) => ({ packId: row.packId, revision: row.revision })),
  });
  assert.deepEqual([confirmed.status, await confirmed.json()], [200, { confirmed: 1 }]);
  assert.equal((await get(id)).uses[0]?.state, "confirmed");
});

test("a request that reads does not wait for a transaction", { timeout: 10_000 }, async (t) => {
  const api = await openTestApi(t);
  await addPack(api.ctx, "Castle", [{ name: "Wall" }]);
  const [inside, finish] = [deferred(), deferred()];
  const importing = inTransaction(api.ctx, async (tx) => {
    await tx.db.updateTable("packs").set({ name: "Half done" }).execute();
    inside.resolve();
    await finish.promise;
  });
  await inside.promise;
  const during = await api.read("/shelves", shelvesSchema);
  assert.equal(during.items[0]?.name, "Castle", "Only what is committed is shown.");
  finish.resolve();
  await importing;
  assert.equal((await api.read("/shelves", shelvesSchema)).items[0]?.name, "Half done");
});

test("AC-A18 requests are answered while a transaction is busy", { timeout: 10_000 }, async (t) => {
  const api = await openTestApi(t);
  await addPack(api.ctx, "Castle", [{ name: "Wall" }]);
  let [isBusy, answered] = [true, 0];
  const order: string[] = [];
  const importing = inTransaction(api.ctx, async (tx) => {
    // Statement after statement with nothing to wait for, as an import writes its rows.
    const end = performance.now() + 300;
    while (performance.now() < end) {
      await tx.db.updateTable("packs").set({ name: "Half done" }).execute();
    }
    isBusy = false;
    order.push("import");
  });
  const other = inTransaction(api.ctx, async () => void order.push("other"));
  while (isBusy) {
    // A request from the network is only read in a turn of the event loop.
    await setImmediate();
    const { items } = await api.read("/shelves", shelvesSchema);
    if (isBusy) {
      answered += 1;
      assert.equal(items[0]?.name, "Castle");
    }
  }
  await Promise.all([importing, other]);
  assert.ok(answered >= 3, `${answered} requests were answered.`);
  assert.deepEqual(order, ["import", "other"], "Nothing else gets into the transaction.");
});

test("AC-I33 AC-I37 a page splits and merges, and an asset that is gone says so on every route", async (t) => {
  const api = await openTestApi(t);
  const image = await makePng(8, 8);
  const names = ["Walk_0.png", "Walk_1.png", "Walk_2.png", "oak.png"];
  await writeZip(
    join(api.config.downloadsDir, "pack.zip"),
    Object.fromEntries(names.map((name) => [name, image])),
  );
  await scanAndImport(api);
  const { libraryVersion } = await api.read("/activity", activitySchema);
  const get = (id: string) => api.read(`/assets/${id}`, assetDetailsSchema);
  const cards = async () => (await api.read("/shelves", shelvesSchema)).items[0]?.assets ?? [];
  const walk = (await cards()).find((card) => card.kind === "animation");
  const id = walk?.id ?? "";

  const { revision, files } = await get(id);
  const fileIds = files.filter((file) => file.path === "Walk_1.png").map((file) => file.id);
  const split = { revision, fileIds, name: " Middle Step " };
  for (const wrong of [{ name: " " }, { name: "a\nb" }, { fileIds: [] }, { fileIds: ["x"] }]) {
    const answer = await api.post(`/assets/${id}/split`, { ...split, ...wrong });
    await assertRefused(answer, 400, "bad_request");
  }
  const foretold = await api.post(`/assets/${id}/split/foretold`, { revision, fileIds });
  assert.equal(foretold.status, 200);
  const remaining = remainingSchema.parse(await foretold.json());
  assert.deepEqual(remaining, { name: walk?.name, kind: "animation" });
  const created = await api.post(`/assets/${id}/split`, split);
  assert.equal(created.status, 201);
  const { id: part, remaining: stays } = splitSchema.parse(await created.json());
  assert.deepEqual(stays, remaining);
  assert.equal((await get(part)).name, "Middle Step");
  await assertRefused(await api.post(`/assets/${id}/split`, split), 409, "conflict", /changed/);
  const { total, packs } = await api.read("/facets", facetsSchema);
  assert.deepEqual([total, packs, (await cards()).length], [3, 1, 3]);
  // The first frame is the same, so only the key says that the preview is another one.
  const left = (await cards()).find((card) => card.id === id);
  assert.notEqual(left?.previewKey, walk?.previewKey);

  const others = [{ assetId: part, revision: (await get(part)).revision }];
  const merge = { revision: (await get(id)).revision, others };
  const stale = { ...merge, others: [{ assetId: part, revision: "x" }] };
  await assertRefused(
    await api.post(`/assets/${id}/merge`, stale),
    409,
    "conflict",
    /"Middle Step"/,
  );
  await assertRefused(
    await api.post(`/assets/${id}/merge`, { ...merge, others: [] }),
    400,
    "bad_request",
  );
  const merged = await api.post(`/assets/${id}/merge`, merge);
  assert.equal(merged.status, 200);
  const dropped = [{ assetName: "Middle Step", field: "name", value: "Middle Step" }];
  const result = { dropped, moreDropped: 0, needsReview: false, needsConfirmation: false };
  assert.deepEqual(mergedSchema.parse(await merged.json()), result);
  // Its answer can be lost, and then the page asks again (AC-U143).
  const again = await api.post(`/assets/${id}/merge`, merge);
  assert.deepEqual(mergedSchema.parse(await again.json()), result);
  assert.equal((await cards()).length, 2);
  assert.notEqual((await api.read("/activity", activitySchema)).libraryVersion, libraryVersion);

  const gone = [404, "not_found", /part of another asset/] as const;
  await assertRefused(await api.send(`/assets/${part}`), ...gone);
  await assertRefused(await api.send(`/assets/${part}/preview`), ...gone);
  await assertRefused(await api.post(`/assets/${part}/split`, split), ...gone);
  await assertRefused(
    await api.post(`/assets/${part}/merge`, { ...merge, others: [{ assetId: id, revision: "x" }] }),
    ...gone,
  );
  const last = (await cards()).find((card) => card.id !== id)?.id ?? "";
  const late = { revision: (await get(last)).revision, others };
  await assertRefused(await api.post(`/assets/${last}/merge`, late), ...gone);
});
