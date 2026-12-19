import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import type { Page } from "playwright-core";

import { openSite, type Site, type SiteOptions } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { launchBrowser } from "../support/launch-browser.ts";
import {
  boxOf,
  endSessionAt,
  logOut,
  until,
  untilAlone,
  waitForPacks,
} from "../support/library-page.ts";
import { makePng } from "../support/media.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PASSWORD = "correct horse";
/** How often a page asks for the activity. */
const POLL_MS = 5000;
/** How long it waits for that answer. */
const ACTIVITY_LIMIT_MS = 10_000;
const ACTIVITY = "**/api/v1/activity";
/** Longer than the search waits for the next letter. */
const SEARCH_MS = 200;
const DARK_GROUND = "rgb(15, 34, 43)";
const LIGHT_GROUND = "rgb(219, 231, 234)";
const REFUSED = /401 \(Unauthorized\)/;

async function openLibrary(t: TestContext, options: SiteOptions = {}): Promise<Site> {
  return openSite(t, {
    ...options,
    archives: {
      "castle.zip": { "Stone Wall.png": await makePng(16, 16, "#887766") },
      "forest.zip": { "Pine Tree.png": await makePng(16, 16, "#336633") },
    },
  });
}

const search = (page: Page) => page.getByRole("searchbox");
const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
const pathOf = (page: Page): string => page.url().replace(/^http:\/\/[^/]+/, "");

const themeChoice = (page: Page, name: string, state: { pressed?: boolean } = {}) =>
  page.getByRole("group", { name: "Theme" }).getByRole("button", { name, ...state });

async function logIn(page: Page, password: string): Promise<void> {
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Log In" }).click();
}

/** What belongs to this browser, and the way out, are on that page. */
async function openSettings(page: Page): Promise<void> {
  await page.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  await heading(page, "Settings").waitFor();
}

test("AC-U16 an address opens the same view again", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("/");
  await waitForPacks(page, ["Castle", "Forest"]);
  await search(page).pressSequentially("wall", { delay: 200 });
  await page.waitForURL("**/?query=wall");
  await waitForPacks(page, ["Castle"]);

  await page.reload();
  await waitForPacks(page, ["Castle"]);
  assert.equal(await search(page).inputValue(), "wall");
  // The letters that were typed are one step.
  await page.goBack();
  await waitForPacks(page, ["Castle", "Forest"]);
  assert.equal(await search(page).inputValue(), "");
  await page.goForward();
  await waitForPacks(page, ["Castle"]);
  assert.equal(await search(page).inputValue(), "wall");

  await page.getByRole("link", { name: "Castle" }).click();
  await untilAlone(page, "Castle");
  const pack = pathOf(page);
  assert.match(pack, /^\/\?query=wall&packId=\w{26}$/);
  assert.equal(await page.title(), "Castle – Satchel");
  await page.reload();
  await untilAlone(page, "Castle");
  assert.equal(pathOf(page), pack);

  const { id } = await site.ctx.db.selectFrom("assets").select("id").executeTakeFirstOrThrow();
  const full = `/?query=wall&kind=sprite&licenseState=unknown&asset=${id}`;
  const shared = await site.open(full);
  await waitForPacks(shared, ["Castle"]);
  await shared.reload();
  await waitForPacks(shared, ["Castle"]);
  assert.equal(pathOf(shared), full);
});

test("every page can be reached and takes the focus", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("/");
  for (const name of ["Inbox", "Licenses", "Settings", "Library"]) {
    const link = page.getByRole("navigation").getByRole("link", { name });
    await link.focus();
    await page.keyboard.press("Enter");
    await heading(page, name).waitFor();
    await page.locator("main:focus").waitFor();
    assert.equal(await link.getAttribute("aria-current"), "page");
    assert.equal(await page.title(), `${name} – Satchel`);
  }
  // The search leads to the library from everywhere, and a person goes on typing in it.
  await page.getByRole("navigation").getByRole("link", { name: "Inbox" }).click();
  await heading(page, "Inbox").waitFor();
  await search(page).pressSequentially("pine", { delay: 200 });
  await waitForPacks(page, ["Forest"]);
  assert.equal(await search(page).inputValue(), "pine");
});

test("AC-U17 no page asks another server for anything", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const pack = await site.ctx.db.selectFrom("packs").select("id").executeTakeFirstOrThrow();
  const license = await site.ctx.db.selectFrom("licenses").select("id").executeTakeFirstOrThrow();
  const paths = ["/", `/?packId=${pack.id}`, "/inbox", "/licenses", `/licenses/${license.id}`];
  // `openSite` notes each request to another host, and fails the test for it.
  const page = await site.open("/settings", { expected: [/blocked\.example\.test/] });
  for (const path of paths) {
    await page.goto(path, { waitUntil: "networkidle" });
    await page.getByRole("heading", { level: 1 }).waitFor();
  }
  const blocked = `new Promise((done) => {
    addEventListener("securitypolicyviolation", (event) => done(event.effectiveDirective));
    fetch("https://blocked.example.test/").catch(() => {});
  })`;
  assert.equal(await page.evaluate(blocked), "connect-src");
});

test("AC-A5 the login opens the page", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t, { env: { UI_PASSWORD: PASSWORD } });
  const page = await site.open("/?query=wall", { expected: [REFUSED] });
  const login = page.getByRole("dialog", { name: "Log In" });
  await login.waitFor();
  assert.doesNotMatch(await page.content(), /Castle/);
  // It cannot be closed.
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  assert.ok(await login.isVisible());
  await logIn(page, "wrong");
  await login.getByText("The password is wrong.").waitFor();
  await logIn(page, PASSWORD);
  await login.waitFor({ state: "hidden" });
  await waitForPacks(page, ["Castle"]);
  await page.reload();
  await waitForPacks(page, ["Castle"]);
  assert.ok(await login.isHidden());
});

test("AC-U18 an expired session keeps what was typed", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t, { env: { UI_PASSWORD: PASSWORD } });
  const page = await site.open("/", { expected: [REFUSED] });
  const changes: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") changes.push(new URL(request.url()).pathname);
  });
  await logIn(page, PASSWORD);
  await waitForPacks(page, ["Castle", "Forest"]);

  await endSessionAt(page, /\/shelves\?.*query=/);
  await search(page).pressSequentially("wall");
  const login = page.getByRole("dialog", { name: "Log In" });
  await login.getByText("Your session has ended.").waitFor();
  assert.equal(await page.locator("input[type=search]").inputValue(), "wall");
  await logIn(page, PASSWORD);
  await login.waitFor({ state: "hidden" });
  await waitForPacks(page, ["Castle"]);
  assert.equal(await search(page).inputValue(), "wall");
  await page.locator("input[type=search]:focus").waitFor();
  assert.deepEqual(changes, ["/api/v1/login", "/api/v1/login"]);
});

test("AC-U23 logging out leaves nothing of the library on the page", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t, { env: { UI_PASSWORD: PASSWORD } });
  const page = await site.open("/?query=wall", { expected: [REFUSED] });
  const login = page.getByRole("dialog", { name: "Log In" });
  await login.waitFor();
  assert.equal(await page.getByText("Log Out").count(), 0, "Nobody is logged in.");
  await logIn(page, PASSWORD);
  await waitForPacks(page, ["Castle"]);
  await logOut(page);
  await login.waitFor();
  assert.equal(pathOf(page), "/");
  assert.doesNotMatch(await page.content(), /Castle|wall/);
  await page.reload();
  await login.waitFor();

  const open = await openSite(t);
  const free = await open.open("/settings");
  await free.getByRole("heading", { name: "No Password Set" }).waitFor();
  assert.equal(await free.getByRole("button", { name: "Log Out" }).count(), 0);
});

test("AC-U7 the header shows how much needs a person", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/");
  const inbox = page.getByRole("navigation").getByRole("link", { name: "Inbox" });
  await page.getByRole("heading", { name: "Add Your First Pack" }).waitFor();
  assert.equal(await inbox.textContent(), "Inbox");
  // It has no license, and only a person can choose one.
  await site.add("castle.zip", { "Wall.png": await makePng(8, 8) });
  await page.clock.fastForward(POLL_MS);
  await page.getByRole("link", { name: "Inbox 1", exact: true }).waitFor();
  await waitForPacks(page, []);
  await site.ctx.db.updateTable("packs").set({ status: "ignored" }).execute();
  await page.clock.fastForward(POLL_MS);
  await inbox.getByText("1", { exact: true }).waitFor({ state: "detached" });
  assert.equal(await inbox.textContent(), "Inbox");
});

test("AC-U19 a library that changed is offered and not forced", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("/");
  await waitForPacks(page, ["Castle", "Forest"]);
  await site.add("harbor.zip", { "Boat.png": await makePng(8, 8) });
  await page.clock.fastForward(POLL_MS);
  const show = page.getByRole("button", { name: "Show Changes" });
  await show.waitFor();
  await page.getByRole("status").getByText("The library changed.").waitFor();
  await waitForPacks(page, ["Castle", "Forest"]);
  // What is opened now is new, so there is nothing to offer, until a person comes back.
  await page.getByRole("link", { name: "Licenses" }).click();
  await show.waitFor({ state: "detached" });
  await page.goBack();
  await show.click();
  await waitForPacks(page, ["Castle", "Forest", "Harbor"]);
  await show.waitFor({ state: "detached" });
});

test("AC-U20 the theme is remembered", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const groundOf = (page: Page) => page.evaluate("getComputedStyle(document.body).backgroundColor");
  const light = await site.open("/settings", { colorScheme: "light" });
  assert.equal(await groundOf(light), LIGHT_GROUND);

  const page = await site.open("/settings", { colorScheme: "dark" });
  assert.equal(await groundOf(page), DARK_GROUND);
  await themeChoice(page, "System", { pressed: true }).waitFor();
  await themeChoice(page, "Light").click();
  assert.equal(await groundOf(page), LIGHT_GROUND);
  await page.reload();
  await themeChoice(page, "Light", { pressed: true }).waitFor();
  assert.equal(await groundOf(page), LIGHT_GROUND);
  // It follows the system again, also while the page is open.
  await themeChoice(page, "System").click();
  assert.equal(await groundOf(page), DARK_GROUND);
  await page.emulateMedia({ colorScheme: "light" });
  assert.equal(await groundOf(page), LIGHT_GROUND);
});

test("AC-U20 the chosen theme is there before the page is", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/settings", {
    colorScheme: "dark",
    expected: [/ERR_FAILED/],
  });
  await themeChoice(page, "Light").click();
  // Without the app, only what is done before the first picture can have set it.
  await page.route("**/assets/*.js", (route) => route.abort());
  await page.reload();
  assert.equal(await page.locator("#root").innerHTML(), "");
  const ground = await page.evaluate("getComputedStyle(document.body).backgroundColor");
  assert.equal(ground, LIGHT_GROUND);
});

test("AC-U21 a server that is gone is told in one line", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("/", { expected: [/ERR_INTERNET_DISCONNECTED/] });
  await waitForPacks(page, ["Castle", "Forest"]);
  await page.context().setOffline(true);
  await page.clock.fastForward(POLL_MS);
  const line = page.getByText("Satchel cannot be reached.");
  await line.waitFor();
  const { x, width } = await boxOf(line);
  const middle = (page.viewportSize()?.width ?? 0) / 2;
  assert.ok(Math.abs(x + width / 2 - middle) <= 1, `Its middle is at ${x + width / 2}.`);
  await waitForPacks(page, ["Castle", "Forest"]);
  // What is opened meanwhile says nothing more, and is read when the server is back.
  await page.getByRole("link", { name: "Licenses" }).click();
  await heading(page, "Licenses").waitFor();
  assert.equal(await line.count(), 1);
  assert.equal(await page.getByRole("alert").filter({ visible: true, hasText: /./ }).count(), 0);
  await page.context().setOffline(false);
  await page.clock.fastForward(POLL_MS);
  await line.waitFor({ state: "detached" });
  await page.getByRole("main").getByRole("listitem").first().waitFor();
});

test("AC-U22 a hidden page asks for nothing", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const page = await site.open("/inbox");
  let asked = 0;
  page.on("request", () => {
    asked += 1;
  });
  const become = (state: "hidden" | "visible") =>
    page.evaluate(`{
      Object.defineProperty(document, "visibilityState", { value: "${state}", configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }`);
  // Sooner than the next time that a page which can be seen would ask anyway.
  const timeout = POLL_MS / 2;
  const answer = () => page.waitForResponse("**/api/v1/activity", { timeout });
  await Promise.all([answer(), page.clock.fastForward(POLL_MS)]);
  await become("hidden");
  asked = 0;
  for (let n = 0; n < 5; n += 1) await page.clock.fastForward(POLL_MS);
  assert.equal(asked, 0);
  await Promise.all([answer(), become("visible")]);
  await Promise.all([answer(), page.clock.fastForward(POLL_MS)]);
});

test("AC-U42 a server that never answers is told, and asked again", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("/");
  await waitForPacks(page, ["Castle", "Forest"]);
  const asked = () => page.waitForRequest(ACTIVITY);
  await page.route(ACTIVITY, () => {});
  await Promise.all([asked(), page.clock.fastForward(POLL_MS)]);
  await page.clock.fastForward(ACTIVITY_LIMIT_MS);
  const line = page.getByText("Satchel cannot be reached.");
  await line.waitFor();
  await waitForPacks(page, ["Castle", "Forest"]);
  await Promise.all([asked(), page.clock.fastForward(POLL_MS)]);
  await page.unroute(ACTIVITY);
  await page.clock.fastForward(ACTIVITY_LIMIT_MS);
  await page.clock.fastForward(POLL_MS);
  await line.waitFor({ state: "detached" });
});

test("AC-U43 logging out clears every tab of the browser", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t, { env: { UI_PASSWORD: PASSWORD } });
  const first = await site.open("/?query=wall", { expected: [REFUSED] });
  const login = (page: Page) => page.getByRole("dialog", { name: "Log In" });
  const assertCleared = async (page: Page): Promise<void> => {
    await page.waitForURL(`${site.address}/`);
    await login(page).waitFor();
    assert.equal(
      await page.getByText("Your session has ended.").count(),
      0,
      "The page knows nothing.",
    );
    assert.doesNotMatch(await page.content(), /Castle|wall/);
  };
  await logIn(first, PASSWORD);
  await waitForPacks(first, ["Castle"]);
  const second = await first.context().newPage();
  await second.goto("/?query=wall");
  await waitForPacks(second, ["Castle"]);
  // Its own poll must not be what tells it.
  await second.route(ACTIVITY, () => {});
  await openSettings(first);
  await logOut(first);
  await assertCleared(first);
  await assertCleared(second);
  await second.unroute(ACTIVITY);

  // A session that only ended keeps both, until a person logs out in the one that knows nothing.
  await second.reload();
  await logIn(second, PASSWORD);
  await login(second).waitFor({ state: "hidden" });
  for (const page of [first, second]) {
    await page.goto("/?query=wall");
    await waitForPacks(page, ["Castle"]);
  }
  // The button is there already when the session ends.
  await second.getByRole("navigation").getByRole("link", { name: "Settings" }).click();
  const button = second.getByRole("button", { name: "Log Out" });
  await button.waitFor();
  const refusal = deferred();
  await second.route("**/api/v1/logout", async (route) => {
    await refusal.promise;
    await route.continue();
  });
  await openSettings(second);
  await second.getByRole("button", { name: "Log Out" }).waitFor();
  // The time of both goes on together, and Settings also asks for the last export by itself.
  await second.route(ACTIVITY, () => {});
  await second.route("**/api/v1/export/sidecars", () => {});
  await first.context().clearCookies();
  await first.clock.fastForward(POLL_MS);
  await login(first).getByText("Your session has ended.").waitFor();
  await button.click();
  assert.match(await first.content(), /Castle/);
  assert.match(await second.content(), /LIBRARY_ROOT/);
  refusal.resolve();
  await assertCleared(second);
  await assertCleared(first);
});

test("AC-U44 a page asks first what Satchel does", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  for (const path of ["/", "/inbox", "/licenses", "/settings"]) {
    // One of its own, because the last one can still ask for a picture when it is left.
    const page = await site.open("about:blank");
    const asked: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith("/api/")) asked.push(pathname);
    });
    await page.goto(path);
    await until(async () => asked.length > 1, "what the page asks");
    assert.equal(asked[0], "/api/v1/activity", path);
    await page.close();
  }
});

test("AC-U44 a list that arrives late is offered anew", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("about:blank");
  // Before that the page does not know which library it shows.
  await Promise.all([page.waitForResponse(ACTIVITY), page.goto("/licenses")]);
  await heading(page, "Licenses").waitFor();
  const late = deferred();
  const read = deferred();
  let reads = 0;
  const lists = /\/api\/v1\/(shelves|facets)/;
  await page.route(lists, async (route) => {
    const response = await route.fetch();
    reads += 1;
    if (reads === 2) read.resolve();
    await late.promise;
    await route.fulfill({ response });
  });
  await page.getByRole("navigation").getByRole("link", { name: "Library" }).click();
  await read.promise;
  await site.add("harbor.zip", { "Boat.png": await makePng(8, 8) });
  await Promise.all([page.waitForResponse(ACTIVITY), page.clock.fastForward(POLL_MS)]);
  late.resolve();
  await waitForPacks(page, ["Castle", "Forest"]);
  await page.unroute(lists);
  await page.getByRole("button", { name: "Show Changes" }).click();
  await waitForPacks(page, ["Castle", "Forest", "Harbor"]);
});

test("AC-U45 what a person opens right after typing stays open", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("/");
  await waitForPacks(page, ["Castle", "Forest"]);
  // Nothing passes by itself from here, so the search cannot start before the click.
  await page.clock.pauseAt(Date.now() + 60_000);
  await search(page).fill("wall");
  await page.getByRole("link", { name: "Settings" }).click();
  await heading(page, "Settings").waitFor();
  await page.clock.runFor(SEARCH_MS);
  assert.equal(pathOf(page), "/settings");
  await page.locator("input[type=search][value='']").waitFor();

  await page.goBack();
  await heading(page, "Library").waitFor();
  await search(page).fill("wall");
  // As a filter beside the list does it.
  await page.evaluate(`{
    history.pushState(null, "", "/?kind=sprite");
    dispatchEvent(new PopStateEvent("popstate"));
  }`);
  await page.clock.runFor(SEARCH_MS);
  assert.equal(pathOf(page), "/?query=wall&kind=sprite");
  assert.equal(await search(page).inputValue(), "wall");
});

test("AC-U47 a browser that blocks the data of sites shows the page", TEST_TIMEOUT, async (t) => {
  const site = await openLibrary(t);
  const page = await site.open("about:blank", { colorScheme: "dark" });
  await page.addInitScript(`Object.defineProperty(window, "localStorage", {
    get() { throw new DOMException("Access is denied for this document.", "SecurityError"); },
  })`);
  await page.goto("/settings");
  await themeChoice(page, "Light").click();
  await themeChoice(page, "Light", { pressed: true }).waitFor();
  assert.equal(
    await page.evaluate("getComputedStyle(document.body).backgroundColor"),
    LIGHT_GROUND,
  );
  await page.getByRole("navigation").getByRole("link", { name: "Library" }).click();
  await waitForPacks(page, ["Castle", "Forest"]);
  const size = page.getByRole("slider", { name: "Size" });
  const before = await size.inputValue();
  await size.press("ArrowRight");
  assert.equal(Number(await size.inputValue()), Number(before) + 1);
});

test("without a browser the tests fail and name the variable", async () => {
  await assert.rejects(
    launchBrowser({ SATCHEL_TEST_BROWSER: "/nowhere/chrome" }),
    /SATCHEL_TEST_BROWSER/,
  );
});
