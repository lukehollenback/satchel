import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { Context } from "../../src/context.ts";
import { createContext, openDatabaseForReading } from "../../src/db/database.ts";
import {
  CaptureOutdatedError,
  CaptureRefusedError,
  createPreviewStore,
  type PreviewFile,
  type PreviewResult,
  type PreviewSize,
  type PreviewStoreOptions,
} from "../../src/previews/preview-store.ts";
import type { RenderRequest } from "../../src/previews/render.ts";
import { createRenderer, type Renderer } from "../../src/previews/renderer.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { createStagedPack } from "../../src/query/packs.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import type { AssetKind } from "../../src/rules/kinds.ts";
import { openTestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { deferred } from "../support/deferred.ts";
import { makeFont } from "../support/fonts.ts";
import { withFsHook } from "../support/fs-hook.ts";
import { mergeShown, shownAsset, splitShown } from "../support/grouping.ts";
import { filesUnder, scanAndImport } from "../support/importing.ts";
import { openTestLibrary, TEST_PERSON } from "../support/library.ts";
import { makeGlb, makeLyingPng, makePng, readPicture } from "../support/media.ts";
import { withQueryHook } from "../support/query-hook.ts";

const never = new AbortController().signal;
const nextTurn = () => new Promise<void>((done) => setImmediate(done));

interface AssetOptions {
  readonly kind?: AssetKind;
  readonly isAnimation?: boolean;
  readonly tags?: readonly string[];
  readonly side?: number | null;
}

/** A library with files on the disk, and a store that counts what it draws. */
async function openStore(t: TestContext, overrides: Partial<PreviewStoreOptions> = {}) {
  const lib = await openTestLibrary();
  t.after(() => lib.close());
  const { ctx } = lib;
  const root = lib.config.libraryRoot;
  const cacheDir = join(lib.config.dataDir, "previews");
  const requests: RenderRequest[] = [];
  const { render } = overrides.renderer ?? createRenderer();
  const options: PreviewStoreOptions = {
    libraryRoot: root,
    cacheDir,
    concurrency: 2,
    ...overrides,
    renderer: {
      render: (request, signal) => {
        requests.push(request);
        return render(request, signal);
      },
    },
  };
  let packs = 0;

  /** Adds a pack with one asset. The first file is the primary one. */
  async function addAsset(
    files: Readonly<Record<string, Buffer>>,
    { kind = "sprite", isAnimation = false, tags = [], side = 512 }: AssetOptions = {},
  ): Promise<string> {
    packs += 1;
    const folder = `unsorted/pack-${packs}`;
    const paths = Object.keys(files);
    for (const [path, bytes] of Object.entries(files)) {
      await mkdir(dirname(join(root, folder, path)), { recursive: true });
      await writeFile(join(root, folder, path), bytes);
    }
    const packId = await createStagedPack(ctx, `Pack ${packs}`, `archive-${packs}`);
    await ctx.db.updateTable("packs").set({ root_path: folder }).where("id", "=", packId).execute();
    const member = (path: string, n: number) => ({
      path,
      frameIndex: isAnimation ? n : null,
      form: null,
    });
    await insertPackContents(
      ctx,
      packId,
      [
        {
          name: "Asset",
          kind,
          status: "imported",
          primary: paths[0] ?? "",
          members: paths.map(member),
        },
      ],
      Object.entries(files).map(([path, bytes]) => ({
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        mime: "application/octet-stream",
        width: side,
        height: side,
        durationMs: null,
        frameCount: null,
        references: [],
      })),
    );
    const { id } = await ctx.db
      .selectFrom("assets")
      .select("id")
      .where("pack_id", "=", packId)
      .executeTakeFirstOrThrow();
    await replaceTags(ctx, "asset", [{ id, tags, source: "importer", confidence: null }]);
    await refreshPackSearch(ctx, packId);
    return id;
  }

  const store = createPreviewStore(ctx, options);
  return {
    ctx,
    root,
    cacheDir,
    requests,
    addAsset,
    store,
    get: (id: string, size: PreviewSize = 256, signal = never) => store.get(id, size, signal),
    /** The same library and cache after Satchel has started again. */
    reopen: () => createPreviewStore(ctx, options),
  };
}

function fileOf(result: PreviewResult): PreviewFile {
  return "path" in result ? result : assert.fail(result.failed);
}

const failures = (ctx: Context) =>
  ctx.db.selectFrom("preview_failures").select(["content_key", "reason"]).execute();

/** Draws only when the test says so, and stops when it is told to, as the real one does. */
function heldRenderer() {
  const gate = deferred();
  const started: AbortSignal[] = [];
  const renderer: Renderer = {
    render: (_, signal) =>
      new Promise((resolve, reject) => {
        started.push(signal);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        gate.promise.then(() => resolve({ webp: Buffer.from("drawn") }));
      }),
  };
  const untilStarted = async (count: number) => {
    while (started.length < count) await nextTurn();
  };
  return { renderer, started, untilStarted, release: gate.resolve };
}

test("AC-Q6 a preview is made once", async (t) => {
  const { addAsset, get, reopen, requests } = await openStore(t);
  const id = await addAsset({ "a.png": await makePng(512, 256, "red") });
  const first = fileOf(await get(id));
  assert.deepEqual(await get(id), first);
  assert.deepEqual(await reopen().get(id, 256, never), first);
  assert.equal(requests.length, 1);
  assert.match(first.etag, /^"[0-9a-f]{64}"$/);
  const picture = await readPicture(await readFile(first.path));
  assert.deepEqual([picture.format, picture.width, picture.height], ["webp", 256, 128]);
  const large = fileOf(await get(id, 1024));
  assert.notEqual(large.etag, first.etag);
  assert.equal((await readPicture(await readFile(large.path))).width, 512);
});

test("AC-Q6 a preview that was deleted by hand is made again", async (t) => {
  const { addAsset, cacheDir, get } = await openStore(t);
  const id = await addAsset({ "a.png": await makePng(512, 256) });
  const first = fileOf(await get(id));
  const bytes = await readFile(first.path);
  await rm(cacheDir, { recursive: true });
  assert.deepEqual(await get(id), first);
  assert.deepEqual(await readFile(first.path), bytes);
});

test("AC-Q6 a failed one gives its reason and is not tried again", async (t) => {
  const { addAsset, cacheDir, ctx, get, reopen, requests } = await openStore(t);
  const files = { "a.png": await makeLyingPng(50_000, 50_000) };
  const id = await addAsset(files);
  const failed = { failed: "The image has 50000 by 50000 pixels, which is too many." };
  assert.deepEqual(await get(id), failed);
  assert.deepEqual(await get(id), failed);
  assert.deepEqual(await reopen().get(await addAsset(files), 256, never), failed);
  assert.equal(requests.length, 1);
  assert.deepEqual(await filesUnder(cacheDir), []);
  const events = await ctx.db
    .selectFrom("events")
    .select(["entity", "entity_id"])
    .where("type", "=", "preview.failed")
    .execute();
  assert.deepEqual(events, [{ entity: "asset", entity_id: id }]);
});

test("AC-Q11 a file that also fails in a new process is drawn twice and recorded once", async (t) => {
  const program = fileURLToPath(new URL("../support/stuck-renderer.ts", import.meta.url));
  const renderer = createRenderer({ program });
  const { addAsset, cacheDir, ctx, get } = await openStore(t, { renderer });
  const log = join(dirname(cacheDir), "log");
  await get(await addAsset({ "a.png": Buffer.from("draw") }));
  const id = await addAsset({ "a.png": Buffer.from(`crash\n${log}`) });
  const reason = "Drawing it crashed the program that draws previews.";
  assert.deepEqual(await get(id), { failed: reason });
  assert.deepEqual(await get(id), { failed: reason });
  const processes = (await readFile(log, "utf8")).trim().split("\n");
  assert.deepEqual([processes.length, new Set(processes).size], [2, 2]);
  assert.deepEqual(
    (await failures(ctx)).map((failure) => failure.reason),
    [reason],
  );
});

test("an asset without a file that can be shown says so, and nothing is recorded", async (t) => {
  const { addAsset, ctx, get, requests } = await openStore(t);
  const failed = { failed: "None of its files can be shown as a picture." };
  assert.deepEqual(await get(await addAsset({ "a.wav": Buffer.from("sound") })), failed);
  assert.deepEqual(await get(await addAsset({ "a.woff2": Buffer.from("font") })), failed);
  assert.deepEqual([requests, await failures(ctx)], [[], []]);
  await assert.rejects(get("01UNKNOWN"), /The asset "01UNKNOWN" does not exist/);
});

test("two assets with equal content share one file", async (t) => {
  const { addAsset, get, requests } = await openStore(t);
  const files = [await makePng(300, 300, "red"), await makePng(300, 300, "blue")];
  const [a, b] = files as [Buffer, Buffer];
  const still = fileOf(await get(await addAsset({ "a.png": a })));
  assert.deepEqual(await get(await addAsset({ "other/name.png": a })), still);
  const isAnimation = true;
  const forward = fileOf(await get(await addAsset({ "1.png": a, "2.png": b }, { isAnimation })));
  assert.deepEqual(
    await get(await addAsset({ "x1.png": a, "x2.png": b }, { isAnimation })),
    forward,
  );
  assert.equal(requests.length, 2);
  // The order of frames, and how they are scaled, make another picture of the same files.
  const backward = fileOf(await get(await addAsset({ "1.png": b, "2.png": a }, { isAnimation })));
  const pixel = fileOf(await get(await addAsset({ "a.png": a }, { tags: ["pixel art"] })));
  assert.equal(new Set([still, forward, backward, pixel].map((file) => file.etag)).size, 4);
});

test("AC-Q7 an animation plays its frames in the order of the pack", async (t) => {
  const { addAsset, get } = await openStore(t);
  const colors = ["#ff0000", "#00ff00", "#0000ff"];
  const [red, green, blue] = await Promise.all(colors.map((color) => makePng(16, 16, color)));
  assert.ok(red && green && blue);
  // By name, the second frame would come last.
  const id = await addAsset(
    { "walk_1.png": red, "walk_9.png": green, "walk_10.png": blue },
    { kind: "animation", isAnimation: true, side: 16 },
  );
  const shown = await readPicture(await readFile(fileOf(await get(id)).path));
  assert.deepEqual([shown.width, shown.height, shown.delays], [256, 256, [100, 100, 100]]);
  assert.deepEqual(
    colors.map((_, n) => `#${Buffer.from(shown.at(5, 5, n)).toString("hex", 0, 3)}`),
    colors,
  );
});

test("an asset is shown by the recipe for its files", async (t) => {
  const { addAsset, get, requests } = await openStore(t);
  // Equal images would share a preview, so each case has its own.
  const image = (n: number) => makePng(64, 64 + n);
  const data = Buffer.from("{}");
  const frame = await image(0);
  const frames = Array.from({ length: 70 }, (_, n) => [`f${100 + n}.png`, frame] as const);
  const cases: [Record<string, Buffer>, AssetOptions, string, number][] = [
    [{ "a.png": await image(1) }, {}, "image", 1],
    [{ "a.psd": data, "a.png": await image(2) }, {}, "image", 1],
    [{ "s/A.png": await image(3), "s/a.json": data }, { kind: "spritesheet" }, "sheet", 2],
    [
      { "h.png": await image(6), "h.atlas": data, "H.json": data, "h.xml": data, "i.xml": data },
      { kind: "spritesheet" },
      "sheet",
      4,
    ],
    [{ "l.png": await image(7), "l.json": Buffer.alloc(1024 * 1024 + 1) }, {}, "image", 1],
    [{ "s/a.png": await image(4), "a.json": data, "s/b.json": data }, {}, "image", 1],
    [{ "a.glb": data, "a.png": await image(5), "a.json": data }, { kind: "model" }, "image", 1],
    [Object.fromEntries(frames), { isAnimation: true }, "frames", 60],
    [{ "a.ttf": makeFont("block", ["a", "z"]) }, { kind: "font", side: null }, "font", 1],
  ];
  for (const [files, options, recipe, count] of cases) {
    fileOf(await get(await addAsset(files, options)));
    const request = requests.at(-1);
    const paths = Object.keys(files).slice(0, 3).join(", ");
    assert.deepEqual([request?.recipe, request?.files.length], [recipe, count], paths);
  }
  assert.equal(requests.length, cases.length);
});

test("AC-Q16 requests for one preview share one drawing", async (t) => {
  const { renderer, started, release } = heldRenderer();
  const { addAsset, get } = await openStore(t, { renderer });
  const files = { "a.png": await makePng(9, 9) };
  const ids = [await addAsset(files), await addAsset(files)];
  const all = [...ids, ...ids, ...ids].map((id) => get(id));
  release();
  const results = await Promise.all(all);
  assert.equal(new Set(results.map((result) => fileOf(result).path)).size, 1);
  assert.equal(started.length, 1);
});

test("AC-Q16 a drawing ends early only when nobody waits for it any more", async (t) => {
  const { renderer, started, untilStarted, release } = heldRenderer();
  const { addAsset, cacheDir, ctx, get } = await openStore(t, { renderer });
  const id = await addAsset({ "a.png": await makePng(9, 9) });
  const [first, second] = [new AbortController(), new AbortController()];
  const waiting = [get(id, 256, first.signal), get(id, 256, second.signal)] as const;
  await untilStarted(1);
  first.abort(new Error("first left"));
  await assert.rejects(waiting[0], /first left/);
  assert.equal(started[0]?.aborted, false);
  second.abort(new Error("second left"));
  await assert.rejects(waiting[1], /second left/);
  assert.equal(started[0]?.aborted, true);

  // AC-Q12: nothing was recorded, and who comes now gets a new drawing.
  const third = get(id);
  await untilStarted(2);
  release();
  fileOf(await third);
  assert.deepEqual(await failures(ctx), []);
  assert.equal((await filesUnder(cacheDir)).length, 1);
  await assert.rejects(get(id, 256, first.signal), /first left/);
});

test("AC-Q16 only a set number are drawn at once, and who gives up leaves the queue", async (t) => {
  const { renderer, started, untilStarted, release } = heldRenderer();
  const { addAsset, get } = await openStore(t, { renderer, concurrency: 2 });
  const ids: string[] = [];
  for (const color of ["red", "green", "blue", "white"]) {
    ids.push(await addAsset({ "a.png": await makePng(9, 9, color) }));
  }
  const [a = "", b = "", c = "", d = ""] = ids;
  const running = new AbortController();
  const queued = new AbortController();
  const first = get(a, 256, running.signal);
  const second = get(b);
  await untilStarted(2);
  const third = get(c, 256, queued.signal);
  const fourth = get(d);
  for (let turn = 0; turn < 50; turn += 1) await nextTurn();
  assert.equal(started.length, 2);
  queued.abort(new Error("left the queue"));
  await assert.rejects(third, /left the queue/);
  assert.equal(started.length, 2);
  // The place of a drawing that was given up goes to the next in the queue.
  running.abort(new Error("given up"));
  await assert.rejects(first, /given up/);
  await untilStarted(3);
  release();
  await Promise.all([second, fourth]);
  assert.equal(started.length, 3);
});

test("AC-Q12 a file that a person removed, changed or replaced is tried again", async (t) => {
  const { addAsset, ctx, get, requests, root } = await openStore(t);
  const bytes = await makePng(300, 300, "red");
  const id = await addAsset({ "a/b.png": bytes });
  const path = join(root, "unsorted/pack-1/a/b.png");
  const name = 'The file "unsorted/pack-1/a/b.png"';

  await rm(path);
  assert.deepEqual(await get(id), { failed: `${name} is missing.` });
  await mkdir(path);
  assert.deepEqual(await get(id), { failed: `${name} is no longer a file.` });
  await rm(path, { recursive: true });
  // Both have the size or the look of the old one, and neither is drawn under its key.
  for (const other of [await makePng(300, 300, "blue"), Buffer.alloc(bytes.length)]) {
    await writeFile(path, other);
    assert.deepEqual(await get(id), { failed: `${name} was changed after it was imported.` });
  }
  assert.deepEqual([requests, await failures(ctx)], [[], []]);
  await writeFile(path, bytes);
  fileOf(await get(id));
});

test("AC-Q12 a link is not followed, also when a folder on the way is one", async (t) => {
  const { addAsset, ctx, get, root } = await openStore(t);
  const id = await addAsset({ "a/b.png": await makePng(300, 300) });
  const folder = join(root, "unsorted/pack-1/a");
  const outside = join(root, "../outside");
  await rename(folder, outside);
  // A junction needs no special right on Windows, and other systems ignore the type.
  await symlink(outside, folder, "junction");
  assert.deepEqual(await get(id), {
    failed: 'The file "unsorted/pack-1/a/b.png" is a link, which Satchel does not follow.',
  });
  assert.deepEqual(await failures(ctx), []);
});

test("AC-Q12 the file of an equal asset stands in when the one that is being read is gone", async (t) => {
  const { addAsset, get, root } = await openStore(t);
  const files = { "a.png": await makePng(300, 300) };
  const [gone, kept] = [await addAsset(files), await addAsset(files)];
  await rm(join(root, "unsorted/pack-1/a.png"));
  const [first, second] = await Promise.all([get(gone), get(kept)]);
  fileOf(second);
  // The first one may have come after the preview was there, and then it has one too.
  if ("failed" in first) assert.match(first.failed, /pack-1\/a\.png" is missing/);
  fileOf(await get(gone));
});

test("AC-Q12 an error of the disk is not recorded, and leaves no file behind", async (t) => {
  const { addAsset, cacheDir, ctx, get } = await openStore(t);
  const id = await addAsset({ "a.png": await makePng(300, 300) });
  const full = Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" });
  for (const call of ["writeFile", "rename"] as const) {
    const hook = async (made: string) => {
      if (made === call) throw full;
    };
    await withFsHook({ before: hook }, () => assert.rejects(get(id), /ENOSPC/));
    assert.deepEqual([await filesUnder(cacheDir), await failures(ctx)], [[], []], call);
  }
  fileOf(await get(id));
});

test("an interrupted rendering leaves no file under the final name", async (t) => {
  const { addAsset, cacheDir, get } = await openStore(t);
  const id = await addAsset({ "a.png": await makePng(300, 300) });
  const finals = async () => (await filesUnder(cacheDir)).filter((name) => name.endsWith(".webp"));
  const seen: string[][] = [];
  const file = await withFsHook(
    {
      // Satchel could be killed at each of these points.
      before: async () => void seen.push(await finals()),
      after: async (call) => {
        if (call !== "rename") seen.push(await finals());
      },
    },
    () => get(id),
  );
  assert.ok(seen.length >= 5, `${seen.length}`);
  assert.deepEqual(seen.flat(), []);
  assert.equal((await finals()).length, 1);
  fileOf(file);
});

test("what a stop left in the cache is gone after the next start", async (t) => {
  const { addAsset, cacheDir, get, reopen } = await openStore(t);
  const id = await addAsset({ "a.png": await makePng(300, 300) });
  const { path } = fileOf(await get(id));
  await writeFile(`${path}.01ARZ3NDEKTSV4RRFFQ69G5FAV.tmp`, "half");
  reopen();
  while ((await filesUnder(cacheDir)).length > 1) await nextTurn();
  fileOf(await get(id));
  assert.equal((await filesUnder(cacheDir)).length, 1);
});

test("AC-Q15 a captured preview is drawn again at both sizes and kept", async (t) => {
  const { addAsset, ctx, get, store } = await openStore(t);
  const files = { "a.glb": makeGlb({ images: [] }) };
  const model = { kind: "model", side: null } as const;
  const [id, equal] = [await addAsset(files, model), await addAsset(files, model)];
  assert.deepEqual(await get(id), { failed: "None of its files can be shown as a picture." });
  const png = await makePng(1200, 600, "red");
  await store.putCaptured(await shownAsset(ctx, id), png);
  for (const [size, height] of [
    [256, 128],
    [1024, 512],
  ] as const) {
    const file = fileOf(await get(id, size));
    const bytes = await readFile(file.path);
    const picture = await readPicture(bytes);
    assert.deepEqual([picture.format, picture.width, picture.height], ["webp", size, height]);
    assert.deepEqual(await get(equal, size), file);
    // The first one stays.
    await store.putCaptured(await shownAsset(ctx, equal), await makePng(1200, 600, "blue"));
    assert.deepEqual(await readFile(file.path), bytes);
  }
});

test("AC-Q15 a captured preview goes before a texture, and the texture is there until then", async (t) => {
  const { addAsset, ctx, get, store } = await openStore(t);
  const files = { "a.glb": makeGlb({}), "a.png": await makePng(300, 300, "blue") };
  const id = await addAsset(files, { kind: "model", side: null });
  const texture = fileOf(await get(id));
  await store.putCaptured(await shownAsset(ctx, id), await makePng(300, 300, "red"));
  assert.notEqual(fileOf(await get(id)).path, texture.path);
});

test("AC-Q15 only a PNG of at most 2 MiB is taken, and only for a model", async (t) => {
  const { addAsset, cacheDir, ctx, store } = await openStore(t);
  const png = await makePng(30, 30);
  const sprite = await addAsset({ "a.png": png });
  const model = await addAsset({ "a.glb": makeGlb({}) }, { kind: "model", side: null });
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
  const large = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]);
  for (const [id, bytes, reason] of [
    [sprite, png, /Only a model/],
    [model, large, /more than 2 MiB/],
    [model, svg, /not a PNG/],
    [model, png.subarray(0, 40), /./],
    [model, await makeLyingPng(50_000, 50_000), /too many/],
  ] as const) {
    const shown = await shownAsset(ctx, id);
    await assert.rejects(store.putCaptured(shown, bytes), (error) => {
      assert.ok(error instanceof CaptureRefusedError, String(error));
      assert.match(error.message, reason);
      return true;
    });
  }
  assert.deepEqual([await filesUnder(cacheDir), await failures(ctx)], [[], []]);
});

test("AC-U147 a captured preview of another revision is refused before it is drawn", async (t) => {
  const { addAsset, cacheDir, ctx, requests, store } = await openStore(t);
  const files = { "a.glb": makeGlb({}), "a.png": await makePng(30, 30, "blue") };
  const id = await addAsset(files, { kind: "model", side: null });
  const shown = await shownAsset(ctx, id);
  await splitShown(ctx, id, ["a.png"]);
  await assert.rejects(
    store.putCaptured(shown, await makePng(30, 30, "red")),
    CaptureOutdatedError,
  );
  assert.deepEqual([requests, await filesUnder(cacheDir)], [[], []]);
  assert.equal(await store.wantsCapture(id), true);
});

test("AC-U147 a split between two reads does not give a picture to other files", async (t) => {
  const lib = await openTestApi(t);
  await writeZip(join(lib.config.downloadsDir, "pack.zip"), {
    "wall.glb": makeGlb({ asset: { version: "2.0" } }),
    "wall.png": await makePng(30, 30, "blue"),
  });
  await scanAndImport(lib);
  const { id } = await lib.ctx.db
    .selectFrom("assets")
    .select("id")
    .where("kind", "=", "model")
    .executeTakeFirstOrThrow();
  const png = await makePng(30, 30, "red");
  const readingDb = await openDatabaseForReading(join(lib.config.dataDir, "satchel.sqlite"));
  assert.ok(readingDb);
  t.after(() => readingDb.destroy());
  const open = (reading: Context, cacheDir: string) =>
    createPreviewStore(lib.ctx, {
      libraryRoot: lib.config.libraryRoot,
      cacheDir,
      concurrency: 1,
      reading,
    });
  const readingCtx = createContext(readingDb, TEST_PERSON);
  // The split comes after the first read, then after the second one, until there are no more.
  let splitAfter = 1;
  for (; ; splitAfter += 1) {
    const cacheDir = join(lib.config.dataDir, `previews-${splitAfter}`);
    const shown = await shownAsset(lib.ctx, id);
    let reads = 0;
    let part: string | null = null;
    const hooked = withQueryHook(readingCtx, {
      after: async () => {
        reads += 1;
        if (reads === splitAfter) part = await splitShown(lib.ctx, id, ["wall.png"]);
      },
    });
    await open(hooked, cacheDir)
      .putCaptured(shown, png)
      .catch((error: unknown) => {
        assert.ok(error instanceof CaptureOutdatedError, String(error));
      });
    assert.equal(await open(readingCtx, cacheDir).wantsCapture(id), part !== null, `${splitAfter}`);
    if (part === null) break;
    await mergeShown(lib.ctx, id, [part]);
  }
  assert.ok(splitAfter > 2, "There was a read before the last one to split after.");
});
