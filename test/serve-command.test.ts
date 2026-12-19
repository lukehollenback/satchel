import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { EventEmitter, once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { type ClientRequest, type IncomingMessage, request, type Server } from "node:http";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { json, text } from "node:stream/consumers";
import { type TestContext, test } from "node:test";
import { setImmediate as nextTurn, setTimeout as wait } from "node:timers/promises";

import { sql } from "kysely";

import {
  archivesSchema,
  errorSchema,
  openedUploadSchema,
  shelvesSchema,
} from "../src/api/contract.ts";
import { runCli } from "../src/cli.ts";
import { createContext, inTransaction, openDatabase } from "../src/db/database.ts";
import { getPack } from "../src/query/pack-details.ts";
import { describeAddress, type ServeOptions } from "../src/serve-command.ts";
import type { FolderWatcher } from "../src/watcher.ts";
import { writeZip } from "./support/archives.ts";
import { TEST_PERSON } from "./support/library.ts";
import { TEST_INDEX } from "./support/pages.ts";
import { addPack } from "./support/searchable-packs.ts";
import { addressOf, arrive, openFolders, startServing } from "./support/serving.ts";
import { randomText } from "./support/uploads.ts";
import { Output } from "./support/watching.ts";

/**
 * Only ends what hangs. The machines of GitHub were seen to stand still for 15 seconds. It is less
 * than the minute after which Satchel itself gives up a request, so no test passes by that.
 */
const TEST_TIMEOUT = { timeout: 45_000 };
const JSON_TYPE = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

test("AC-A22 serve imports what arrives and answers at its address", TEST_TIMEOUT, async (t) => {
  const { root, output, signals, done } = await startServing(t);
  const address = await addressOf(output);
  await arrive(root, "forest.zip", { "forest.dat": "a" });
  await output.waitFor(/^Imported → forest\.zip/);
  const shelves = await (await fetch(`${address}/api/v1/shelves`)).json();
  assert.deepEqual(
    shelvesSchema.parse(shelves).items.map((shelf) => shelf.name),
    ["Forest"],
  );
  assert.equal(await (await fetch(address)).text(), TEST_INDEX);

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
  await arrive(root, "forest.zip", { "forest.dat": "a" });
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
    assert.match(String(response.headers["content-security-policy"]), /default-src 'self'/);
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
  login: Readonly<Record<string, string>> = {},
): Promise<{ readonly id: string; readonly sending: ClientRequest }> {
  const body = JSON.stringify({ files: [{ path, size }] });
  const opened = await fetch(`${address}/api/v1/uploads`, {
    method: "POST",
    headers: { ...JSON_TYPE, ...login },
    body,
  });
  const { id } = openedUploadSchema.parse(await opened.json());
  const headers = { ...JSON_TYPE, ...login, "content-type": "application/octet-stream" };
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

test("AC-U55 a refusal is told while the file is still being sent", TEST_TIMEOUT, async (t) => {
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

test("AC-U57 a stop ends a file that is arriving and drops the upload", TEST_TIMEOUT, async (t) => {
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

test("AC-U58 only a file may take long to arrive", TEST_TIMEOUT, async (t) => {
  const { output } = await startServing(t, { UI_PASSWORD: "correct horse" }, { arrivalMs: 1000 });
  const address = await addressOf(output);
  const { hostname, port } = new URL(address);
  const credentials = { method: "POST", headers: JSON_TYPE, body: '{"password":"correct horse"}' };
  const loggedIn = await fetch(`${address}/api/v1/login`, credentials);
  const cookie = loggedIn.headers.get("set-cookie")?.split(";")[0] ?? "";
  const data = Buffer.from("archive");
  const { sending } = await startUpload(address, "a.zip", data.length, { cookie });
  const answer = once(sending, "response");
  sending.write(data.subarray(0, 4));

  // Both start after the file did, so the file has taken longer when they are ended.
  const bodies = ["Content-Length: 100\r\n\r\n{", "Transfer-Encoding: chunked\r\n\r\n1\r\n{\r\n"];
  const ended = bodies.map(async (body) => {
    const socket = connect(Number(port), hostname);
    t.after(() => void socket.destroy());
    const head =
      "POST /api/v1/login HTTP/1.1\r\nHost: localhost\r\nSec-Fetch-Site: same-origin\r\n";
    socket.write(`${head}Content-Type: application/json\r\n${body}`);
    return text(socket);
  });
  for (const said of await Promise.all(ended)) assert.match(said, /^HTTP\/1\.1 408 /);

  sending.end(data.subarray(4));
  const [response] = (await answer) as [IncomingMessage];
  response.resume();
  assert.equal(response.statusCode, 204);
  assert.equal(output.matching(/^Request failed/).length, 0, "It is no fault of Satchel.");
});

test(
  "AC-D12 no limit of the server ends an edit that waits for another one",
  TEST_TIMEOUT,
  async (t) => {
    const arrivalMs = 1000;
    const { ctx, output } = await startServing(t, {}, { arrivalMs });
    const packId = await addPack(ctx, "Forest", [{ name: "Oak" }]);
    const { editRevision: revision } = await getPack(ctx, packId);
    const address = await addressOf(output);
    const [held, isHeld] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    t.after(() => held.resolve());
    const change = inTransaction(ctx, async () => {
      isHeld.resolve();
      await held.promise;
    });
    await isHeld.promise;
    let isAnswered = false;
    const edit = fetch(`${address}/api/v1/packs/${packId}`, {
      method: "PATCH",
      headers: JSON_TYPE,
      body: JSON.stringify({ revision, fields: { name: "Wood" } }),
    }).finally(() => {
      isAnswered = true;
    });
    await wait(arrivalMs * 1.5);
    assert.equal(isAnswered, false);
    // Whoever only reads does not wait.
    assert.equal((await fetch(`${address}/api/v1/packs/${packId}`)).status, 200);
    held.resolve();
    assert.equal((await edit).status, 200);
    await change;
    assert.equal((await getPack(ctx, packId)).name, "Wood");
  },
);

/** Waits for the end of a connection, which the system may tell as an error. `once` would reject. */
function closeOf(socket: Socket): Promise<void> {
  socket.on("error", () => {});
  return new Promise((done) => void socket.once("close", () => done()));
}

const NO_UPLOAD = "/uploads/01ARZ3NDEKTSV4RRFFQ69G5FAV/files?path=a.zip";
const ENDLESS = `Content-Length: ${2 ** 40}\r\n\r\n`;
const CHUNKED = "Transfer-Encoding: chunked\r\n\r\n";
const NAMED = "Host: localhost\r\n";
/** Requests that are refused before Satchel sees them. Each has the bytes that never end. */
const MALFORMED: readonly (readonly [head: string, status: number, more: string])[] = [
  [`POST /api/v1/login HTTP/1.1\r\nHost: a/b\r\n${ENDLESS}`, 400, "x"],
  [`PUT /api/v1${NO_UPLOAD} HTTP/1.1\r\nHost: a/b\r\n${ENDLESS}`, 400, "x"],
  [`POST /api/v1/login HTTP/1.1\r\nHost:\r\n${ENDLESS}`, 400, "x"],
  [`POST /api/v1/login HTTP/1.1\r\n${ENDLESS}`, 400, "x"],
  [`POST /a\\b HTTP/1.1\r\n${NAMED}${ENDLESS}`, 400, "x"],
  [`POST /%2e%2e/a HTTP/1.1\r\n${NAMED}${ENDLESS}`, 400, "x"],
  [`OPTIONS * HTTP/1.1\r\n${NAMED}${ENDLESS}`, 400, "x"],
  [`NOTHING\r\n${ENDLESS}`, 400, "x"],
  [`POST / HTTP/1.1\r\n${NAMED}Expect: wonders\r\n${ENDLESS}`, 417, "x"],
  [`POST / HTTP/1.1\r\nHost: a/b\r\n${CHUNKED}`, 400, "1\r\nx\r\n"],
  [`POST / HTTP/1.1\r\nHost: a/b\r\n${CHUNKED}0\r\nTrailer: `, 400, "x"],
  [`POST / HTTP/1.1\r\n${NAMED}${CHUNKED}nonsense\r\n`, 400, "x"],
];

test("AC-U58 a malformed request that never ends is ended too", TEST_TIMEOUT, async (t) => {
  const { output } = await startServing(t, { UI_PASSWORD: "correct horse" }, { arrivalMs: 500 });
  const { hostname, port } = new URL(await addressOf(output));
  const ended = MALFORMED.map(async ([head, , more]) => {
    const socket = connect(Number(port), hostname);
    let heard = "";
    socket.setEncoding("latin1").on("data", (data) => {
      heard += data;
    });
    const closed = closeOf(socket);
    socket.write(head);
    // It goes on, because Node itself ends one that is silent.
    const sending = setInterval(() => socket.write(more), 20);
    t.after(() => {
      clearInterval(sending);
      socket.destroy();
    });
    await closed;
    return heard;
  });
  for (const [n, heard] of (await Promise.all(ended)).entries()) {
    const [head, status] = MALFORMED[n] ?? [];
    assert.ok(heard.startsWith(`HTTP/1.1 ${status} `), `${head} → ${heard}`);
  }
  assert.equal(output.matching(/^Request failed/).length, 0, "It is no fault of Satchel.");
});

/** Sends a request over a connection of its own, of which the test decides every byte. */
async function startBody(
  t: TestContext,
  address: string,
  [method, path, type]: readonly [string, string, string],
  length: number,
): Promise<{ readonly socket: Socket; readonly waitFor: (said: RegExp) => Promise<void> }> {
  const { hostname, port } = new URL(address);
  const socket = connect(Number(port), hostname);
  t.after(() => void socket.destroy());
  let heard = "";
  socket.setEncoding("latin1").on("data", (data) => {
    heard += data;
  });
  await once(socket, "connect");
  const site = "Host: localhost\r\nSec-Fetch-Site: same-origin";
  const body = `Content-Type: ${type}\r\nContent-Length: ${length}`;
  socket.write(`${method} /api/v1${path} HTTP/1.1\r\n${site}\r\n${body}\r\n\r\n`);
  const waitFor = async (said: RegExp): Promise<void> => {
    while (!said.test(heard)) await once(socket, "data");
    heard = "";
  };
  return { socket, waitFor };
}

const EARLY = [
  [["POST", "/uploads", "application/json"], 413],
  [["PUT", NO_UPLOAD, "application/octet-stream"], 404],
] as const;

test(
  "AC-U119 the rest of a refused body is read and not kept, and its connection goes on",
  TEST_TIMEOUT,
  async (t) => {
    const { output } = await startServing(t);
    const address = await addressOf(output);
    const part = Buffer.alloc(1024 * 1024);
    const parts = 300;
    for (const [request, status] of EARLY) {
      const { socket, waitFor } = await startBody(t, address, request, parts * part.length);
      socket.write(part);
      await waitFor(new RegExp(`^HTTP/1\\.1 ${status} `));
      let most = 0;
      const before = process.memoryUsage().arrayBuffers;
      for (let sent = 1; sent < parts; sent += 1) {
        if (!socket.write(part)) await once(socket, "drain");
        most = Math.max(most, process.memoryUsage().arrayBuffers - before);
      }
      assert.ok(most < (parts / 2) * part.length, `${most} bytes were kept.`);
      // Nothing of the body is left in the connection, so closing it would lose no answer.
      socket.write("GET /api/v1/session HTTP/1.1\r\nHost: localhost\r\n\r\n");
      await waitFor(/^HTTP\/1\.1 200 /);
    }
  },
);

test(
  "AC-U119 the rest of a file that is refused in the middle is read too",
  TEST_TIMEOUT,
  async (t) => {
    const { output } = await startServing(t);
    const address = await addressOf(output);
    const opened = await fetch(`${address}/api/v1/uploads`, {
      method: "POST",
      headers: JSON_TYPE,
      body: JSON.stringify({ files: [{ path: "a.zip", size: 4 }] }),
    });
    const { id } = (await opened.json()) as { id: string };
    const { hostname, port } = new URL(address);
    const socket = connect(Number(port), hostname);
    t.after(() => void socket.destroy());
    let heard = "";
    socket.setEncoding("latin1").on("data", (data) => {
      heard += data;
    });
    // Nothing says how long it is, so only its bytes tell that it is larger than announced.
    const type = "Content-Type: application/octet-stream\r\nSec-Fetch-Site: same-origin\r\n";
    socket.write(
      `PUT /api/v1/uploads/${id}/files?path=a.zip HTTP/1.1\r\n${NAMED}${type}${CHUNKED}`,
    );
    const size = 1024 * 1024;
    const part = `${size.toString(16)}\r\n${"x".repeat(size)}\r\n`;
    for (let sent = 0; sent < 50; sent += 1) {
      if (!socket.write(part)) await once(socket, "drain");
    }
    socket.write(`0\r\n\r\nGET /api/v1/session HTTP/1.1\r\n${NAMED}\r\n`);
    while (!heard.includes("uploadLimits")) await once(socket, "data");
    assert.match(heard, /^HTTP\/1\.1 413 .*HTTP\/1\.1 200 /s);
  },
);

test("AC-U119 a refused file that never ends is not read for ever", TEST_TIMEOUT, async (t) => {
  const { output } = await startServing(t, {}, { restMs: 300 });
  const [[request]] = [EARLY[1]];
  const { socket, waitFor } = await startBody(t, await addressOf(output), request, 2 ** 40);
  const closed = closeOf(socket);
  socket.write("a part");
  await waitFor(/^HTTP\/1\.1 404 /);
  // It goes on, because Node itself ends one that is silent.
  const sending = setInterval(() => socket.write("a part"), 20);
  t.after(() => clearInterval(sending));
  await closed;
});

test("a body that is refused early does not keep the program running", TEST_TIMEOUT, async (t) => {
  const { output } = await startServing(t);
  const address = await addressOf(output);
  const body = "x".repeat(3 * 1024 * 1024);
  const refuse = async (): Promise<void> => {
    const answer = await fetch(`${address}/api/v1/uploads`, {
      method: "POST",
      headers: JSON_TYPE,
      body,
    });
    await answer.text();
    assert.equal(answer.status, 413);
  };
  // Only those that would hold up the end of the program are listed.
  const countTimers = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  await refuse();
  const before = countTimers();
  for (let tries = 0; tries < 10; tries += 1) await refuse();
  assert.ok(countTimers() - before < 5, "Each request left a timer.");
});

test(
  "a request may take as long as it needs for Node, but not its headers",
  TEST_TIMEOUT,
  async (t) => {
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
  },
);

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
  const { env, database, pagesDir } = await openFolders(t, async () => {
    process.emit("SIGINT");
    await done;
  });
  const db = await openDatabase(database);
  await addPack(createContext(db, TEST_PERSON), "Castle", [{ name: "Wall" }]);
  // As a version of Satchel with other rules for the index left it.
  await sql`PRAGMA user_version = 1`.execute(db);
  await db.destroy();

  const output = new Output();
  done = runCli(["serve"], env, (text) => output.line(text.trimEnd()), { pagesDir });
  const address = await addressOf(output);
  assert.match(output.lines[0] ?? "", /^Building the search index/);
  const shelves = await (await fetch(`${address}/api/v1/shelves?query=wall`)).json();
  assert.equal(shelvesSchema.parse(shelves).items.length, 1);
  process.emit("SIGINT");
  assert.equal(await done, 0);

  const again = new Output();
  done = runCli(["serve"], env, (text) => again.line(text.trimEnd()), { pagesDir });
  await addressOf(again);
  assert.equal(again.matching(/^Building/).length, 0);
});

test("AC-A26 serve without built pages names npm run build", TEST_TIMEOUT, async (t) => {
  let done: Promise<number> | null = null;
  const { root, env } = await openFolders(t, async () => {
    // Ends a server that should not have started.
    process.emit("SIGINT");
    await done;
  });
  const output = new Output();
  const pagesDir = join(root, "not-built");
  const serve = () => {
    done = runCli(["serve"], env, (text) => output.line(text.trimEnd()), { pagesDir });
    return done;
  };
  assert.equal(await serve(), 1);
  assert.match(output.lines.join(), /^The pages are not built\..*npm run build/);
  // A build that was stopped halfway is none either.
  await mkdir(pagesDir);
  assert.equal(await serve(), 1);
  assert.equal(output.matching(/npm run build/).length, 2);
  assert.deepEqual(await readdir(env.DATA_DIR ?? ""), [], "It touched nothing.");
});
