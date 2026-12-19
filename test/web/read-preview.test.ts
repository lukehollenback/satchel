import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError, sendJson } from "../../web/src/api.ts";
import { connection } from "../../web/src/connection.ts";
import { readPreview } from "../../web/src/library/read-preview.ts";
import { deferred } from "../support/deferred.ts";

const refusal = (status: number, code: string) =>
  Response.json({ error: { code, message: "No." } }, { status });
const read = () => readPreview("1", 256, new AbortController().signal);

test("AC-Q6 a file that cannot be shown has no preview but a reason, and that is no failure", async (t) => {
  t.mock.method(globalThis, "fetch", async () => refusal(404, "no_preview"));
  assert.deepEqual(await read(), { blob: null, reason: "No." });
});

test("AC-U46 a preview from before the login does not open it again", async (t) => {
  const late = deferred();
  const answers = [
    late.promise.then(() => refusal(401, "login_required")),
    refusal(401, "login_required"),
    new Response(null, { status: 204 }),
    new Response("read again"),
  ];
  t.mock.method(globalThis, "fetch", async () => answers.shift());
  const slow = read();
  await assert.rejects(read(), ApiError);
  assert.notEqual(connection.get().login, "none", "The session is over.");
  await sendJson("POST", "/login", { password: "b" });
  late.resolve();
  assert.equal(await (await slow).blob?.text(), "read again");
  assert.equal(connection.get().login, "none");
});

test("AC-U104 previews without an answer give their place to the next ones", async (t) => {
  const asked: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (address: string, { signal }: { signal: AbortSignal }) => {
      asked.push(address);
      if (address.includes("/good/")) return new Response("drawn");
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  );
  const { signal } = new AbortController();
  const stuck = Array.from({ length: 4 }, (_, n) => readPreview(`bad${n}`, 256, signal, 50));
  const good = readPreview("good", 256, signal, 10_000);
  assert.equal(asked.length, 4);
  for (const { status, reason } of (await Promise.allSettled(stuck)) as PromiseRejectedResult[]) {
    assert.equal(status, "rejected");
    assert.ok(reason instanceof ApiError);
  }
  assert.equal(await (await good).blob?.text(), "drawn");
  assert.equal(
    connection.get().isOffline,
    false,
    "One slow drawing says nothing about the server.",
  );
});
