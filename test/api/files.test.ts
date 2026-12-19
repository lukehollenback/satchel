import assert from "node:assert/strict";
import { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";

import { type AssetDetailsView, assetDetailsSchema } from "../../src/api/contract.ts";
import type { Renderer } from "../../src/previews/renderer.ts";
import type { ShownAsset } from "../../src/query/grouping-decisions.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { writeZip, type ZipEntries } from "../support/archives.ts";
import { mergeShown, shownAsset, splitShown } from "../support/grouping.ts";
import { scanAndImport } from "../support/importing.ts";
import { makeGlb, makeLyingPng, makePng, makeWav, readPicture } from "../support/media.ts";

const UNKNOWN_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

interface Imported {
  readonly api: TestApi;
  readonly packId: string;
  readonly idOf: (path: string) => Promise<string>;
  readonly content: (path: string, headers?: Record<string, string>) => Promise<Response>;
  readonly onDisk: (path: string) => Promise<string>;
}

/** An API whose library has imported one archive with these files. */
async function openWith(
  t: TestContext,
  entries: ZipEntries,
  renderer?: Renderer,
): Promise<Imported> {
  const api = await openTestApi(t, renderer ? { renderer } : {});
  await writeZip(join(api.config.downloadsDir, "pack.zip"), entries);
  await scanAndImport(api);
  const pack = await api.ctx.db
    .selectFrom("packs")
    .select(["id", "root_path"])
    .executeTakeFirstOrThrow();
  const idOf = async (path: string) => {
    const query = api.ctx.db.selectFrom("files").select("id").where("rel_path", "=", path);
    return (await query.executeTakeFirstOrThrow()).id;
  };
  return {
    api,
    packId: pack.id,
    idOf,
    content: async (path, headers = {}) =>
      api.send(`/files/${await idOf(path)}/content`, { headers }),
    onDisk: async (path) => join(api.config.libraryRoot, pack.root_path, path),
  };
}

const bytesOf = async (response: Response) => Buffer.from(await response.arrayBuffer());

test("AC-A19 a file that a browser could run is only ever a download", async (t) => {
  const script = "<script>alert(1)</script>";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg">${script}</svg>`;
  const { content } = await openWith(t, {
    "page.html": script,
    "page.xhtml": script,
    "icon.svg": svg,
    "run.js": "alert(1)",
    "data.xml": svg,
    "manual.pdf": "%PDF-1.4",
    "notes.txt": script,
    "no-extension": script,
    "scene.obj": "v 0 0 0",
  });
  for (const path of [
    "page.html",
    "page.xhtml",
    "icon.svg",
    "run.js",
    "data.xml",
    "manual.pdf",
    "notes.txt",
    "no-extension",
    "scene.obj",
  ]) {
    const response = await content(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type"), "application/octet-stream", path);
    assert.match(response.headers.get("content-disposition") ?? "", /^attachment; /, path);
    assertContained(response, path);
  }
});

test("AC-A19 pictures, sound, fonts and models are shown as what they are called", async (t) => {
  const png = await makePng(4, 4);
  const { content } = await openWith(t, {
    "a.png": png,
    // Its content is a page, and its name says that it is a picture.
    "b.png": "<html><script>alert(1)</script></html>",
    "c.wav": makeWav(1),
    "d.ttf": "font",
    "e.glb": makeGlb({ asset: { version: "2.0" } }),
    "f.gltf": JSON.stringify({ asset: { version: "2.0" } }),
  });
  for (const [path, type] of [
    ["a.png", "image/png"],
    ["b.png", "image/png"],
    ["c.wav", "audio/wav"],
    ["d.ttf", "font/ttf"],
    ["e.glb", "model/gltf-binary"],
    ["f.gltf", "model/gltf+json"],
  ] as const) {
    const response = await content(path);
    assert.equal(response.headers.get("content-type"), type);
    assert.match(response.headers.get("content-disposition") ?? "", /^inline; /, path);
    assertContained(response, path);
  }
  assert.deepEqual(await bytesOf(await content("a.png")), png);
});

/** Opened on its own it can do nothing, and no browser takes it for another type. */
function assertContained(response: Response, path: string): void {
  const { headers } = response;
  assert.equal(headers.get("content-security-policy"), "sandbox; default-src 'none'", path);
  assert.equal(headers.get("x-content-type-options"), "nosniff", path);
  assert.equal(headers.get("cross-origin-resource-policy"), "same-origin", path);
  assert.equal(headers.get("cache-control"), "private, no-cache", path);
}

test("a name in a pack cannot change the headers of its file", async (t) => {
  const { content } = await openWith(t, {
    "ä 'b' (1); filename=x.html.txt": "a",
    "100%.txt": "b",
  });
  const header = async (path: string) => (await content(path)).headers.get("content-disposition");
  assert.equal(
    await header("ä 'b' (1); filename=x.html.txt"),
    "attachment; filename*=UTF-8''%C3%A4%20%27b%27%20%281%29%3B%20filename%3Dx.html.txt",
  );
  assert.equal(await header("100%.txt"), "attachment; filename*=UTF-8''100%25.txt");
});

test("a range request gets its part", async (t) => {
  const { content } = await openWith(t, { "a.txt": "0123456789", "empty.txt": "" });
  const part = async (range: string, headers = {}) => {
    const response = await content("a.txt", { range, ...headers });
    return [
      response.status,
      response.headers.get("content-range"),
      response.headers.get("content-length"),
      await response.text(),
    ];
  };
  const whole = await content("a.txt");
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(whole.headers.get("content-length"), "10");
  assert.equal(await whole.text(), "0123456789");

  assert.deepEqual(await part("bytes=0-3"), [206, "bytes 0-3/10", "4", "0123"]);
  assert.deepEqual(await part("bytes=8-"), [206, "bytes 8-9/10", "2", "89"]);
  assert.deepEqual(await part("bytes=8-100"), [206, "bytes 8-9/10", "2", "89"]);
  assert.deepEqual(await part("bytes=-3"), [206, "bytes 7-9/10", "3", "789"]);
  assert.deepEqual(await part("bytes=-100"), [206, "bytes 0-9/10", "10", "0123456789"]);
  // What has another form is answered with the whole file.
  for (const range of ["bytes=3-1", "bytes=0-1,3-4", "items=0-1", "bytes=-", "bytes=a-b"]) {
    assert.deepEqual(await part(range), [200, null, "10", "0123456789"], range);
  }
  for (const range of ["bytes=10-", "bytes=99-100", "bytes=-0"]) {
    const response = await content("a.txt", { range });
    assert.equal(response.headers.get("content-range"), "bytes */10");
    await assertRefused(response, 416, "range_not_satisfiable");
  }
  // A part only fits the file that the browser has the rest of.
  const etag = whole.headers.get("etag") ?? "";
  assert.equal((await part("bytes=0-3", { "if-range": etag }))[0], 206);
  assert.equal((await part("bytes=0-3", { "if-range": '"other"' }))[0], 200);

  const empty = await content("empty.txt");
  assert.deepEqual([empty.status, await empty.text()], [200, ""]);
  assert.equal((await content("empty.txt", { range: "bytes=0-" })).status, 416);
});

test("a file that a browser has already is not sent again, until it changed", async (t) => {
  const { content, onDisk } = await openWith(t, { "a.txt": "before" });
  const etag = (await content("a.txt")).headers.get("etag") ?? "";
  const again = await content("a.txt", { "if-none-match": `"x", W/${etag}` });
  assert.deepEqual([again.status, await again.text()], [304, ""]);
  assertContained(again, "a.txt");
  await writeFile(await onDisk("a.txt"), "after it");
  const changed = await content("a.txt", { "if-none-match": etag });
  assert.deepEqual([changed.status, await changed.text()], [200, "after it"]);
});

test("a HEAD request says the same and sends nothing", async (t) => {
  const { api, idOf } = await openWith(t, { "a.txt": "0123456789" });
  const path = `/files/${await idOf("a.txt")}/content`;
  const response = await api.send(path, { method: "HEAD" });
  assert.equal(response.headers.get("content-length"), "10");
  assert.deepEqual([response.status, await response.text()], [200, ""]);
});

test("a file that is gone from the disk is 410 and names the file", async (t) => {
  const { content, onDisk } = await openWith(t, { "deep/a.txt": "a", "b.txt": "b" });
  await rm(await onDisk("deep/a.txt"));
  await assertRefused(await content("deep/a.txt"), 410, "file_gone", /deep\/a\.txt" is missing/);
  await rm(dirname(await onDisk("b.txt")), { recursive: true });
  await assertRefused(await content("b.txt"), 410, "file_gone", /b\.txt/);
});

test("a link in a pack folder is not followed", async (t) => {
  const { api, content, onDisk } = await openWith(t, { "a.txt": "a", "deep/b.txt": "b" });
  const secret = join(api.config.dataDir, "secret");
  await mkdir(secret);
  await writeFile(join(secret, "b.txt"), "secret");
  // Windows lets everybody make a junction, and only some people a link to a file.
  await rename(await onDisk("deep"), join(api.config.dataDir, "moved"));
  await symlink(secret, await onDisk("deep"), "junction");
  await assertRefused(await content("deep/b.txt"), 410, "file_gone", /is a link/);
  if (process.platform === "win32") return;
  await rm(await onDisk("a.txt"));
  await symlink(join(secret, "b.txt"), await onDisk("a.txt"));
  await assertRefused(await content("a.txt"), 410, "file_gone", /is a link/);
});

test("a file is found by its path in the pack, and never outside of it", async (t) => {
  const { api, packId } = await openWith(t, {
    "models/Wall 100%.gltf": "{}",
    "models/textures/ä +#&.png": "png",
    // Without it, the import would leave out the folder that holds everything.
    "readme.txt": "a",
  });
  await writeFile(join(api.config.dataDir, "secret.txt"), "secret");
  const get = (path: string, id = packId) => api.send(`/packs/${id}/files/${path}`);
  const model = await get("models/Wall%20100%25.gltf");
  assert.deepEqual([model.status, await model.text()], [200, "{}"]);
  assert.equal(model.headers.get("content-type"), "model/gltf+json");
  const texture = await get("models/textures/%C3%A4%20%2B%23%26.png");
  assert.deepEqual([texture.status, await texture.text()], [200, "png"]);

  for (const path of [
    "..%2F..%2F..%2Fdata%2Fsecret.txt",
    "models%2F..%2F..%2F..%2F..%2Fdata%2Fsecret.txt",
    "%2Fetc%2Fhosts",
    "models",
    "models/",
    "MODELS/Wall%20100%25.gltf",
    encodeURIComponent(join(api.config.dataDir, "secret.txt")),
  ]) {
    await assertRefused(await get(path), 404, "not_found");
  }
  await assertRefused(await get("models/Wall%20100%25.gltf", UNKNOWN_ID), 404, "not_found");
  await assertRefused(await get("a".repeat(4097)), 400, "bad_request", /path/);
});

test("a file is found by the name that a model has for it, as the import found it", async (t) => {
  const decomposed = "a\u0308.png";
  const { api, packId, idOf } = await openWith(t, {
    "models/wall.gltf": JSON.stringify({
      asset: { version: "2.0" },
      images: [{ uri: encodeURIComponent(decomposed) }, { uri: "wall%3A1%3F.png" }],
    }),
    [`models/${decomposed}`]: "accent",
    "models/wall:1?.png": "colon",
    "readme.txt": "a",
  });
  await idOf("models/\u00e4.png");
  await idOf("models/wall_1_.png");
  for (const [path, content] of [
    [`models/${decomposed}`, "accent"],
    ["models/\u00e4.png", "accent"],
    ["models/wall:1?.png", "colon"],
    ["models/wall_1_.png", "colon"],
    ["models\\wall:1?.png", "colon"],
  ] as const) {
    const found = await api.send(`/packs/${packId}/files/${encodeURIComponent(path)}`);
    assert.deepEqual([found.status, await found.text()], [200, content], path);
  }
  // The answer names what was asked for.
  const missing = await api.send(`/packs/${packId}/files/models/door%3F.png`);
  await assertRefused(missing, 404, "not_found", /door\?\.png/);
});

test("a browser gets a preview once, and the reason when there is none", async (t) => {
  const { api } = await openWith(t, {
    "a.png": await makePng(300, 200),
    "b.wav": makeWav(1),
  });
  const { picture, sound } = await assetIds(api);
  const preview = await api.send(`/assets/${picture}/preview`);
  assert.deepEqual([preview.status, preview.headers.get("content-type")], [200, "image/webp"]);
  assertContained(preview, "preview");
  const { width, format } = await readPicture(await bytesOf(preview));
  assert.deepEqual([width, format], [256, "webp"]);
  const etag = preview.headers.get("etag") ?? "";
  const again = await api.send(`/assets/${picture}/preview`, {
    headers: { "if-none-match": etag },
  });
  assert.deepEqual([again.status, (await bytesOf(again)).length], [304, 0]);

  await assertRefused(await api.send(`/assets/${sound}/preview`), 404, "no_preview", /shown/);
  await assertRefused(await api.send(`/assets/${UNKNOWN_ID}/preview`), 404, "not_found");
  await assertRefused(await api.send(`/assets/${picture}/preview?size=300`), 400, "bad_request");
});

async function assetIds({ ctx }: TestApi): Promise<Record<string, string>> {
  const rows = await ctx.db.selectFrom("assets").select(["id", "kind"]).execute();
  const name = (kind: string) =>
    kind.startsWith("audio") ? "sound" : kind === "model" ? "model" : "picture";
  return Object.fromEntries(rows.map(({ id, kind }) => [name(kind), id]));
}

/** Sends the picture of a model as the page does that showed it. */
function putPicture(
  api: TestApi,
  { assetId, revision }: ShownAsset,
  body: Buffer,
  type = "image/png",
): Promise<Response> {
  return api.send(`/assets/${assetId}/preview?revision=${revision}`, {
    method: "PUT",
    headers: { "content-type": type },
    body: Uint8Array.from(body),
  });
}

test("AC-Q15 a browser sends the picture of a model when one is wanted", async (t) => {
  const { api } = await openWith(t, {
    "wall.glb": makeGlb({ asset: { version: "2.0" } }),
    "b.png": await makePng(300, 300),
  });
  const { model = "", picture = "" } = await assetIds(api);
  const wants = async (id: string) =>
    ((await api.read(`/assets/${id}`, assetDetailsSchema)) as AssetDetailsView).wantsCapture;
  const revisions = new Map([[UNKNOWN_ID, "none"]]);
  for (const id of [model, picture]) {
    revisions.set(id, (await shownAsset(api.ctx, id)).revision);
  }
  const put = (id: string, body: Buffer, type = "image/png") =>
    putPicture(api, { assetId: id, revision: revisions.get(id) ?? "" }, body, type);
  assert.deepEqual([await wants(model), await wants(picture)], [true, false]);

  const refused = [422, "capture_refused"] as const;
  await assertRefused(await put(model, Buffer.from("<svg/>")), ...refused, /not a PNG/);
  await assertRefused(await put(model, await makeLyingPng(60_000, 60_000)), ...refused);
  await assertRefused(await put(picture, await makePng(9, 9)), ...refused, /Only a model/);
  await assertRefused(await put(model, Buffer.alloc(2 * 1024 * 1024 + 1)), 413, "too_large");
  await assertRefused(
    await put(model, await makePng(9, 9), "application/json"),
    415,
    "unsupported_type",
  );
  await assertRefused(await put(UNKNOWN_ID, await makePng(9, 9)), 404, "not_found");
  assert.equal(await wants(model), true);

  assert.equal((await put(model, await makePng(600, 600, "#ff0000"))).status, 204);
  assert.equal(await wants(model), false);
  const shown = await bytesOf(await api.send(`/assets/${model}/preview?size=1024`));
  const [red = 0, green = 0] = (await readPicture(shown)).at(5, 5);
  assert.ok(red > 200 && green < 50, `${red} ${green}`);
});

test("AC-Q17 a split and a merge never leave the picture of other files", async (t) => {
  const { api } = await openWith(t, {
    "wall.glb": makeGlb({ asset: { version: "2.0" } }),
    "wall.png": await makePng(300, 300, "#0000ff"),
    "Walk_0.png": await makePng(300, 300, "#111111"),
    "Walk_1.png": await makePng(300, 300, "#222222"),
    "Walk_2.png": await makePng(300, 300, "#333333"),
  });
  const { model = "", picture = "" } = await assetIds(api);
  const wants = async (id: string) =>
    ((await api.read(`/assets/${id}`, assetDetailsSchema)) as AssetDetailsView).wantsCapture;
  const etagOf = async (id: string) => {
    const response = await api.send(`/assets/${id}/preview`);
    assert.equal(response.status, 200);
    return response.headers.get("etag");
  };
  const red = await makePng(600, 600, "#ff0000");
  const capture = await putPicture(api, await shownAsset(api.ctx, model), red);
  assert.equal(capture.status, 204);
  const [captured, animation] = [await etagOf(model), await etagOf(picture)];

  const texture = await splitShown(api.ctx, model, ["wall.png"]);
  assert.equal(await wants(model), true);
  const none = await api.send(`/assets/${model}/preview`);
  await assertRefused(none, 404, "no_preview", /shown/);
  assert.notEqual(await etagOf(texture), captured);
  await mergeShown(api.ctx, model, [texture]);
  assert.deepEqual([await wants(model), await etagOf(model)], [false, captured]);

  const frame = await splitShown(api.ctx, picture, ["Walk_2.png"]);
  const [rest, single] = [await etagOf(picture), await etagOf(frame)];
  assert.equal(new Set([animation, rest, single]).size, 3);
  await mergeShown(api.ctx, picture, [frame]);
  assert.equal(await etagOf(picture), animation);
});

test("AC-U147 a picture of a model that changed meanwhile is refused and not kept", async (t) => {
  const { api } = await openWith(t, {
    "wall.glb": makeGlb({ asset: { version: "2.0" } }),
    "wall.png": await makePng(300, 300, "#0000ff"),
  });
  const { model = "" } = await assetIds(api);
  const wants = async () =>
    ((await api.read(`/assets/${model}`, assetDetailsSchema)) as AssetDetailsView).wantsCapture;
  const red = await makePng(600, 600, "#ff0000");
  const shown = await shownAsset(api.ctx, model);
  await splitShown(api.ctx, model, ["wall.png"]);
  await assertRefused(await putPicture(api, shown, red), 409, "conflict", /changed/);
  assert.equal(await wants(), true);
  await assertRefused(await api.send(`/assets/${model}/preview`), 404, "no_preview");

  // Without the revision nobody can tell what the picture is of.
  const unnamed = await api.send(`/assets/${model}/preview`, {
    method: "PUT",
    headers: { "content-type": "image/png" },
    body: Uint8Array.from(red),
  });
  await assertRefused(unnamed, 400, "bad_request", /revision/);

  const now = await shownAsset(api.ctx, model);
  assert.equal((await putPicture(api, now, red)).status, 204);
  assert.equal(await wants(), false);
});

test("a browser that goes away stops the drawing of its preview", async (t) => {
  const started = Promise.withResolvers<AbortSignal>();
  const renderer: Renderer = {
    render: (_request, signal) => {
      started.resolve(signal);
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  };
  const { api } = await openWith(t, { "a.png": await makePng(300, 300) }, renderer);
  const { picture } = await assetIds(api);
  const leaving = new AbortController();
  const request = new Request(`http://localhost:8480/api/v1/assets/${picture}/preview`, {
    headers: { host: "localhost:8480" },
    signal: leaving.signal,
  });
  const answer = api.app.fetch(request);
  const signal = await started.promise;
  leaving.abort();
  assert.equal((await answer).status, 500);
  assert.equal(signal.aborted, true);
  // The helper checks that it was not reported as something unexpected.
});
