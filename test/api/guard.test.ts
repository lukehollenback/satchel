import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { API_HOST, assertRefused, openTestApi, type TestApi } from "../support/api.ts";
import { licenseIdOf } from "../support/licenses.ts";

const UPLOAD_LIMITS = { bytes: 20 * 1024 ** 3, files: 50_000, listBytes: 2 * 1024 * 1024 };
const JSON_TYPE = { "content-type": "application/json" };

/** Sends a request with exactly these headers, unlike `send`, which adds those of the page. */
function raw(
  { app }: TestApi,
  path: string,
  { method = "GET", ...rest }: { method?: string; headers: Record<string, string>; body?: string },
): Promise<Response> {
  return Promise.resolve(
    app.request(
      `http://${API_HOST}${path}`,
      { method, ...rest },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    ),
  );
}

/** Every route of the app that is not for reading, with its parameters filled in. */
function changingRoutes({ app }: TestApi): readonly { method: string; path: string }[] {
  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  return app.routes
    .filter(({ method }) => !["GET", "HEAD", "ALL"].includes(method))
    .map(({ method, path }) => ({ method, path: path.replace(/:\w+(\{[^}]*\})?/g, id) }));
}

test("AC-A16 only names that nobody else can take are answered", async (t) => {
  const api = await openTestApi(t, { env: { PUBLIC_BASE_URL: "https://assets.example.test" } });
  const asks = (host: string, path = "/api/v1/session") => raw(api, path, { headers: { host } });

  for (const host of [
    "localhost",
    "LOCALHOST:8480",
    "127.0.0.1:8480",
    "192.168.1.20:9000",
    "[::1]:8480",
    "[fd00::20]",
    "assets.example.test",
    "Assets.Example.test:8443",
  ]) {
    assert.equal((await asks(host)).status, 200, host);
  }
  for (const host of [
    "rebound.example.test",
    "localhost.example.test",
    "assets.example.test.example.org",
    "127.0.0.1.example.test",
    "localhost.",
    "sub.localhost",
    "0x7f.1",
    "2130706433",
    "user@localhost",
    "localhost:8480:1",
    "localhost:port",
    "[::1",
    "[rebound.example.test]",
    "[127.0.0.1]",
    "::1",
    "",
  ]) {
    const message = await assertRefused(await asks(host), 421, "wrong_host");
    assert.match(message, /PUBLIC_BASE_URL/, host);
  }
  // Also what does not exist, and what would change something.
  await assertRefused(await asks("rebound.example.test", "/"), 421, "wrong_host");
  await assertRefused(
    await raw(api, "/api/v1/licenses", {
      method: "POST",
      headers: { host: "rebound.example.test", "sec-fetch-site": "same-origin", ...JSON_TYPE },
      body: "{}",
    }),
    421,
    "wrong_host",
  );
  const unnamed = await raw(api, "/api/v1/session", { headers: {} });
  await assertRefused(unnamed, 421, "wrong_host");
});

test("AC-A17 a request that changes something has to come from Satchel itself", async (t) => {
  const api = await openTestApi(t, { env: { PUBLIC_BASE_URL: "https://assets.example.test" } });
  let number = 0;
  const create = (headers: Record<string, string>) => {
    number += 1;
    const body = JSON.stringify({ name: `License ${number}` });
    return raw(api, "/api/v1/licenses", {
      method: "POST",
      headers: { host: API_HOST, ...JSON_TYPE, ...headers },
      body,
    });
  };

  const allowed: Record<string, string>[] = [
    { "sec-fetch-site": "same-origin" },
    { "sec-fetch-site": "same-origin", origin: `http://${API_HOST}` },
    { origin: `http://${API_HOST}` },
    { host: "192.168.1.20:8480", origin: "http://192.168.1.20:8480" },
    { host: "192.168.1.20", origin: "http://192.168.1.20" },
    { host: "[fd00::20]:8480", origin: "http://[fd00::20]:8480" },
    { host: "assets.example.test", origin: "https://assets.example.test" },
    { host: "assets.example.test:8480", origin: "http://assets.example.test:8480" },
  ];
  for (const headers of allowed) {
    assert.equal((await create(headers)).status, 201, JSON.stringify(headers));
  }
  const refused: Record<string, string>[] = [
    {},
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "none" },
    // A browser says both, and what it says about the site cannot be made up by a page.
    { "sec-fetch-site": "cross-site", origin: `http://${API_HOST}` },
    { origin: "null" },
    { origin: "https://other.example.test" },
    { origin: `https://${API_HOST}` },
    { origin: "http://localhost" },
    { origin: "http://localhost:3000" },
    { origin: `http://${API_HOST}.example.test` },
    // Another program on the same computer, without the encryption that Satchel is reached by.
    { host: "assets.example.test", origin: "http://assets.example.test" },
    { referer: `http://${API_HOST}/` },
  ];
  for (const headers of refused) {
    await assertRefused(await create(headers), 403, "wrong_origin");
  }
  const { items } = (await (await api.send("/licenses")).json()) as { items: { name: string }[] };
  const added = items.filter(({ name }) => name.startsWith("License "));
  assert.equal(added.length, allowed.length, "What was refused changed nothing.");
});

test("AC-A17 every changing route refuses a request from another site", async (t) => {
  const api = await openTestApi(t);
  const routes = changingRoutes(api);
  assert.ok(routes.length >= 11, `${routes.length} routes`);
  for (const { method, path } of routes) {
    const name = `${method} ${path}`;
    const other = { "sec-fetch-site": "cross-site", origin: "https://other.example.test" };
    const headers = { host: API_HOST, ...JSON_TYPE, ...other };
    const response = await raw(api, path, { method, headers, body: "{}" });
    assert.equal(response.status, 403, name);
    assert.equal(response.headers.get("access-control-allow-origin"), null, name);
  }
  // A browser asks this first when another site wants to send JSON.
  const preflight = await raw(api, "/api/v1/licenses", {
    method: "OPTIONS",
    headers: {
      host: API_HOST,
      origin: "https://other.example.test",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
});

test("AC-A17 every reading route refuses another site, and no page does", async (t) => {
  const api = await openTestApi(t);
  const routes = api.app.routes.filter(
    ({ method, path }) => method === "GET" && path.startsWith("/api/"),
  );
  assert.ok(routes.length >= 12, `${routes.length} routes`);
  const ask = (path: string, site?: string, method = "GET") =>
    raw(api, path.replace(/:\w+(\{[^}]*\})?/g, "01ARZ3NDEKTSV4RRFFQ69G5FAV"), {
      method,
      headers: { host: API_HOST, ...(site === undefined ? {} : { "sec-fetch-site": site }) },
    });
  for (const { path } of routes) {
    await assertRefused(await ask(path, "cross-site"), 403, "wrong_origin");
    assert.equal((await ask(path, "cross-site", "HEAD")).status, 403, path);
    // Nobody said so, or it is the person, or another port of this computer.
    for (const site of [undefined, "same-origin", "same-site", "none"]) {
      assert.notEqual((await ask(path, site)).status, 403, `${path} ${site}`);
    }
  }
  await assertRefused(await ask("/api/v1/nothing", "cross-site"), 403, "wrong_origin");
  await assertRefused(await ask("/%61pi/v1/licenses", "cross-site"), 403, "wrong_origin");
  assert.equal((await ask("/licenses", "cross-site")).status, 200, "A link leads to a page.");
});

test("AC-A17 every changing route refuses a body that a form can send", async (t) => {
  const api = await openTestApi(t);
  // A route that does not exist has no check of its own, so there the guard alone has to refuse.
  const missing = { method: "POST", path: "/api/v1/nothing" };
  for (const { method, path } of [...changingRoutes(api), missing]) {
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
      "text/plain; application/json",
      null,
    ]) {
      const headers = {
        host: API_HOST,
        "sec-fetch-site": "same-origin",
        ...(type === null ? {} : { "content-type": type }),
      };
      const response = await raw(api, path, { method, headers });
      await assertRefused(response, 415, "unsupported_type");
    }
  }
});

test("AC-A17 no answer can be read or shown by another site", async (t) => {
  const api = await openTestApi(t);
  const other = { host: API_HOST, origin: "https://other.example.test" };
  for (const path of ["/api/v1/licenses", "/api/v1/session", "/api/v1/nothing", "/"]) {
    const { headers } = await raw(api, path, { headers: other });
    const cors = [...headers.keys()].filter((name) => name.startsWith("access-control-"));
    assert.deepEqual(cors, [], path);
    assert.equal(headers.get("cross-origin-resource-policy"), "same-origin", path);
    assert.equal(headers.get("x-content-type-options"), "nosniff", path);
  }
});

async function logIn(api: TestApi, password: string, address = "192.168.1.30"): Promise<Response> {
  return api.send("/login", {
    method: "POST",
    headers: JSON_TYPE,
    body: JSON.stringify({ password }),
    address,
  });
}

/** What a browser sends back after this answer. */
function cookieOf(response: Response): string {
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Strict/);
  assert.match(cookie, /; Path=\//);
  return cookie.split(";")[0] ?? "";
}

test("AC-A5 with a password every route but the login needs a session", async (t) => {
  const api = await openTestApi(t, { env: { UI_PASSWORD: "correct horse" } });
  const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const routes = api.app.routes.filter(({ method }) => method !== "ALL");
  assert.ok(routes.length >= 20, `${routes.length} routes`);
  for (const { method, path } of routes) {
    const name = `${method} ${path}`;
    const full = path.replace(/:\w+(\{[^}]*\})?/g, id).replace("/api/v1", "");
    const response = await api.send(full, {
      method,
      headers: JSON_TYPE,
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    if (path.endsWith("/login")) assert.equal(response.status, 400, name);
    else await assertRefused(response, 401, "login_required");
  }
  await assertRefused(await api.send("/nothing"), 401, "login_required");

  await assertRefused(await logIn(api, "wrong"), 401, "wrong_password");
  const cookie = cookieOf(await logIn(api, "correct horse"));
  const session = await api.send("/session", { headers: { cookie } });
  assert.deepEqual(
    [session.status, await session.json()],
    [200, { hasPassword: true, uploadLimits: UPLOAD_LIMITS }],
  );

  const left = await api.send("/logout", {
    method: "POST",
    headers: { cookie, ...JSON_TYPE },
    body: "{}",
  });
  assert.equal(left.status, 204);
  assert.match(left.headers.get("set-cookie") ?? "", /Max-Age=0/);
});

test("without a password no session is needed", async (t) => {
  const api = await openTestApi(t);
  const session = await api.send("/session");
  assert.deepEqual(
    [session.status, await session.json()],
    [200, { hasPassword: false, uploadLimits: UPLOAD_LIMITS }],
  );
});

test("AC-A23 five wrong passwords in a minute make an address wait", async (t) => {
  let time = Date.parse("2026-01-01T00:00:00Z");
  const now = () => new Date(time);
  const api = await openTestApi(t, { env: { UI_PASSWORD: "correct horse" }, now });
  for (let tries = 0; tries < 5; tries += 1) {
    await assertRefused(await logIn(api, `wrong ${tries}`), 401, "wrong_password");
    time += 1000;
  }
  const waiting = await logIn(api, "correct horse");
  assert.equal(waiting.headers.get("retry-after"), "55");
  await assertRefused(waiting, 429, "too_many_tries");
  // The address is that of the connection, whatever a header says.
  const forwarded = await api.send("/login", {
    method: "POST",
    headers: { ...JSON_TYPE, "x-forwarded-for": "192.168.1.99" },
    body: JSON.stringify({ password: "correct horse" }),
    address: "192.168.1.30",
  });
  assert.equal(forwarded.status, 429);
  assert.equal((await logIn(api, "correct horse", "192.168.1.31")).status, 204);

  time += 54_999;
  assert.equal((await logIn(api, "correct horse")).status, 429);
  time += 1;
  assert.equal((await logIn(api, "correct horse")).status, 204);
});

test("AC-A23 a session ends after 30 days, with a new password, and cannot be made up", async (t) => {
  let time = Date.parse("2026-01-01T00:00:00Z");
  const now = () => new Date(time);
  const env = { UI_PASSWORD: "correct horse", SIGNING_SECRET: "s".repeat(32) };
  const api = await openTestApi(t, { env, now });
  const status = async (other: TestApi, cookie: string) =>
    (await other.send("/session", { headers: { cookie } })).status;
  const cookie = cookieOf(await logIn(api, "correct horse"));
  assert.equal(await status(api, cookie), 200);

  const changed = await openTestApi(t, { env: { ...env, UI_PASSWORD: "another" }, now });
  assert.equal(await status(changed, cookie), 401, "The password changed.");
  const moved = await openTestApi(t, { env: { ...env, SIGNING_SECRET: "t".repeat(32) }, now });
  assert.equal(await status(moved, cookie), 401, "The secret changed.");
  const restarted = await openTestApi(t, { env, now });
  assert.equal(await status(restarted, cookie), 200, "A restart ends no session.");

  const [name = "", value = ""] = cookie.split("=");
  const later = decodeURIComponent(value).replace(/^\d+/, (end) => String(Number(end) + 1));
  assert.notEqual(later, decodeURIComponent(value));
  for (const made of [later, "1", "", decodeURIComponent(value).split(".")[0] ?? ""]) {
    assert.equal(await status(api, `${name}=${encodeURIComponent(made)}`), 401, made);
  }

  time += 30 * 24 * 60 * 60 * 1000 - 1;
  assert.equal(await status(api, cookie), 200);
  time += 1;
  assert.equal(await status(api, cookie), 401);
});

test("the cookie is for encrypted connections only where Satchel has one", async (t) => {
  const env = { UI_PASSWORD: "correct horse", PUBLIC_BASE_URL: "https://assets.example.test" };
  const api = await openTestApi(t, { env });
  const logInAt = (host: string) =>
    api.send("/login", {
      method: "POST",
      headers: { ...JSON_TYPE, host },
      body: JSON.stringify({ password: "correct horse" }),
    });
  const cookie = async (host: string) => (await logInAt(host)).headers.get("set-cookie") ?? "";
  assert.match(await cookie("assets.example.test"), /; Secure/);
  assert.doesNotMatch(await cookie("192.168.1.20:8480"), /; Secure/);
});

/** Only what a request says decides, so a library with something in it is needed for few tests. */
async function openWithLicense(t: TestContext): Promise<{ api: TestApi; id: string }> {
  const api = await openTestApi(t);
  return { api, id: await licenseIdOf(api.ctx, "mit") };
}

test("a request with a wrong form says what is wrong with it", async (t) => {
  const { api, id } = await openWithLicense(t);
  const bad = async (path: string, message: RegExp) =>
    assertRefused(await api.send(path), 400, "bad_request", message);
  await bad("/licenses/nonsense", /id/);
  await bad("/shelves?limit=0", /limit/);
  await bad("/shelves?limit=51", /limit/);
  await bad("/shelves?limit=5&limit=6", /limit.*only once/);
  await bad("/shelves?colour=red", /colour/);
  await bad("/shelves?kind=nonsense", /kind/);
  await bad(`/shelves?query=${"a".repeat(301)}`, /query/);
  await bad(`/shelves?${"tag=a&".repeat(21)}`, /tag/);
  await bad("/shelves?cursor=nonsense", /cursor/);

  const badBody = async (path: string, body: unknown, message: RegExp) =>
    assertRefused(await api.post(path, body), 400, "bad_request", message);
  await badBody("/licenses", {}, /name/);
  await badBody("/licenses", { name: "a".repeat(301) }, /name/);
  await badBody("/licenses", { name: "Two\nLines" }, /name/);
  await badBody("/licenses", { name: "A", url: "javascript:alert(1)" }, /url/);
  await badBody("/licenses", { name: "A", terms: { fun: { value: "yes" } } }, /terms/);
  await badBody("/licenses", { name: "A", extra: 1 }, /extra/);
  const seen = { licenseId: id, seenLicenseId: null };
  await badBody("/packs/license", { licenseId: id, packIds: [id] }, /seenLicenseId/);
  await badBody("/packs/license", { ...seen, packIds: [] }, /packIds/);
  const many = Array.from({ length: 10_001 }, () => id);
  await badBody("/packs/license", { ...seen, packIds: many }, /packIds/);

  const broken = { method: "POST", headers: JSON_TYPE, body: "{" };
  await assertRefused(await api.send("/licenses", broken), 400, "bad_request", /JSON/);
  const png = { method: "POST", headers: { "content-type": "image/png" }, body: "{}" };
  await assertRefused(await api.send("/licenses", png), 415, "unsupported_type");
  const large = { ...broken, body: `"${"a".repeat(2 * 1024 * 1024)}"` };
  await assertRefused(await api.send("/licenses", large), 413, "too_large");
});

test("an unexpected error is reported with its cause and answered without it", async (t) => {
  const api = await openTestApi(t);
  await api.ctx.db.schema.dropTable("license_terms").execute();
  const message = await assertRefused(await api.send("/licenses"), 500, "internal");
  assert.doesNotMatch(message, /license_terms|SQL/i);
  const [error] = api.errors.splice(0);
  assert.match(String(error), /license_terms/);
});
