import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assetDetailsSchema,
  createdSchema,
  facetsSchema,
  licenseDetailsSchema,
  namedGroupSchema,
  namedSuggestionsSchema,
  packDetailsSchema,
  packGroupSchema,
  suggestionsSchema,
} from "../../src/api/contract.ts";
import { assertRefused, errorOf, openTestApi } from "../support/api.ts";
import { assetNamed, contentOf, editPackShown } from "../support/edits.ts";
import { addPack as addImportedPack, licenseIdOf } from "../support/licenses.ts";
import { addPack } from "../support/searchable-packs.ts";

test("AC-D6 AC-D7 assets, packs and licenses are edited through the API", async (t) => {
  const api = await openTestApi(t);
  const packId = await addImportedPack(api.ctx, "Forest", ["Oak"]);
  const assetId = await assetNamed(api.ctx, "Oak");
  const asset = await api.read(`/assets/${assetId}`, assetDetailsSchema);
  const edit = {
    revision: asset.editRevision,
    fields: { name: "  Great\nOak ", style: "", description: "Line 1\nLine 2\n", tags: ["a"] },
  };
  const edited = await api.post(`/assets/${assetId}`, edit, "PATCH");
  assert.deepEqual([edited.status, await edited.json()], [200, { id: assetId }]);
  const after = await api.read(`/assets/${assetId}`, assetDetailsSchema);
  assert.deepEqual(
    [after.name, after.style, after.description, after.tags.map((tag) => tag.name)],
    ["Great Oak", null, "Line 1\nLine 2", ["a"]],
  );
  await assertRefused(
    await api.post(`/assets/${assetId}`, edit, "PATCH"),
    409,
    "conflict",
    /"Great Oak" changed since the page was opened, so nothing was saved\. Look at it again\.$/,
  );

  const pack = await api.read(`/packs/${packId}`, packDetailsSchema);
  const licenseId = await licenseIdOf(api.ctx, "mit");
  const wakes = api.wakes();
  const fields = { sourceUrl: " https://example.com/pack ", collection: "Nature", licenseId };
  const saved = await api.post(
    `/packs/${packId}`,
    { revision: pack.editRevision, fields },
    "PATCH",
  );
  assert.deepEqual([saved.status, await saved.json()], [200, { id: packId }]);
  assert.equal(api.wakes(), wakes + 1, "The page of the license may have to be read.");
  const shown = await api.read(`/packs/${packId}`, packDetailsSchema);
  assert.deepEqual(
    [shown.sourceUrl, shown.collection?.name, shown.license?.state],
    ["https://example.com/pack", "Nature", "proposed"],
  );

  const mit = await api.read(`/licenses/${licenseId}`, licenseDetailsSchema);
  const local = await api.post(
    `/licenses/${licenseId}`,
    {
      revision: mit.editRevision,
      details: { name: "House License", url: "" },
      terms: { modification: { value: "no" } },
    },
    "PATCH",
  );
  const { id } = createdSchema.parse(await local.json());
  const house = await api.read(`/licenses/${id}`, licenseDetailsSchema);
  assert.deepEqual([house.name, house.url, house.isCurated], ["House License", null, false]);
});

test("AC-D17 every field that is not valid is named, and a wrong request is not", async (t) => {
  const api = await openTestApi(t);
  const packId = await addImportedPack(api.ctx, "Forest", ["Oak"]);
  const assetId = await assetNamed(api.ctx, "Oak");
  const licenseId = await licenseIdOf(api.ctx, "mit");
  const before = await contentOf(api.ctx);
  const refuse = async (path: string, body: unknown, fields: readonly string[]): Promise<void> => {
    const error = await errorOf(await api.post(path, body, "PATCH"));
    assert.deepEqual([error.status, error.code], [400, "bad_request"]);
    assert.deepEqual(Object.keys(error.fields ?? {}).sort(), fields, error.message);
    for (const message of Object.values(error.fields ?? {})) assert.match(message, /^[A-Z].*\.$/);
  };
  const revision = "x";
  const long = "a".repeat(301);
  await refuse(
    `/assets/${assetId}`,
    { revision, fields: { name: " ", kind: "thing", style: long, tags: ["ok", ""] } },
    ["kind", "name", "style", "tags"],
  );
  await refuse(
    `/packs/${packId}`,
    { revision, fields: { name: "", sourceUrl: "nowhere", description: "a".repeat(10_001) } },
    ["description", "name", "sourceUrl"],
  );
  await refuse(
    `/licenses/${licenseId}`,
    { revision, details: { url: "nowhere" }, terms: { modification: { value: "perhaps" } } },
    ["modification", "url"],
  );
  await refuse(`/tags/${assetId}`, { revision, name: "" }, ["name"]);
  // Nobody could see or click such a name.
  const invisible = "\u200b\u2800\u3164";
  await refuse(`/assets/${assetId}`, { revision, fields: { name: invisible, tags: [invisible] } }, [
    "name",
    "tags",
  ]);
  await refuse(
    `/packs/${packId}`,
    { revision, fields: { name: invisible, vendor: invisible, collection: invisible } },
    ["collection", "name", "vendor"],
  );
  // Some can only be judged by what is stored, and they are told with the others.
  const tags = Array.from({ length: 101 }, (_, index) => `tag ${index}`);
  await refuse(`/packs/${packId}`, { revision, fields: { sourceUrl: "nowhere", tags } }, [
    "sourceUrl",
    "tags",
  ]);
  await refuse(
    `/assets/${assetId}`,
    { revision, fields: { name: "", tags, licenseId: assetId, primaryFileId: packId } },
    ["licenseId", "name", "primaryFileId", "tags"],
  );
  await refuse(`/licenses/${licenseId}`, { revision, details: { name: invisible } }, ["name"]);
  for (const path of ["collections", "tags"]) {
    await refuse(`/${path}/${assetId}`, { revision, name: invisible }, ["name"]);
  }
  await assertRefused(await api.post("/licenses", { name: invisible }), 400, "bad_request");
  for (const body of [
    { fields: { name: "Elm" } },
    { revision, fields: { name: "", size: 3 } },
    { revision },
  ]) {
    const error = await errorOf(await api.post(`/assets/${assetId}`, body, "PATCH"));
    assert.deepEqual([error.status, error.fields], [400, undefined]);
  }
  assert.deepEqual(await contentOf(api.ctx), before);
});

test("AC-D6 an empty text takes the vendor and the collection away", async (t) => {
  const api = await openTestApi(t);
  const packId = await addPack(api.ctx, "Forest", [{ name: "Oak" }], { collection: "Nature" });
  await editPackShown(api.ctx, packId, { vendor: "Example Studio" });
  const { editRevision: revision } = await api.read(`/packs/${packId}`, packDetailsSchema);
  const fields = { vendor: "", collection: " " };
  const answer = await api.post(`/packs/${packId}`, { revision, fields }, "PATCH");
  assert.equal(answer.status, 200);
  const { vendor, collection } = await api.read(`/packs/${packId}`, packDetailsSchema);
  assert.deepEqual([vendor, collection], [null, null]);
});

test("AC-D10 AC-D17 collections and tags are renamed, merged and removed", async (t) => {
  const api = await openTestApi(t);
  const oak = [{ name: "Oak", tags: ["tree", "plant"] }];
  const one = await addPack(api.ctx, "Forest", oak, { collection: "Nature" });
  await addPack(api.ctx, "City", [{ name: "House" }], { collection: "Dry Lands" });
  const { collection } = await api.read(`/packs/${one}`, packDetailsSchema);
  const path = `/collections/${collection?.id}`;
  const shown = await api.read(path, packGroupSchema);
  assert.deepEqual([shown.name, shown.packs, shown.assets], ["Nature", 1, 1]);
  assert.deepEqual(shown.firstPacks, [{ id: one, name: "Forest", assets: 1 }]);
  const renaming = { revision: shown.revision, name: "dry lands" };
  const refused = await errorOf(await api.post(path, renaming, "PATCH"));
  assert.deepEqual([refused.status, refused.taken?.name], [409, "Dry Lands"]);
  const mergeInto = refused.taken?.id;
  // Somebody renamed it meanwhile, so nothing has that name any more.
  const late = await api.post(path, { ...renaming, name: "wet lands", mergeInto }, "PATCH");
  await assertRefused(late, 409, "conflict");
  assert.equal((await api.read(path, packGroupSchema)).name, "Nature");
  const merged = await api.post(path, { ...renaming, mergeInto }, "PATCH");
  assert.deepEqual([merged.status, await merged.json()], [200, { id: refused.taken?.id }]);
  await assertRefused(await api.send(path), 404, "not_found");

  const tag = await api.read(`/tags/named?name=${encodeURIComponent("TR ee")}`, namedGroupSchema);
  assert.deepEqual([tag.name, tag.packs, tag.assets], ["tree", 1, 1]);
  const renamed = await api.post(
    `/tags/${tag.id}`,
    { revision: tag.revision, name: "Timber" },
    "PATCH",
  );
  assert.deepEqual([renamed.status, await renamed.json()], [200, { id: tag.id }]);
  assert.equal((await api.read("/tags/named?name=tree", namedGroupSchema)).name, "Timber");
  await assertRefused(await api.send("/tags/named?name=bush"), 404, "not_found");
  await assertRefused(await api.send("/tags/named"), 400, "bad_request");
  const remove = (revision: string, count = "&count=1") =>
    api.send(`/tags/${tag.id}?revision=${revision}${count}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
    });
  await assertRefused(await remove(tag.revision), 409, "conflict");
  const { revision } = await api.read("/tags/named?name=timber", namedGroupSchema);
  for (const count of ["", "&count=", "&count=-1", "&count=1&count=1"]) {
    await assertRefused(await remove(revision, count), 400, "bad_request");
  }
  await assertRefused(await remove(revision, "&count=2"), 409, "conflict");
  const removed = await remove(revision);
  assert.deepEqual([removed.status, await removed.text()], [204, ""]);
  await assertRefused(await api.send("/tags/named?name=timber"), 404, "not_found");

  const { items } = await api.read("/suggestions?field=collection&query=dry", suggestionsSchema);
  assert.deepEqual(items, [{ name: "Dry Lands", count: 2 }]);
  const packs = await api.read("/suggestions?field=pack&query=for", namedSuggestionsSchema);
  assert.deepEqual(packs.items, [{ id: one, name: "Forest", count: 1 }]);
  const licenses = await api.read("/suggestions?field=license", namedSuggestionsSchema);
  assert.deepEqual(licenses.items, []);
  for (const query of ["", "?field=kind", "?field=vendor&field=style"]) {
    await assertRefused(await api.send(`/suggestions${query}`), 400, "bad_request");
  }
});

test("AC-D10 a vendor is told, renamed and merged as a collection is", async (t) => {
  const api = await openTestApi(t);
  const wall = [{ name: "Wall" }];
  const packs: string[] = [];
  for (let n = 1; n <= 21; n += 1) {
    packs.push(await addPack(api.ctx, `Pack ${n}`, wall, { vendor: "Stone Works" }));
  }
  await addPack(api.ctx, "City", [{ name: "House" }], { vendor: "Red Rock" });
  const pack = await api.read(`/packs/${packs[0]}`, packDetailsSchema);
  const path = `/vendors/${pack.vendor?.id}`;
  const shown = await api.read(path, packGroupSchema);
  assert.deepEqual([shown.name, shown.packs, shown.assets], ["Stone Works", 21, 21]);
  // In the natural order of their names, and no more than a panel can show.
  assert.deepEqual(
    shown.firstPacks,
    packs.slice(0, 20).map((id, index) => ({ id, name: `Pack ${index + 1}`, assets: 1 })),
  );

  const renaming = { revision: shown.revision, name: "red rock" };
  const refused = await errorOf(await api.post(path, renaming, "PATCH"));
  assert.deepEqual([refused.status, refused.taken?.name], [409, "Red Rock"]);
  const mergeInto = refused.taken?.id;
  const merged = await api.post(path, { ...renaming, mergeInto }, "PATCH");
  assert.deepEqual([merged.status, await merged.json()], [200, { id: mergeInto }]);
  await assertRefused(await api.send(path), 404, "not_found");
  const after = await api.read(`/packs/${packs[0]}`, packDetailsSchema);
  assert.deepEqual(after.vendor, { id: mergeInto, name: "Red Rock" });
  // No review has to see that again.
  assert.equal(after.reviewRevision, pack.reviewRevision);
});

test("AC-D12 others are answered from the old state while a change of many assets runs", async (t) => {
  const api = await openTestApi(t);
  for (const name of ["Forest", "City", "Sea"]) {
    const assets = Array.from({ length: 1000 }, (_, index) => ({ name: `${name} ${index}` }));
    await addPack(api.ctx, name, assets, { collection: "Nature", tags: ["old"] });
  }
  const { items } = await api.read("/suggestions?field=collection", suggestionsSchema);
  assert.deepEqual(items, [{ name: "Nature", count: 3 }]);
  const found = async (query: string) =>
    (await api.read(`/facets?query=${query}`, facetsSchema)).total;
  const tag = await api.read("/tags/named?name=old", namedGroupSchema);
  const row = await api.ctx.db.selectFrom("collections").select("id").executeTakeFirstOrThrow();
  const collection = await api.read(`/collections/${row.id}`, packGroupSchema);

  const changes = [
    { word: "nature", path: `/collections/${row.id}`, shown: collection, name: "Outdoors" },
    { word: "old", path: `/tags/${tag.id}`, shown: tag, name: "ancient" },
  ];
  for (const { word, path, shown, name } of changes) {
    const isOver = { value: false };
    const change = api.post(path, { revision: shown.revision, name }, "PATCH").then((answer) => {
      isOver.value = true;
      return answer;
    });
    const totals: number[] = [];
    while (!isOver.value) totals.push(await found(word));
    assert.equal((await change).status, 200);
    // The last one can have been asked after the change.
    const during = totals.slice(0, -1);
    assert.ok(during.length >= 5, `${during.length} answers while "${word}" changed`);
    assert.deepEqual(new Set(during), new Set([3000]));
    assert.deepEqual([await found(word), await found(name)], [0, 3000]);
  }
});
