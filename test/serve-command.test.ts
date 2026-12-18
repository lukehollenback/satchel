import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { type ClientRequest, type IncomingMessage, request, type Server } from "node:http";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import { sql } from "kysely";

import {
  archivesSchema,
  errorSchema,
  openedUploadSchema,
  shelvesSchema,
} from "../src/api/contract.ts";
import { runCli } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import type { Context } from "../src/context.ts";
import { createContext, openDatabase, openDatabaseForReading } from "../src/db/database.ts";
import { describeAddress, type ServeOptions, serveCommand } from "../src/serve-command.ts";
import type { FolderWatcher } from "../src/watcher.ts";
import { writeZip } from "./support/archives.ts";
import { TEST_PERSON } from "./support/library.ts";
import { addPack } from "./support/searchable-packs.ts";
import { randomText } from "./support/uploads.ts";
import { FakeSignals, Output } from "./support/watching.ts";

const TEST_TIMEOUT = { timeout: 15_000 };
const FAST: ServeOptions = { settleMs: 0, debounceMs: 250, rescanMs: 60_000, retryMs: 10 };
const JSON_TYPE = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

interface Folders {
  readonly root: string;
  readonly env: Record<string, string>;
  readonly database: string;
}

/** A library folder for one test. `release` runs before it is removed. */
async function openFolders(t: TestContext, release: () => Promise<void>): Promise<Folders> {
  const root = await mkdtemp(join(tmpdir(), "satchel-serve-"));
  t.after(async () => {
    await release();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const env = {
    LIBRARY_ROOT: join(root, "library"),
    DATA_DIR: join(root, "data"),
    BIND: "127.0.0.1:0",
  };
  await mkdir(join(root, "library", "downloads"), { recursive: true });
  await mkdir(join(root, "data"));
  return { root, env, database: join(root, "data", "satchel.sqlite") };
}

interface Serving {
  readonly root: string;
  readonly ctx: Context;
  readonly output: Output;
  readonly signals: FakeSignals;
  readonly done: Promise<number>;
}

/** Starts the command on a new library. It ends in `t.after()`, also when the test times out. */
async function startServing(
  t: TestContext,
  env: Record<string, string> = {},
  options: Partial<ServeOptions> = {},
): Promise<Serving> {
  const closing: (() => Promise<unknown>)[] = [];
  const folders = await openFolders(t, async () => {
    for (const close of closing.toReversed()) await close();
  });
  const config = loadConfig({ ...folders.env, ...env });
  const db = await openDatabase(folders.database);
  closing.push(() => db.destroy());
  const readingDb = await openDatabaseForReading(folders.database);
  assert.ok(readingDb);
  closing.push(() => readingDb.destroy());
  const [ctx, reading] = [createContext(db, TEST_PERSON), createContext(readingDb, TEST_PERSON)];
  const [output, signals] = [new Output(), new FakeSignals()];
  const done = serveCommand(
    { ctx, reading, config, line: output.line, readPage: null },
    { ...FAST, ...options, signals },
  );
  closing.push(async () => {
    signals.send();
    await done;
  });
  return { root: folders.root, ctx, output, signals, done };
}

/** The address that the command printed. */
async function addressOf(output: Output): Promise<string> {
  await output.waitFor(/^Satchel is at /);
  return output.matching(/^Satchel is at /)[0]?.replace("Satchel is at ", "") ?? "";
}

async function arrive(root: string, name: string, content: string): Promise<void> {
  const staging = join(root, name);
  await writeZip(staging, { [`${name}.dat`]: content });
  await rename(staging, join(root, "library", "downloads", name));
}

test("AC-A22 serve imports what arrives and answers at its address", TEST_TIMEOUT, async (t) => {
  const { root, output, signals, done } = await startServing(t);
  const address = await addressOf(output);
  await arrive(root, "forest.zip", "a");
  await output.waitFor(/^Imported → forest\.zip/);
  const shelves = await (await fetch(`${address}/api/v1/shelves`)).json();
  assert.deepEqual(
    shelvesSchema.parse(shelves).items.map((shelf) => shelf.name),
    ["Forest"],
  );
  assert.equal((await fetch(address)).status, 404, "The pages come later.");

  // What a person decides in the browser is done by the same runner.
  await writeFile(join(root, "library", "downloads", "broken.zip"), "not a zip");
  await output.waitFor(/^Failed → \S+ broken\.zip/);
  const { items } = archivesSchema.parse(await (await fetch(`${address}/api/v1/archives`)).json());
  const id = items.find((row) => row.state === "failed")?.id;
  const retry = { method: "POST", headers: JSON_TYPE, body: "{}" };
  assert.equal((await fetch(`${address}/api/v1/archives/${id}/retry`, retry)).status, 204);
  await output.waitForCount(/^Failed → \S+ broken\.zip/, 2);

  assert.ok(signals.send());
  assert.equal(await done, 0);
  await assert.rejects(fetch(address));
});

test("AC-A22 a port that is taken imports nothing and names BIND", TEST_TIMEOUT, async (t) => {
  const other = createServer().listen(0, "127.0.0.1");
  t.after(() => void other.close());
  await once(other, "listening");
  const { port } = other.address() as AddressInfo;
  const { root, ctx, output, done } = await startServing(t, { BIND: `127.0.0.1:${port}` });
  await arrive(root, "forest.zip", "a");
  assert.equal(await done, 1);
  assert.equal(output.matching(/another program uses it already.*BIND/).length, 1);
  assert.equal(output.matching(/^(Watching|Satchel is at)/).length, 0);
  assert.deepEqual(await ctx.db.selectFrom("archives").select("id").execute(), []);
});

test("AC-A16 AC-A23 the guard sees the real host and address", TEST_TIMEOUT, async (t) => {
  const { output } = await startServing(t, { UI_PASSWORD: "correct horse" });
  const address = await addressOf(output);
  const rebound = request(`${address}/api/v1/shelves`, { headers: { host: "evil.example.test" } });
  rebound.end();
  const [answer] = await once(rebound, "response");
  answer.resume();
  assert.equal(answer.statusCode, 421);
  for (const host of ["two words", "localhost:port", "[::1", "user@localhost"]) {
    const malformed = request(`${address}/api/v1/shelves`, { headers: { host } });
    malformed.end();
    const [response] = (await once(malformed, "response")) as [IncomingMessage];
    const { error } = errorSchema.parse(await json(response));
    assert.deepEqual([response.statusCode, error.code], [400, "bad_request"], host);
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["cross-origin-resource-policy"], "same-origin");
  }

  const logIn = (password: string) =>
    fetch(`${address}/api/v1/login`, {
      method: "POST",
      headers: JSON_TYPE,
      body: JSON.stringify({ password }),
    });
  const right = await logIn("correct horse");
  assert.equal(right.status, 204);
  const cookie = right.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.equal((await fetch(`${address}/api/v1/shelves`, { headers: { cookie } })).status, 200);
  assert.equal((await fetch(`${address}/api/v1/shelves`)).status, 401);
  const tries = [];
  for (let n = 0; n < 6; n += 1) tries.push((await logIn("wrong")).status);
  assert.deepEqual(tries, [401, 401, 401, 401, 401, 429]);
});

test("a stop does not wait for a browser that never finishes", TEST_TIMEOUT, async (t) => {
  const { output, signals, done } = await startServing(t, {}, { graceMs: 50 });
  const { hostname, port } = new URL(await addressOf(output));
  const socket = connect(Number(port), hostname);
  t.after(() => void socket.destroy());
  // The server can end the connection with a reset.
  socket.on("error", () => {});
  await once(socket, "connect");
  const head = "POST /api/v1/logout HTTP/1.1\r\nHost: localhost\r\nSec-Fetch-Site: same-origin\r\n";
  socket.write(`${head}Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
  // An answer on another connection shows that the server had time to read that.
  await fetch(`http://${hostname}:${port}/api/v1/session`);
  signals.send();
  assert.equal(await done, 0);
});

/** Announces one file and starts to send it. The caller writes the body. */
async function startUpload(
  address: string,
  path: string,
  size: number,
): Promise<{ readonly id: string; readonly sending: ClientRequest }> {
  const body = JSON.stringify({ files: [{ path, size }] });
  const opened = await fetch(`${address}/api/v1/uploads`, {
    method: "POST",
    headers: JSON_TYPE,
    body,
  });
  const { id } = openedUploadSchema.parse(await opened.json());
  const headers = { ...JSON_TYPE, "content-type": "application/octet-stream" };
  const url = `${address}/api/v1/uploads/${id}/files?path=${encodeURIComponent(path)}`;
  const sending = request(url, { method: "PUT", headers: { ...headers, "content-length": size } });
  return { id, sending };
}

/** Resolves once the part of a file that was sent is on the disk. */
async function waitForPart(folder: string): Promise<void> {
  while ((await readdir(folder).catch(() => [])).length === 0) await nextTurn();
}

test("AC-U3 a browser that goes away leaves no part of a file", TEST_TIMEOUT, async (t) => {
  const { root, output } = await startServing(t);
  const address = await addressOf(output);
  const zip = join(root, "big.zip");
  // More than other requests may have, so it also shows that a file has no such limit.
  await writeZip(zip, { "big.dat": { data: randomText(3 * 1024 * 1024), store: true } });
  const data = await readFile(zip);
  const { id, sending } = await startUpload(address, "big.zip", data.length);
  const folder = join(root, "library", ".satchel-tmp", "uploads", id);
  sending.on("error", () => {});
  sending.write(data.subarray(0, 1024 * 1024));
  await waitForPart(folder);
  sending.destroy();
  while ((await readdir(folder)).length > 0) await nextTurn();
  assert.deepEqual(await readdir(join(root, "library", "downloads")), []);
  assert.equal(output.matching(/^Request failed/).length, 0, "It is no fault of Satchel.");

  // Only this file is sent again.
  const again = await fetch(`${address}/api/v1/uploads/${id}/files?path=big.zip`, {
    method: "PUT",
    headers: { ...JSON_TYPE, "content-type": "application/octet-stream" },
    body: data,
  });
  assert.equal(again.status, 204);
  const commit = { method: "POST", headers: JSON_TYPE, body: "{}" };
  assert.equal((await fetch(`${address}/api/v1/uploads/${id}/commit`, commit)).status, 204);
  await output.waitFor(/^Imported → big\.zip/);
});

test("AC-U25 a refusal is told while the file is still being sent", TEST_TIMEOUT, async (t) => {
  const { output } = await startServing(t);
  const { sending } = await startUpload(await addressOf(output), "a.zip", 10);
  sending.setHeader("content-length", 5 * 1024 * 1024);
  sending.on("error", () => {});
  sending.write(randomText(64 * 1024));
  const [response] = (await once(sending, "response")) as [IncomingMessage];
  const { error } = errorSchema.parse(await json(response));
  assert.deepEqual([response.statusCode, error.code], [413, "too_large"]);
  sending.destroy();
});

test("AC-U27 a stop ends a file that is arriving and drops the upload", TEST_TIMEOUT, async (t) => {
  const { root, output, signals, done } = await startServing(t, {}, { graceMs: 50 });
  const { id, sending } = await startUpload(await addressOf(output), "a.zip", 1024);
  sending.on("error", () => {});
  sending.write("arch");
  const uploads = join(root, "library", ".satchel-tmp", "uploads");
  await waitForPart(join(uploads, id));
  signals.send();
  assert.equal(await done, 0);
  assert.deepEqual(await readdir(uploads), []);
  assert.deepEqual(await readdir(join(root, "library", "downloads")), []);
  assert.equal(output.matching(/^Request failed/).length, 0);
});

test("a commit is scanned where the system tells of no change", TEST_TIMEOUT, async (t) => {
  const silent = new EventEmitter();
  const watchFolder: ServeOptions["watchFolder"] = () =>
    Object.assign(silent, { close: async () => {} }) as unknown as FolderWatcher;
  const { root, output } = await startServing(t, {}, { watchFolder });
  const address = await addressOf(output);
  // Nothing scans by itself after the second scan. The first one ends before its file is told, so
  // only the second one can find the second file.
  await writeFile(join(root, "library", "downloads", "one.txt"), "x");
  while (silent.listenerCount("ready") === 0) await nextTurn();
  silent.emit("ready");
  await output.waitFor(/^Loose file, not imported → one\.txt/);
  await writeFile(join(root, "library", "downloads", "two.txt"), "x");
  await output.waitFor(/^Loose file, not imported → two\.txt/);
  const zip = join(root, "a.zip");
  await writeZip(zip, { "a.dat": "a" });
  const data = await readFile(zip);
  const { id, sending } = await startUpload(address, "a.zip", data.length);
  sending.end(data);
  const [response] = (await once(sending, "response")) as [IncomingMessage];
  response.resume();
  assert.equal(response.statusCode, 204);
  const commit = { method: "POST", headers: JSON_TYPE, body: "{}" };
  assert.equal((await fetch(`${address}/api/v1/uploads/${id}/commit`, commit)).status, 204);
  await output.waitFor(/^Imported → a\.zip/);
});

test("a request may take as long as it needs, but not its headers", TEST_TIMEOUT, async (t) => {
  const servers = new Set<Server>();
  const onRequest = (message: unknown): void => {
    servers.add((message as { server: Server }).server);
  };
  subscribe("http.server.request.start", onRequest);
  t.after(() => void unsubscribe("http.server.request.start", onRequest));
  const { output } = await startServing(t);
  await fetch(await addressOf(output));
  const [server] = servers;
  assert.deepEqual([server?.requestTimeout, server?.headersTimeout], [0, 60_000]);
});

test("an unexpected error is printed with its cause", TEST_TIMEOUT, async (t) => {
  const { ctx, output } = await startServing(t);
  const address = await addressOf(output);
  await ctx.db.schema.dropTable("license_terms").execute();
  assert.equal((await fetch(`${address}/api/v1/licenses`)).status, 500);
  assert.equal(output.matching(/^Request failed → GET \/api\/v1\/licenses$/).length, 1);
  assert.ok(output.matching(/no such table: license_terms/).length > 0);
});

test("serve says who can reach it without a password", () => {
  const describe = (address: string, uiPassword: string | null = null) =>
    describeAddress({ address, port: 8480 }, { uiPassword });
  assert.deepEqual(describe("127.0.0.1"), ["Satchel is at http://127.0.0.1:8480"]);
  assert.deepEqual(describe("::1"), ["Satchel is at http://[::1]:8480"]);
  for (const address of ["0.0.0.0", "::", "192.168.1.20", "fd00::20"]) {
    assert.match(describe(address)[1] ?? "", /UI_PASSWORD/, address);
    assert.equal(describe(address, "secret").length, 1, address);
  }
  assert.equal(describe("0.0.0.0")[0], "Satchel is at http://localhost:8480");
});

test("AC-A22 the program says that it builds the index first", TEST_TIMEOUT, async (t) => {
  let done: Promise<number> | null = null;
  const { env, database } = await openFolders(t, async () => {
    process.emit("SIGINT");
    await done;
  });
  const db = await openDatabase(database);
  await addPack(createContext(db, TEST_PERSON), "Castle", [{ name: "Wall" }]);
  // As a version of Satchel with other rules for the index left it.
  await sql`PRAGMA user_version = 1`.execute(db);
  await db.destroy();

  const output = new Output();
  done = runCli(["serve"], env, (text) => output.line(text.trimEnd()));
  const address = await addressOf(output);
  assert.match(output.lines[0] ?? "", /^Building the search index/);
  const shelves = await (await fetch(`${address}/api/v1/shelves?query=wall`)).json();
  assert.equal(shelvesSchema.parse(shelves).items.length, 1);
  process.emit("SIGINT");
  assert.equal(await done, 0);

  const again = new Output();
  done = runCli(["serve"], env, (text) => again.line(text.trimEnd()));
  await addressOf(again);
  assert.equal(again.matching(/^Building/).length, 0);
});
