import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { ApiError, readJson, sendJson } from "../../web/src/api.ts";
import { connection } from "../../web/src/connection.ts";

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
    refusal(409, "conflict", "The license changed."),
  );
  assert.deepEqual(await readJson("/shelves", new URLSearchParams({ query: "a&b" })), {
    items: [],
  });
  assert.equal(await sendJson("POST", "/logout", {}), undefined);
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
      "POST http://localhost:8480/api/v1/licenses/1/confirm",
    ],
  );
  assert.equal(await asked[2]?.text(), '{"revision":"1"}');
  assert.equal(asked[2]?.headers.get("content-type"), "application/json");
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
