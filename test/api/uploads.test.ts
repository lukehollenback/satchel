import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import {
  type ApiError,
  errorSchema,
  type OpenedUploadView,
  openedUploadSchema,
  uploadedFileSchema,
} from "../../src/api/contract.ts";
import { assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { withFsHook } from "../support/fs-hook.ts";
import { announce, fsError, randomText, type UploadFiles } from "../support/uploads.ts";
import { tree } from "../support/workspace.ts";

const BYTES = { "content-type": "application/octet-stream" };

async function openUpload(api: TestApi, files: UploadFiles): Promise<OpenedUploadView> {
  const response = await api.post("/uploads", { files: announce(files) });
  const answer = await response.json();
  assert.equal(response.status, 201, JSON.stringify(answer));
  return openedUploadSchema.parse(answer);
}

function put(
  api: TestApi,
  id: string,
  path: string,
  data: string,
  headers: Readonly<Record<string, string>> = {},
): Promise<Response> {
  return api.send(`/uploads/${id}/files?path=${encodeURIComponent(path)}`, {
    method: "PUT",
    headers: { ...BYTES, ...headers },
    body: new TextEncoder().encode(data),
  });
}

async function upload(api: TestApi, files: UploadFiles): Promise<string> {
  const { id } = await openUpload(api, files);
  const sent = await Promise.all(
    Object.entries(files).map(([path, data]) => put(api, id, path, data)),
  );
  assert.deepEqual(new Set(sent.map((response) => response.status)), new Set([204]));
  return id;
}

type Names = NonNullable<ApiError["error"]["names"]>;

async function refusedNames(response: Response): Promise<Names> {
  const { error } = errorSchema.parse(await response.json());
  assert.deepEqual([response.status, error.code], [409, "names_refused"], error.message);
  assert.ok(error.names);
  for (const { message } of error.names.items) assert.match(message, /^[A-Z"].*\.$/);
  return error.names;
}

test("files that are sent at once arrive with the commit and wake the scan", async (t) => {
  const api = await openTestApi(t);
  const files = { "a.zip": "archive", "a.zip.satchel.json": "{}", "forest/PNG/oak.png": "oak" };
  const id = await upload(api, files);
  assert.deepEqual(await readdir(api.config.downloadsDir), []);
  assert.equal(api.arrivals(), 0);
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.deepEqual(await tree(api.config.downloadsDir), files);
  assert.equal(api.arrivals(), 1);
  // The answer may have been lost, so it can be asked for again (AC-U111).
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.equal(api.arrivals(), 1);
  await assertRefused(await api.post(`/uploads/${id}`, {}, "DELETE"), 404, "not_found");
});

test("AC-U3 an upload that breaks off leaves nothing in downloads", async (t) => {
  const api = await openTestApi(t);
  const files = { "a.zip": "archive a", "b.zip": "archive b" };
  const { id } = await openUpload(api, files);
  assert.equal((await put(api, id, "a.zip", files["a.zip"])).status, 204);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (controller.desiredSize === 1) controller.enqueue(new TextEncoder().encode("arch"));
      controller.error(new Error("The connection is gone."));
    },
  });
  const broken = await api.app.request(
    `http://localhost:8480/api/v1/uploads/${id}/files?path=b.zip`,
    {
      method: "PUT",
      headers: { host: "localhost:8480", "sec-fetch-site": "same-origin", ...BYTES },
      body,
      duplex: "half",
    } as RequestInit,
  );
  await assertRefused(broken, 400, "bad_request", /did not arrive as a whole/);
  await assertRefused(await api.post(`/uploads/${id}/commit`), 409, "conflict", /waits for 1 file/);
  const folder = join(api.config.libraryRoot, ".satchel-tmp", "uploads");
  assert.deepEqual(await readdir(join(folder, id)), ["a.zip"], "No part of a file is kept.");

  assert.equal((await api.post(`/uploads/${id}`, {}, "DELETE")).status, 204);
  assert.deepEqual([await readdir(folder), await readdir(api.config.downloadsDir)], [[], []]);
});

test("AC-U50 a name that exists is refused and the old file is unchanged", async (t) => {
  const api = await openTestApi(t);
  const { downloadsDir } = api.config;
  await writeFile(join(downloadsDir, "Forest.ZIP"), "old");
  await writeFile(join(downloadsDir, "Cafe\u0301.zip"), "old");
  await mkdir(join(downloadsDir, "pack"));
  await writeFile(join(downloadsDir, "pack", "a.png"), "old");
  const before = await tree(downloadsDir);

  const files = {
    "forest.zip": "new",
    "new.zip": "new",
    "pack/b.png": "new",
    "Caf\u00e9.zip": "new",
  };
  const refused = await refusedNames(await api.post("/uploads", { files: announce(files) }));
  assert.deepEqual(
    refused.items.map(({ path, problem }) => [path, problem]),
    [
      ["forest.zip", "exists"],
      ["pack", "exists"],
      ["Caf\u00e9.zip", "exists"],
    ],
  );
  assert.equal(refused.more, 0);

  // One that came after the check at the start.
  const id = await upload(api, { "late.zip": "new", "other.zip": "new" });
  await writeFile(join(downloadsDir, "LATE.zip"), "old");
  const late = await refusedNames(await api.post(`/uploads/${id}/commit`));
  assert.deepEqual(
    late.items.map(({ path }) => path),
    ["late.zip"],
  );
  assert.deepEqual(await tree(downloadsDir), { ...before, "LATE.zip": "old" });
  assert.equal(api.arrivals(), 0);
  await rm(join(downloadsDir, "LATE.zip"));
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.deepEqual(await tree(downloadsDir), { ...before, "late.zip": "new", "other.zip": "new" });
});

test("AC-U51 a path that climbs out is refused", async (t) => {
  const api = await openTestApi(t);
  const bad = [
    "../a.zip",
    "pack/../../a.zip",
    "pack\\..\\..\\a.zip",
    "/etc/a.zip",
    "C:\\a.zip",
    "\\\\server\\share\\a.zip",
    "pack//a.png",
    "pack/./a.png",
    "pack/",
    ".",
    "..",
    "pack/a\u0000.png",
    "pack/\ud800.png",
    `${"a/".repeat(33)}a.png`,
    `pack/${"a".repeat(251)}`,
  ];
  for (const path of bad) {
    const names = await refusedNames(await api.post("/uploads", { files: [{ path, size: 1 }] }));
    assert.deepEqual(
      names.items.map(({ problem }) => problem),
      ["unsafe"],
      path,
    );
  }
  assert.deepEqual(await readdir(api.config.libraryRoot), ["downloads"]);
});

test("AC-U51 names that no scan would take or that collide are refused with the reason", async (t) => {
  const api = await openTestApi(t);
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ["hidden", [".a.zip"]],
    ["hidden", [".satchel-upload-01ARZ3NDEKTSV4RRFFQ69G5FAV/a.zip"]],
    ["hidden", ["a.zip.part"]],
    ["hidden", ["a.zip.satchel.original-2.json"]],
    ["hidden", ["__MACOSX/a.png"]],
    ["loose", ["readme.txt"]],
    ["loose", ["zip"]],
    ["duplicate", ["a.zip", "A.zip"]],
    ["duplicate", ["a.zip", "a.zip"]],
    ["duplicate", ["p/caf\u00e9.png", "p/cafe\u0301.png"]],
    ["duplicate", ["p/a?.png", "p/a*.png"]],
    ["duplicate", ["p/a.png", "P/b.png"]],
    ["duplicate", ["p/a", "p/a/b.png"]],
    ["duplicate", ["p/a/b.png", "p/A"]],
  ];
  for (const [problem, paths] of cases) {
    const files = paths.map((path) => ({ path, size: 1 }));
    const { items } = await refusedNames(await api.post("/uploads", { files }));
    assert.deepEqual(
      items.map((item) => [item.path, item.problem]),
      [[paths.at(-1), problem]],
      paths.join(" "),
    );
  }
  const many = Array.from({ length: 70 }, (_, n) => ({ path: `${n}.txt`, size: 1 }));
  const { items, more } = await refusedNames(await api.post("/uploads", { files: many }));
  assert.deepEqual([items.length, more], [50, 20]);
});

test("AC-U51 a name that a disk cannot hold is changed, and its sidecar follows", async (t) => {
  const api = await openTestApi(t);
  const files = {
    "con.zip": "archive",
    "con.zip.satchel.json": "{}",
    "pack./.DS_Store": "x",
    "pack./what?.png": "x",
    "pack..satchel.json": "{}",
  };
  const { id, renamed } = await openUpload(api, files);
  assert.deepEqual(Object.fromEntries(renamed.map((file) => [file.path, file.storedAs])), {
    "con.zip": "con_.zip",
    "con.zip.satchel.json": "con_.zip.satchel.json",
    "pack./.DS_Store": "pack/.DS_Store",
    "pack./what?.png": "pack/what_.png",
    "pack..satchel.json": "pack.satchel.json",
  });
  for (const [path, data] of Object.entries(files)) {
    assert.equal((await put(api, id, path, data)).status, 204, path);
  }
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.deepEqual(Object.keys(await tree(api.config.downloadsDir)).toSorted(), [
    "con_.zip",
    "con_.zip.satchel.json",
    "pack.satchel.json",
    "pack/.DS_Store",
    "pack/what_.png",
  ]);
});

test("AC-U55 a file larger than announced is refused", async (t) => {
  const api = await openTestApi(t);
  const { id } = await openUpload(api, { "a.zip": "1234" });
  const folder = join(api.config.libraryRoot, ".satchel-tmp", "uploads", id);
  // With and without a header that says so before.
  for (const headers of [{}, { "content-length": "5" }]) {
    await assertRefused(await put(api, id, "a.zip", "12345", headers), 413, "too_large", /4 bytes/);
    assert.deepEqual(await readdir(folder), []);
  }
  for (const headers of [{}, { "content-length": "3" }]) {
    const short = await put(api, id, "a.zip", "123", headers);
    await assertRefused(short, 400, "bad_request", /3 of the 4 bytes/);
    assert.deepEqual(await readdir(folder), []);
  }
  assert.equal((await put(api, id, "a.zip", "1234")).status, 204);
  // A file that came already can be replaced, and is gone when the new one is refused.
  assert.equal((await put(api, id, "a.zip", "5678")).status, 204);
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.deepEqual(await tree(api.config.downloadsDir), { "a.zip": "5678" });
});

test("AC-U55 all files together have a limit", async (t) => {
  const api = await openTestApi(t, { env: { EXTRACT_MAX_BYTES: "10" } });
  const open = (...sizes: number[]) =>
    api.post("/uploads", { files: sizes.map((size, n) => ({ path: `${n}.zip`, size })) });
  await assertRefused(await open(6, 5), 413, "too_large", /11 B\b.*10 B\b.*EXTRACT_MAX_BYTES/);
  await assertRefused(await open(Number.MAX_SAFE_INTEGER), 413, "too_large");
  assert.equal((await open(5, 5)).status, 201);
  for (const size of [-1, 1.5, 2 ** 60]) await assertRefused(await open(size), 400, "bad_request");
});

test("AC-U90 what is too large is told in GB, with what raises the limit", async (t) => {
  const api = await openTestApi(t);
  const files = [{ path: "cave-music.zip", size: 23 * 1024 ** 3 }];
  const answer = await api.post("/uploads", { files });
  const sentence = /^This has 23 GB, more than the limit of 20 GB\. EXTRACT_MAX_BYTES raises it\.$/;
  await assertRefused(answer, 413, "too_large", sentence);
});

test("AC-U90 a file that the disk cannot hold is no full disk", async (t) => {
  const api = await openTestApi(t);
  const { id } = await openUpload(api, { "a.zip": "archive" });
  const beforeOpen = async (): Promise<void> => {
    throw fsError("EFBIG");
  };
  const answer = await withFsHook({ beforeOpen }, () => put(api, id, "a.zip", "archive"));
  await assertRefused(answer, 413, "too_large", /disk/);
});

test("AC-U123 how a file ended can be asked for", async (t) => {
  const api = await openTestApi(t);
  const { id } = await openUpload(api, { "a.zip": "archive" });
  const ask = (path: string) => api.send(`/uploads/${id}/files?path=${encodeURIComponent(path)}`);
  const state = async () => uploadedFileSchema.parse(await (await ask("a.zip")).json()).state;
  assert.equal(await state(), "missing");
  await assertRefused(await put(api, id, "a.zip", "far too much"), 413, "too_large");
  await assertRefused(await ask("a.zip"), 413, "too_large");
  assert.equal((await put(api, id, "a.zip", "archive")).status, 204);
  assert.equal(await state(), "here");
  await assertRefused(await ask("b.zip"), 400, "bad_request");
  const unknown = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  await assertRefused(await api.send(`/uploads/${unknown}/files?path=a.zip`), 404, "not_found");
});

test("AC-U55 only a file of an upload may have more than 2 MiB", async (t) => {
  const api = await openTestApi(t);
  const data = randomText(2 * 1024 * 1024 + 1);
  const { id } = await openUpload(api, { "a.zip": data });
  assert.equal((await put(api, id, "a.zip", data)).status, 204);
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.deepEqual(await tree(api.config.downloadsDir), { "a.zip": data });

  const body = JSON.stringify({ files: data });
  const json = { "content-type": "application/json" };
  for (const [method, path] of [
    ["POST", "/uploads"],
    ["POST", `/uploads/${id}/commit`],
    ["DELETE", `/uploads/${id}`],
    ["POST", `/uploads/${id}/files`],
    ["PUT", `/uploads/${id}/files/x`],
    ["PUT", `/assets/${id}/preview?revision=any`],
  ] as const) {
    const response = await api.send(path, { method, headers: json, body });
    await assertRefused(response, 413, "too_large", /2 MiB/);
  }
});

test("AC-U56 a full disk during a file is told, and the file can be sent again", async (t) => {
  const api = await openTestApi(t);
  const { id } = await openUpload(api, { "a.zip": "archive", "x/b.png": "image" });
  const beforeOpen = async (path: string): Promise<void> => {
    if (path.endsWith("a.zip")) throw fsError("ENOSPC");
  };
  const full = await withFsHook({ beforeOpen }, () => put(api, id, "a.zip", "archive"));
  await assertRefused(full, 507, "disk_full");
  for (const [path, data] of [
    ["a.zip", "archive"],
    ["x/b.png", "image"],
  ] as const) {
    assert.equal((await put(api, id, path, data)).status, 204);
  }
  const before = async (call: string): Promise<void> => {
    if (call === "sync") throw fsError("ENOSPC");
  };
  const commit = await withFsHook({ before }, () => api.post(`/uploads/${id}/commit`));
  await assertRefused(commit, 507, "disk_full");
  assert.deepEqual(await readdir(api.config.downloadsDir), []);
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
});

test("what a request says about an upload is checked", async (t) => {
  const api = await openTestApi(t);
  const { id } = await openUpload(api, { "a.zip": "archive" });
  await assertRefused(await api.post("/uploads", { files: [] }), 400, "bad_request");
  await assertRefused(await api.post("/uploads", {}), 400, "bad_request");
  await assertRefused(await put(api, id, "b.zip", "archive"), 400, "bad_request", /no file/);
  const json = { "content-type": "application/json" };
  await assertRefused(await put(api, id, "a.zip", "archive", json), 415, "unsupported_type");
  const unnamed = await api.send(`/uploads/${id}/files`, { method: "PUT", headers: BYTES });
  await assertRefused(unnamed, 400, "bad_request");
  await assertRefused(await put(api, "nothing", "a.zip", "archive"), 400, "bad_request");
  const unknown = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  await assertRefused(await put(api, unknown, "a.zip", "archive"), 404, "not_found");
});

test("an empty file inside a folder arrives", async (t) => {
  const api = await openTestApi(t);
  const { id } = await openUpload(api, { "pack/empty.txt": "", "pack/a.png": "a" });
  const request = { method: "PUT", headers: BYTES };
  const empty = await api.send(`/uploads/${id}/files?path=pack%2Fempty.txt`, request);
  assert.equal(empty.status, 204);
  assert.equal((await put(api, id, "pack/a.png", "a")).status, 204);
  assert.equal((await api.post(`/uploads/${id}/commit`)).status, 204);
  assert.deepEqual(await tree(api.config.downloadsDir), {
    "pack/empty.txt": "",
    "pack/a.png": "a",
  });
});

test("a library without a downloads folder takes no upload and gets none", async (t) => {
  const api = await openTestApi(t);
  await rm(api.config.libraryRoot, { recursive: true });
  const files = announce({ "a.zip": "archive" });
  await assertRefused(await api.post("/uploads", { files }), 409, "conflict", /LIBRARY_ROOT/);
  await assert.rejects(readdir(api.config.libraryRoot), { code: "ENOENT" });
});

test("only 50 uploads can be open", async (t) => {
  const api = await openTestApi(t);
  const open = () => api.post("/uploads", { files: [{ path: "a.zip", size: 1 }] });
  const first = openedUploadSchema.parse(await (await open()).json());
  for (let n = 1; n < 50; n += 1) assert.equal((await open()).status, 201);
  await assertRefused(await open(), 409, "conflict");
  assert.equal((await api.post(`/uploads/${first.id}`, {}, "DELETE")).status, 204);
  assert.equal((await open()).status, 201);
});
