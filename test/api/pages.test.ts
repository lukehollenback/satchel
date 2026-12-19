import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readBuiltPages } from "../../src/api/pages.ts";
import { API_HOST, assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { TEST_FONT, TEST_INDEX, TEST_SCRIPT, writeTestPages } from "../support/pages.ts";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PAGE_PATHS = [
  ...["/", "/inbox", "/licenses", "/settings", "/icons", "/policies/new"],
  ...[`/packs/${ID}`, `/licenses/${ID}`, `/policies/${ID}`],
];
const POLICY =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' blob: data:; connect-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function ask({ app }: TestApi, path: string, method = "GET"): Promise<Response> {
  const headers = { host: API_HOST };
  return Promise.resolve(app.request(`http://${API_HOST}${path}`, { method, headers }));
}

function assertProtected(response: Response, name: string): void {
  const header = (key: string) => response.headers.get(key);
  assert.equal(header("content-security-policy"), POLICY, name);
  assert.equal(header("x-content-type-options"), "nosniff", name);
  assert.equal(header("referrer-policy"), "no-referrer", name);
}

test("AC-A25 an unknown path is 404 and a page path gives the app", async (t) => {
  const api = await openTestApi(t, { env: { UI_PASSWORD: "correct horse" } });
  for (const path of [...PAGE_PATHS, "/?query=a%26b&kind=icon"]) {
    const response = await ask(api, path);
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), TEST_INDEX, path);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8", path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
    assertProtected(response, path);
  }
  assert.equal((await ask(api, "/", "HEAD")).status, 200);
  for (const path of [
    "/index.html",
    "/inbox/",
    "/library",
    "/packs",
    "/packs/forest",
    `/packs/${ID}/assets`,
    `/inbox/${ID}`,
    "/assets",
    "/assets/",
    "/assets/index-00000000.js",
    "/assets/..%2findex.html",
    "/%2e%2e/package.json",
    "/..%5cpackage.json",
    "/favicon.ico",
    "/constructor",
  ]) {
    const response = await ask(api, path);
    assertProtected(response, path);
    await assertRefused(response, 404, "not_found");
  }
});

test("AC-A25 only files with a hash in their name are kept", async (t) => {
  const api = await openTestApi(t, { env: { UI_PASSWORD: "correct horse" } });
  const script = await ask(api, TEST_SCRIPT);
  assert.equal(await script.text(), "export {};");
  assert.equal(script.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(script.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assertProtected(script, TEST_SCRIPT);
  const font = await ask(api, TEST_FONT);
  assert.equal(font.headers.get("content-type"), "font/woff2", "AC-U167");
  const decoder = await ask(api, "/decoder.wasm");
  assert.equal(decoder.headers.get("content-type"), "application/wasm");
  assert.equal(decoder.headers.get("cache-control"), "no-store");
});

test("AC-A16 a page is not shown under a name that somebody else can take", async (t) => {
  const { app } = await openTestApi(t);
  for (const path of ["/", TEST_SCRIPT]) {
    const headers = { host: "evil.example.test" };
    const response = await app.request(`http://evil.example.test${path}`, { headers });
    await assertRefused(response, 421, "wrong_host");
  }
});

test("AC-A27 hidden files are left out and other unknown files ask for a new build", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-pages-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeTestPages(folder);
  await mkdir(join(folder, ".cache"));
  for (const path of [".DS_Store", "assets/.DS_Store", "._index.html", ".cache/old.js"]) {
    await writeFile(join(folder, path), "hidden");
  }
  const { files } = await readBuiltPages(folder);
  assert.deepEqual([...files.keys()].sort(), [TEST_SCRIPT, TEST_FONT, "/decoder.wasm"]);

  await writeFile(join(folder, "notes.docx"), "unknown");
  await assert.rejects(readBuiltPages(folder), (error: Error) => {
    assert.ok(error.message.includes(join(folder, "notes.docx")));
    assert.match(error.message, /npm run build/);
    return true;
  });
});
