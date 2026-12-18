import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { type AddressInfo, connect, createServer } from "node:net";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { test } from "node:test";

import { sql } from "kysely";

import { archivesSchema, errorSchema, shelvesSchema } from "../src/api/contract.ts";
import { runCli } from "../src/cli.ts";
import { createContext, openDatabase } from "../src/db/database.ts";
import { describeAddress } from "../src/serve-command.ts";
import { TEST_PERSON } from "./support/library.ts";
import { TEST_INDEX } from "./support/pages.ts";
import { addPack } from "./support/searchable-packs.ts";
import { addressOf, arrive, openFolders, startServing } from "./support/serving.ts";
import { Output } from "./support/watching.ts";

const TEST_TIMEOUT = { timeout: 15_000 };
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
