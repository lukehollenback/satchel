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
