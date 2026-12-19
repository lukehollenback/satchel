import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { ApiError, readJson, sendJson } from "../../web/src/api.ts";
import { connection } from "../../web/src/connection.ts";
import { deferred } from "../support/deferred.ts";

/** Answers the next requests in this order. An error stands for a server that is not there. */
function answerWith(t: TestContext, ...answers: (Response | Error)[]): readonly Request[] {
  const asked: Request[] = [];
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    asked.push(new Request(new URL(path, "http://localhost:8480"), init));
    const answer = answers.shift();
    if (answer instanceof Response) return answer;
    throw answer ?? new Error("Nobody expected this request.");
  });
  return asked;
}

const refusal = (status: number, code: string, message = "No.") =>
  Response.json({ error: { code, message } }, { status });

async function failureOf(work: Promise<unknown>): Promise<ApiError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof ApiError, String(error));
    return error;
  }
  throw new Error("It did not fail.");
}

test("a request gives the answer, or says why not", async (t) => {
  const asked = answerWith(
    t,
    Response.json({ items: [] }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 202 }),
    refusal(409, "conflict", "The license changed."),
  );
  assert.deepEqual(await readJson("/shelves", new URLSearchParams({ query: "a&b" })), {
    items: [],
  });
  assert.equal(await sendJson("POST", "/logout", {}), undefined);
  assert.equal(await sendJson("POST", "/licenses/1/check", {}), undefined);
  const refused = await failureOf(sendJson("POST", "/licenses/1/confirm", { revision: "1" }));
  assert.deepEqual(
    [refused.status, refused.code, refused.message],
    [409, "conflict", "The license changed."],
  );
  assert.deepEqual(
    asked.map(({ method, url }) => `${method} ${url}`),
    [
      "GET http://localhost:8480/api/v1/shelves?query=a%26b",
      "POST http://localhost:8480/api/v1/logout",
      "POST http://localhost:8480/api/v1/licenses/1/check",
      "POST http://localhost:8480/api/v1/licenses/1/confirm",
    ],
  );
  assert.equal(await asked[3]?.text(), '{"revision":"1"}');
  assert.equal(asked[3]?.headers.get("content-type"), "application/json");
});

test("AC-U21 a server that is not there is told until the next answer", async (t) => {
  answerWith(
    t,
    new TypeError("fetch failed"),
    Response.json({}),
    new Response("<h1>Bad Gateway</h1>", { status: 502 }),
    refusal(404, "not_found"),
  );
  let changes = 0;
  const count = () => {
    changes += 1;
  };
  t.after(connection.subscribe(count));
  const lost = await failureOf(readJson("/activity"));
  assert.deepEqual([lost.status, lost.code], [0, "offline"]);
  assert.equal(connection.get().isOffline, true);
  await readJson("/activity");
  assert.equal(connection.get().isOffline, false);
  assert.equal((await failureOf(readJson("/activity"))).code, "offline", "A proxy answered.");
  assert.equal(connection.get().isOffline, true);
  await failureOf(readJson("/packs/1"));
  assert.equal(connection.get().isOffline, false, "A refusal is an answer too.");
  assert.equal(changes, 4);
});

test("a request that the page gave up says nothing about the server", async (t) => {
  answerWith(t, new DOMException("Aborted.", "AbortError"));
  const signal = AbortSignal.abort();
  await assert.rejects(readJson("/shelves", undefined, signal), { name: "AbortError" });
  assert.equal(connection.get().isOffline, false);
});

test("AC-U18 a session that ended asks for the password until there is one", async (t) => {
  answerWith(
    t,
    Response.json({}),
    refusal(401, "login_required"),
    refusal(401, "wrong_password"),
    new Response(null, { status: 204 }),
  );
  await readJson("/activity");
  assert.equal(connection.get().login, "none");
  await failureOf(sendJson("POST", "/licenses", {}));
  assert.equal(connection.get().login, "expired");
  await failureOf(sendJson("POST", "/login", { password: "a" }));
  assert.equal(connection.get().login, "expired");
  await sendJson("POST", "/login", { password: "b" });
  assert.equal(connection.get().login, "none");
});

/** Takes every request and never answers. With `headers`, only the rest of the answer is missing. */
function answerNever(t: TestContext, { headers = false } = {}): void {
  t.mock.method(globalThis, "fetch", (_: string, { signal }: RequestInit) => {
    const { promise, reject } = Promise.withResolvers<never>();
    signal?.addEventListener("abort", () => reject(signal.reason));
    if (!headers) return promise;
    const body = new ReadableStream({ pull: () => promise });
    return Promise.resolve(new Response(body));
  });
}

for (const headers of [false, true]) {
  const what = headers ? "never ends its answer" : "never answers";
  test(`AC-U42 a server that ${what} is one that cannot be reached`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    answerNever(t, { headers });
    const lost = failureOf(readJson("/shelves"));
    // The answer has begun by then.
    await new Promise(setImmediate);
    t.mock.timers.tick(59_999);
    await new Promise(setImmediate);
    assert.equal(connection.get().isOffline, false);
    t.mock.timers.tick(1);
    assert.deepEqual([(await lost).status, (await lost).code], [0, "offline"]);
    assert.equal(connection.get().isOffline, true);
    answerWith(t, Response.json({}));
    await readJson("/activity");
    assert.equal(connection.get().isOffline, false);
  });
}

test("AC-U42 a request that changes something may take as long as it needs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answer = deferred();
  t.mock.method(globalThis, "fetch", async (_: string, { signal }: RequestInit) => {
    assert.equal(signal, undefined);
    await answer.promise;
    return Response.json({ id: "1" });
  });
  const sent = sendJson("POST", "/licenses", {});
  t.mock.timers.tick(3_600_000);
  answer.resolve();
  assert.deepEqual(await sent, { id: "1" });
});

test("AC-U46 a refusal from before the login does not open it again", async (t) => {
  const late = deferred();
  const answers = [
    late.promise.then(() => refusal(401, "login_required")),
    refusal(401, "login_required"),
    new Response(null, { status: 204 }),
    Response.json({ items: ["read again"] }),
    refusal(401, "login_required"),
  ];
  t.mock.method(globalThis, "fetch", async () => answers.shift());
  const slow = readJson("/shelves");
  await failureOf(readJson("/activity"));
  assert.notEqual(connection.get().login, "none");
  await sendJson("POST", "/login", { password: "b" });
  late.resolve();
  assert.deepEqual(await slow, { items: ["read again"] });
  assert.equal(connection.get().login, "none");
  await failureOf(readJson("/activity"));
  assert.equal(connection.get().login, "expired", "This session ended too.");
  answers.push(new Response(null, { status: 204 }));
  await sendJson("POST", "/login", { password: "b" });
});

test("AC-U46 an answer from before the session ended does not close the login", async (t) => {
  const late = deferred();
  const answers = [
    late.promise.then(() => Response.json({})),
    refusal(401, "login_required"),
    new Response(null, { status: 204 }),
  ];
  t.mock.method(globalThis, "fetch", async () => answers.shift());
  const slow = readJson("/shelves");
  await failureOf(readJson("/activity"));
  late.resolve();
  await slow;
  assert.equal(connection.get().login, "expired");
  await sendJson("POST", "/login", { password: "b" });
  assert.equal(connection.get().login, "none");
});

test("AC-U177 a refused edit says which fields, and who has the name", async (t) => {
  const fields = { name: "Cannot be empty." };
  const taken = { id: "01JZ0000000000000000000000", name: "Stone" };
  answerWith(
    t,
    Response.json({ error: { code: "bad_request", message: "No.", fields } }, { status: 400 }),
    Response.json({ error: { code: "conflict", message: "No.", taken } }, { status: 409 }),
  );
  assert.deepEqual((await failureOf(sendJson("PATCH", "/assets/1", {}))).fields, fields);
  assert.deepEqual((await failureOf(sendJson("PATCH", "/tags/1", {}))).taken, taken);
});
