import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";

import type { FileChooser, Page, Request, Route } from "playwright-core";

import { allowReading, CAN_DENY_READING, denyReading } from "../support/access.ts";
import { writeZip } from "../support/archives.ts";
import { openSite, type Site, type SiteOptions } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { dragOver, dropOn } from "../support/drop-files.ts";
import { sidecarJson } from "../support/sidecars.ts";
import { tree } from "../support/workspace.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PASSWORD = "correct horse";
const FILE = "**/api/v1/uploads/*/files?*";
const COMMIT = "**/api/v1/uploads/*/commit";
const UNAUTHORIZED = /401 \(Unauthorized\)/;
const CONFLICT = /409 \(Conflict\)/;
const FULL = /507 \(Insufficient Storage\)/;
const FAILED = /net::ERR_|Failed to load resource/;

const upload = (page: Page) => page.getByRole("region", { name: "Upload" });
const button = (page: Page, name: string) =>
  upload(page).getByRole("button", { name, exact: true });
const rowOf = (page: Page, path: string) =>
  upload(page)
    .getByRole("list", { name: "Files" })
    .getByRole("listitem")
    .filter({ has: page.getByText(path, { exact: true }) });
const told = (page: Page, text: string | RegExp) =>
  page.getByRole("main").getByRole("status").getByText(text);
const downloadsOf = ({ root }: Site): string => join(root, "library", "downloads");

/** Writes files that a person has on their computer, and gives the path of their folder. */
async function makeFiles(site: Site, files: Readonly<Record<string, string>>): Promise<string> {
  const folder = join(site.root, "desk");
  await Promise.all(
    Object.entries(files).map(async ([path, content]) => {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), content);
    }),
  );
  return folder;
}

async function makeArchives(site: Site, names: readonly string[]): Promise<readonly string[]> {
  const folder = await makeFiles(site, {});
  await mkdir(folder, { recursive: true });
  return Promise.all(
    names.map(async (name) => {
      const path = join(folder, name);
      await writeZip(path, { [`${name}.dat`]: name });
      return path;
    }),
  );
}

type Chosen = Parameters<FileChooser["setFiles"]>[0];

async function choose(page: Page, label: string, files: Chosen): Promise<void> {
  const opened = page.waitForEvent("filechooser");
  await button(page, label).click();
  await (await opened).setFiles(files);
}

interface HeldFile {
  readonly path: string;
  readonly route: Route;
}

/** Holds back each file that a page sends, until the test lets it go on. */
async function holdFiles(page: Page): Promise<(path: string) => Promise<HeldFile>> {
  const held: HeldFile[] = [];
  let changed = deferred();
  await page.route(FILE, (route) => {
    const path = new URL(route.request().url()).searchParams.get("path") ?? "";
    held.push({ path, route });
    changed.resolve();
  });
  return async (path) => {
    for (;;) {
      const index = held.findIndex((file) => file.path === path);
      const [found] = index === -1 ? [] : held.splice(index, 1);
      if (found) return found;
      changed = deferred();
      await changed.promise;
    }
  };
}

/** Every request that changes something, as it was sent. */
function noteChanges(page: Page): Request[] {
  const changes: Request[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET") changes.push(request);
  });
  return changes;
}

const namesOf = (changes: readonly Request[]): string[] =>
  changes.map((request) => {
    const { pathname, searchParams } = new URL(request.url());
    const place = pathname.replace("/api/v1", "").replace(/\/uploads\/[^/]+/, "/uploads/:id");
    return `${request.method()} ${place}${searchParams.has("path") ? ` ${searchParams.get("path")}` : ""}`;
  });

/** Waits until nothing of an upload is left in the hidden folder of the library. */
async function waitUntilDropped(site: Site): Promise<void> {
  const folder = join(site.root, "library", ".satchel-tmp", "uploads");
  while ((await readdir(folder)).length > 0) await new Promise((done) => setTimeout(done, 20));
}

async function openInbox(
  t: TestContext,
  options: SiteOptions = {},
  expected: readonly RegExp[] = [],
): Promise<{ readonly site: Site; readonly page: Page }> {
  const site = await openSite(t, options);
  const page = await site.open("/inbox", { expected });
  return { site, page };
}

async function logIn(page: Page): Promise<void> {
  const login = page.getByRole("dialog", { name: "Log In" });
  await page.getByLabel("Password").fill(PASSWORD);
  await login.getByRole("button", { name: "Log In" }).click();
  await login.waitFor({ state: "hidden" });
}

test(
  "AC-U3 each file shows its progress and an upload that is cancelled leaves nothing in downloads",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t);
    // Large enough that a part of it is on its way while the rest waits.
    const folder = await makeFiles(site, { "big.zip": "x".repeat(30_000_000), "small.zip": "s" });
    const session = await page.context().newCDPSession(page);
    await session.send("Network.enable");
    const slow = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 2e6 };
    await session.send("Network.emulateNetworkConditions", slow);
    await dropOn(page, [join(folder, "big.zip"), join(folder, "small.zip")]);
    await rowOf(page, "small.zip").getByText("Arrived, 1 byte").waitFor();
    const bar = page.getByRole("progressbar", { name: "Progress of big.zip" });
    await rowOf(page, "big.zip")
      .getByText(/^[1-9][\d.]* MB of 28.6 MB$/)
      .waitFor({ timeout: 30_000 });
    const [value, max] = [await bar.getAttribute("value"), await bar.getAttribute("max")];
    assert.ok(Number(value) > 0 && Number(value) < 30_000_000, `${value}`);
    assert.equal(max, "30000000");
    await page.getByRole("progressbar", { name: "The whole upload" }).waitFor();
    assert.deepEqual(await readdir(downloadsOf(site)), []);
    await button(page, "Cancel").click();
    await told(
      page,
      "The upload of big.zip and 1 more was cancelled, so nothing was added.",
    ).waitFor();
    await waitUntilDropped(site);
    assert.deepEqual(await readdir(downloadsOf(site)), []);
    assert.equal(await upload(page).getByRole("group").count(), 0);
    // The button that was used is gone, so the keyboard goes on at the next choice.
    await upload(page).locator("button:focus", { hasText: "Choose Files" }).waitFor();
  },
);

test(
  "AC-U80 a dropped folder keeps its structure, however much is in it",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t);
    const files: Record<string, string> = { "Forest/.DS_Store": "junk", "Forest/readme.txt": "r" };
    for (let index = 0; index < 230; index += 1) {
      files[`Forest/tiles/deep/tile-${index}.dat`] = `tile ${index}`;
    }
    const folder = await makeFiles(site, files);
    await dragOver(page, [join(folder, "Forest")]);
    await upload(page).getByText("Let go to upload it.").waitFor();
    await dropOn(page, [join(folder, "Forest")]);
    await told(page, /^Forest was uploaded\. The import goes on by itself/).waitFor();
    assert.deepEqual(await tree(downloadsOf(site)), files);
    await site.output.waitFor(/^Imported → Forest /);
    await page.clock.fastForward(5000);
    const activity = page.getByRole("region", { name: "Recent Activity" });
    await activity.getByRole("link", { name: "Forest" }).waitFor();
  },
);

test("AC-U80 files and a folder can be chosen with a button", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const [castle = "", cave = ""] = await makeArchives(site, ["castle.zip", "cave.zip"]);
  const folder = await makeFiles(site, { "Forest/a.dat": "a", "Forest/in/b.dat": "b" });
  await choose(page, "Choose Files", [castle, cave]);
  await told(page, /^castle\.zip and 1 more were uploaded\./).waitFor();
  await choose(page, "Choose Folder", join(folder, "Forest"));
  await told(page, /^Forest was uploaded\./).waitFor();
  const arrived = Object.keys(await tree(downloadsOf(site))).sort();
  assert.deepEqual(arrived, ["Forest/a.dat", "Forest/in/b.dat", "castle.zip", "cave.zip"]);
});

test("AC-U80 a sidecar dropped with its archive is applied", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const [archive = ""] = await makeArchives(site, ["forest.zip"]);
  const sidecar = `${archive}.satchel.json`;
  await writeFile(sidecar, JSON.stringify(sidecarJson({ name: "Forest of the Sidecar" })));
  await dropOn(page, [archive, sidecar]);
  await site.output.waitFor(/^Imported → forest\.zip /);
  const packs = await site.ctx.db.selectFrom("packs").select("name").execute();
  assert.deepEqual(packs, [{ name: "Forest of the Sidecar" }]);
});

test("AC-U81 a name that exists is told before anything is sent", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [CONFLICT]);
  await writeFile(join(downloadsOf(site), "castle.zip"), "not touched");
  const changes = noteChanges(page);
  const [castle = "", cave = ""] = await makeArchives(site, ["castle.zip", "cave.zip"]);
  const folder = await makeFiles(site, { "notes.txt": "n" });
  await dropOn(page, [castle, cave, join(folder, "notes.txt")]);
  const alert = upload(page).getByRole("alert");
  await alert.getByText("These names cannot be taken, so nothing was sent.").waitFor();
  assert.deepEqual((await alert.getByRole("listitem").allTextContents()).sort(), [
    '"castle.zip" is in downloads already.',
    '"notes.txt" is no archive, folder or sidecar, so it would not be imported.',
  ]);
  assert.deepEqual(namesOf(changes), ["POST /uploads"]);
  await button(page, "Close").click();
  await alert.waitFor({ state: "detached" });

  // A person can also make room for it.
  await dropOn(page, [castle]);
  await upload(page).getByText("This name cannot be taken, so nothing was sent.").waitFor();
  await rm(join(downloadsOf(site), "castle.zip"));
  await button(page, "Try Again").click();
  await told(page, /^castle\.zip was uploaded\./).waitFor();
});

test("AC-U81 a name that is changed is told with the new one", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const [path = ""] = await makeArchives(site, ["what.zip"]);
  // Not from the disk, because Windows could not have it there.
  const file = { name: "what?.zip", mimeType: "application/zip", buffer: await readFile(path) };
  await choose(page, "Choose Files", file);
  await told(page, "what?.zip is now what_.zip").waitFor();
  assert.deepEqual(await readdir(downloadsOf(site)), ["what_.zip"]);
});

test("AC-U82 a file that failed is sent again without the others", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [FULL]);
  const changes = noteChanges(page);
  const next = await holdFiles(page);
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip", "c.zip"]));
  const [a, b] = [await next("a.zip"), await next("b.zip")];
  const error = { code: "disk_full", message: "The disk is full, so this could not be stored." };
  await a.route.fulfill({ status: 507, json: { error } });
  const c = await next("c.zip");
  await rowOf(page, "a.zip").getByText(error.message).waitFor();
  await Promise.all([b.route.continue(), c.route.continue()]);
  await rowOf(page, "c.zip")
    .getByText(/^Arrived/)
    .waitFor();
  await rowOf(page, "b.zip")
    .getByText(/^Arrived/)
    .waitFor();
  assert.deepEqual(await readdir(downloadsOf(site)), []);
  await rowOf(page, "a.zip").getByRole("button", { name: "Send Again" }).click();
  await (await next("a.zip")).route.continue();
  await told(page, "a.zip and 2 more were uploaded.").waitFor();
  assert.deepEqual(namesOf(changes), [
    "POST /uploads",
    "PUT /uploads/:id/files a.zip",
    "PUT /uploads/:id/files b.zip",
    "PUT /uploads/:id/files c.zip",
    "PUT /uploads/:id/files a.zip",
    "POST /uploads/:id/commit",
  ]);
});

test("AC-U83 an upload goes on while other pages are shown", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const next = await holdFiles(page);
  await dropOn(page, await makeArchives(site, ["a.zip"]));
  const a = await next("a.zip");
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
  await a.route.continue();
  await site.output.waitFor(/^Imported → a\.zip /);
  await page.getByRole("link", { name: "Inbox" }).click();
  await told(page, /^a\.zip was uploaded\./).waitFor();
});

test(
  "AC-U83 leaving asks first, and closing the page drops the upload",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t);
    const next = await holdFiles(page);
    const asked: string[] = [];
    let answer: "accept" | "dismiss" = "dismiss";
    page.on("dialog", async (dialog) => {
      asked.push(dialog.type());
      await dialog[answer]();
    });
    // Without a click the browser asks nothing. Nothing is lost yet, so this asks nothing either.
    await page.getByRole("heading", { level: 1 }).click();
    await page.reload();
    assert.deepEqual(asked, []);

    await dropOn(page, await makeArchives(site, ["a.zip"]));
    await next("a.zip");
    await page.getByRole("heading", { level: 1 }).click();
    await page.evaluate("location.reload()").catch(() => {});
    await rowOf(page, "a.zip").waitFor();
    assert.deepEqual(asked, ["beforeunload"]);
    const folder = join(site.root, "library", ".satchel-tmp", "uploads");
    assert.equal((await readdir(folder)).length, 1, "It goes on.");

    answer = "accept";
    await page.close({ runBeforeUnload: true });
    await waitUntilDropped(site);
    assert.deepEqual(await readdir(downloadsOf(site)), []);
  },
);

test("AC-U84 logging out cancels the upload and asks nothing", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, { env: { UI_PASSWORD: PASSWORD } }, [UNAUTHORIZED]);
  await logIn(page);
  const next = await holdFiles(page);
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip"]));
  await next("a.zip");
  const asked: string[] = [];
  page.on("dialog", async (dialog) => {
    asked.push(dialog.type());
    await dialog.dismiss();
  });
  await page.getByRole("button", { name: "Log Out" }).click();
  await page.waitForURL(`${site.address}/`);
  await page.getByText("This library asks for a password.").waitFor();
  assert.deepEqual(asked, []);
  await waitUntilDropped(site);
  await logIn(page);
  await page.getByRole("link", { name: "Inbox" }).click();
  await button(page, "Choose Files").waitFor();
  assert.doesNotMatch(await page.content(), /[ab]\.zip/);
  assert.deepEqual(await readdir(downloadsOf(site)), []);
});

test("AC-U85 after a login the person goes on with what is missing", TEST_TIMEOUT, async (t) => {
  const env = { UI_PASSWORD: PASSWORD };
  const { site, page } = await openInbox(t, { env }, [UNAUTHORIZED, FAILED]);
  await logIn(page);
  const changes = noteChanges(page);
  const next = await holdFiles(page);
  // The last one is so large that the refusal comes while it is still being sent.
  const folder = await makeFiles(site, { "c.zip": "c".repeat(30_000_000) });
  const archives = await makeArchives(site, ["a.zip", "b.zip"]);
  await dropOn(page, [...archives, join(folder, "c.zip")]);
  for (const name of ["a.zip", "b.zip"]) {
    await (await next(name)).route.continue();
    await rowOf(page, name)
      .getByText(/^Arrived/)
      .waitFor();
  }
  const c = await next("c.zip");
  await page.context().clearCookies();
  await c.route.continue();
  await page.getByRole("dialog", { name: "Log In" }).waitFor();
  await page.unroute(FILE);
  const before = changes.length;
  await logIn(page);
  await button(page, "Go On").waitFor();
  assert.deepEqual(namesOf(changes.slice(before)), ["POST /login"], "Nothing goes on by itself.");
  await button(page, "Go On").click();
  await told(page, /^a\.zip and 2 more were uploaded\./).waitFor();
  assert.deepEqual(namesOf(changes.slice(before)), [
    "POST /login",
    "PUT /uploads/:id/files c.zip",
    "POST /uploads/:id/commit",
  ]);
});

test("AC-U85 a connection that breaks keeps what arrived", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [FAILED]);
  const next = await holdFiles(page);
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip"]));
  await (await next("a.zip")).route.continue();
  await rowOf(page, "a.zip")
    .getByText(/^Arrived/)
    .waitFor();
  await (await next("b.zip")).route.abort("connectionreset");
  await upload(page)
    .getByText(/^Satchel cannot be reached\..* What has arrived stays/)
    .waitFor();
  await button(page, "Go On").click();
  await (await next("b.zip")).route.continue();
  await told(page, /^a\.zip and 1 more were uploaded\./).waitFor();
});

test("AC-U86 a folder that cannot be read is named and nothing is uploaded", {
  ...TEST_TIMEOUT,
  skip: !CAN_DENY_READING,
}, async (t) => {
  const { site, page } = await openInbox(t);
  const changes = noteChanges(page);
  const folder = await makeFiles(site, { "Forest/a.dat": "a", "Forest/locked/b.dat": "b" });
  const locked = join(folder, "Forest", "locked");
  const paths = [join(folder, "Forest"), ...(await makeArchives(site, ["a.zip"]))];
  denyReading(locked);
  try {
    await dropOn(page, paths);
    await upload(page).getByRole("alert").getByText("Forest/locked", { exact: true }).waitFor();
    await upload(page).getByRole("heading", { name: "Nothing was uploaded" }).waitFor();
  } finally {
    allowReading(locked);
  }
  assert.deepEqual(changes, []);
});

test("AC-U86 empty folders are told", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const folder = await makeFiles(site, { "Forest/a.dat": "a" });
  await mkdir(join(folder, "Forest", "empty"));
  await mkdir(join(folder, "Nothing"));
  await dropOn(page, [join(folder, "Nothing")]);
  await upload(page).getByRole("heading", { name: "There is nothing to upload" }).waitFor();
  const next = await holdFiles(page);
  await dropOn(page, [join(folder, "Forest"), join(folder, "Nothing")]);
  const file = await next("Forest/a.dat");
  await upload(page)
    .getByText(/^2 empty folders are left out/)
    .waitFor();
  await file.route.continue();
  await told(page, /^Forest was uploaded\..*2 empty folders were left out/).waitFor();
});

test("AC-U86 a file that is gone is no server that is gone", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [FAILED]);
  const [a = ""] = await makeArchives(site, ["a.zip"]);
  const opened = deferred();
  await page.route("**/api/v1/uploads", async (route) => {
    await opened.promise;
    await route.continue();
  });
  await dropOn(page, [a]);
  await upload(page).getByRole("heading", { name: "Checking the names of a.zip" }).waitFor();
  await rm(a);
  opened.resolve();
  await rowOf(page, "a.zip")
    .getByText(/^The browser cannot read this file/)
    .waitFor();
  assert.equal(await page.getByText("Satchel cannot be reached").count(), 0);
});

test("AC-U87 an upload that the server dropped is started over", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [/404 \(Not Found\)/]);
  const changes = noteChanges(page);
  const next = await holdFiles(page);
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip"]));
  const [a, b] = [await next("a.zip"), await next("b.zip")];
  const { pathname } = new URL(a.route.request().url());
  const dropped = await fetch(`${site.address}${pathname.replace(/\/files$/, "")}`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Origin: site.address },
    body: "{}",
  });
  assert.equal(dropped.status, 204);
  await a.route.continue();
  await upload(page).getByText("Satchel does not have this upload any more.").waitFor();
  // The page gave this one up itself.
  await b.route.abort().catch(() => {});
  await page.unroute(FILE);
  await button(page, "Start Over").click();
  await told(page, /^a\.zip and 1 more were uploaded\./).waitFor();
  assert.equal(namesOf(changes).filter((name) => name === "POST /uploads").length, 2);
});

test("AC-U88 many files show the total and no line for each", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const files = Array.from({ length: 3000 }, (_, index) => [`Forest/${index}.dat`, "x"] as const);
  const folder = await makeFiles(site, Object.fromEntries(files));
  const commit = deferred();
  await page.route(COMMIT, async (route) => {
    await commit.promise;
    await route.continue();
  });
  const next = await holdFiles(page);
  await dropOn(page, [join(folder, "Forest")]);
  await upload(page)
    .getByText(/^0 of 3,000 files arrived, 0 bytes of 2.9 KB sent$/)
    .waitFor();
  const rows = upload(page).getByRole("list", { name: "Files" }).getByRole("listitem");
  assert.equal(await rows.count(), 2);
  const names = await rows.locator("bdi").allTextContents();
  const held = await Promise.all(names.map((name) => next(name)));
  await page.unroute(FILE);
  for (const { route } of held) await route.continue();
  await upload(page).getByRole("heading", { name: "Adding Forest" }).waitFor({ timeout: 50_000 });
  assert.equal(await rows.count(), 0);
  commit.resolve();
  await told(page, /^Forest was uploaded\./).waitFor();
  assert.equal((await readdir(join(downloadsOf(site), "Forest"))).length, 3000);
});

test("AC-U89 what is dropped meanwhile waits for its turn", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const next = await holdFiles(page);
  const [a = "", b = ""] = await makeArchives(site, ["a.zip", "b.zip"]);
  await dropOn(page, [a]);
  const first = await next("a.zip");
  await dropOn(page, [b]);
  await upload(page).getByRole("heading", { name: "b.zip waits for another upload" }).waitFor();
  await first.route.continue();
  await (await next("b.zip")).route.continue();
  await told(page, /^b\.zip was uploaded\./).waitFor();
  assert.deepEqual((await readdir(downloadsOf(site))).sort(), ["a.zip", "b.zip"]);
});

test("AC-U90 an upload that is too large as a whole says why", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, { env: { EXTRACT_MAX_BYTES: "1000" } }, [
    /413 \(Payload Too Large\)|400 \(Bad Request\)/,
  ]);
  const folder = await makeFiles(site, { "big.zip": "x".repeat(2000) });
  await dropOn(page, [join(folder, "big.zip")]);
  await upload(page)
    .getByText(/more than the limit of 1000\. EXTRACT_MAX_BYTES raises it/)
    .waitFor();
  await button(page, "Close").click();

  // Made in the page, because so many files take long to write. A real list of them would, too.
  const dropMany = (count: number, name: string) =>
    page.evaluate(`(() => {
      const input = document.querySelector("input[type=file]");
      const value = Array.from({ length: ${count} }, (_, n) => new File([], "${name}" + n + ".zip"));
      Object.defineProperty(input, "files", { value, configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      delete input.files;
    })()`);
  const alert = upload(page).getByRole("alert");
  await dropMany(50_001, "a");
  await alert.getByText(/50000|50,000/).waitFor();
  await button(page, "Close").click();
  await dropMany(20_000, "a".repeat(120));
  await alert.getByText("The request has more than 2 MiB.").waitFor();
  assert.equal(await page.getByText("Satchel cannot be reached").count(), 0);
});
