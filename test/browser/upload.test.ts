import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";

import type { FileChooser, Locator, Page, Request, Route } from "playwright-core";

import { allowReading, CAN_DENY_READING, denyReading } from "../support/access.ts";
import { writeZip } from "../support/archives.ts";
import { type BadConnection, openBadConnection } from "../support/bad-connection.ts";
import { openSite, type Site, type SiteOptions } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { dragOver, dropOn } from "../support/drop-files.ts";
import { sidecarJson } from "../support/sidecars.ts";
import { tree } from "../support/workspace.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const PASSWORD = "correct horse";
const OPEN = "**/api/v1/uploads";
const FILE = "**/api/v1/uploads/*/files?*";
const COMMIT = "**/api/v1/uploads/*/commit";
const UNAUTHORIZED = /401 \(Unauthorized\)/;
const CONFLICT = /409 \(Conflict\)/;
const NOT_FOUND = /404 \(Not Found\)/;
const TOO_LARGE = /413 \(Payload Too Large\)/;
const FULL = /507 \(Insufficient Storage\)/;
const FAILED = /net::ERR_|Failed to load resource/;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const PUT_FILE = /^PUT \/api\/v1\/uploads\//;
const POST_COMMIT = /^POST \/api\/v1\/uploads\/[^/]+\/commit/;

const upload = (page: Page) => page.getByRole("region", { name: "Upload" });
/** The part of the page about what was dropped together. */
const partOf = (page: Page, heading: string | RegExp) =>
  upload(page)
    .getByRole("group")
    .filter({ has: page.getByRole("heading", { name: heading }) });
const button = (within: Page | Locator, name: string) =>
  within.getByRole("button", { name, exact: true });
const rowOf = (page: Page, list: "Files" | "Not Added", path: string) =>
  upload(page)
    .getByRole("list", { name: list })
    .getByRole("listitem")
    .filter({ has: page.getByText(path, { exact: true }) });
const told = (page: Page, text: string | RegExp) =>
  upload(page).getByRole("status").getByText(text);
const downloadsOf = ({ root }: Site): string => join(root, "library", "downloads");
const visibleIn = async (site: Site): Promise<string[]> =>
  (await readdir(downloadsOf(site))).filter((name) => !name.startsWith(".")).sort();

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
      await mkdir(dirname(path), { recursive: true });
      await writeZip(path, { [`${basename(name)}.dat`]: name });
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

/** Opens the Inbox through something that loses what a test tells it to. */
async function openBadly(
  t: TestContext,
): Promise<{ readonly site: Site; readonly page: Page; readonly connection: BadConnection }> {
  const site = await openSite(t);
  const connection = await openBadConnection(t, site.address);
  const page = await site.open("/inbox", { baseURL: connection.address, expected: [FAILED] });
  return { site, page, connection };
}

/** Moves the clock of the page on, a step at a time, until something is there. */
async function passUntil(page: Page, stepMs: number, found: Locator): Promise<number> {
  for (let passed = 0; ; passed += stepMs) {
    if ((await found.count()) > 0) return passed;
    await page.clock.fastForward(stepMs);
    await new Promise((done) => setTimeout(done, 50));
  }
}

/** Clicks twice as fast as a person does, at the same place, whatever is there by then. */
async function clickTwice(target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  assert.ok(box);
  const { mouse } = target.page();
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await mouse.click(x, y);
  await new Promise((done) => setTimeout(done, 120));
  await mouse.click(x, y);
}

test(
  "AC-U3 each file shows its progress, and what is cancelled leaves nothing",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t);
    // Large enough that a part of it is on its way while the rest waits.
    const folder = await makeFiles(site, { "big.zip": "x".repeat(30_000_000) });
    const [small = ""] = await makeArchives(site, ["small.zip"]);
    const session = await page.context().newCDPSession(page);
    await session.send("Network.enable");
    const slow = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 2e6 };
    await session.send("Network.emulateNetworkConditions", slow);
    await dropOn(page, [join(folder, "big.zip"), small]);
    await partOf(page, "Uploading big.zip and 1 more").waitFor();
    await upload(page)
      .getByText(/^1 of 2 added, 1 of 2 files arrived, /)
      .waitFor();
    const bar = page.getByRole("progressbar", { name: "Progress of big.zip" });
    await rowOf(page, "Files", "big.zip")
      .getByText(/^[1-9][\d.]* MB of 28.6 MB$/)
      .waitFor({ timeout: 30_000 });
    const [value, max] = [await bar.getAttribute("value"), await bar.getAttribute("max")];
    assert.ok(Number(value) > 0 && Number(value) < 30_000_000, `${value}`);
    assert.equal(max, "30000000");
    await page.getByRole("progressbar", { name: "The whole upload" }).waitFor();

    await button(upload(page), "Cancel").click();
    await upload(page).getByText("Cancel what is not added yet? What was added stays.").waitFor();
    await button(upload(page), "Cancel Upload").click();
    await told(page, /^It was cancelled\. 1 of 2 was added, and 1 was not\. The import/).waitFor();
    await waitUntilDropped(site);
    assert.deepEqual(await visibleIn(site), ["small.zip"]);
    // The button that was used is gone, so the keyboard goes on in this part of the page.
    await upload(page).locator("[role=group]:focus").waitFor();
    await button(upload(page), "Close").click();
    assert.equal(await upload(page).getByRole("group").count(), 0);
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
    await partOf(page, "Upload of Forest").waitFor();
    await told(page, /^It was added\. The import goes on by itself/).waitFor();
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
  await told(page, /^All 2 were added\./).waitFor();
  await choose(page, "Choose Folder", join(folder, "Forest"));
  await told(page, /^It was added\./).waitFor();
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

test("AC-U81 dropping the same again brings only what is missing", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [CONFLICT]);
  const archives = await makeArchives(site, ["a.zip", "b.zip", "c.zip", "d.zip", "e.zip"]);
  await writeFile(`${archives[4]}.satchel.json`, JSON.stringify(sidecarJson({ name: "E" })));
  const all = [...archives, `${archives[4]}.satchel.json`];
  // As after an interruption, some are there already.
  await dropOn(page, [...archives.slice(0, 3)]);
  await told(page, "All 3 were added.").waitFor();
  const changes = noteChanges(page);
  const folder = await makeFiles(site, { "notes.txt": "n" });
  await dropOn(page, [...all, join(folder, "notes.txt")]);
  await told(
    page,
    "2 of 6 were added, and 4 were not. Of those, 3 were there already and 1 was refused.",
  ).waitFor();
  await upload(page)
    .getByText("3 names were in downloads already: a.zip, b.zip, c.zip. Only names were compared.")
    .waitFor();
  const reason = '"notes.txt" is no archive, folder or sidecar, so it would not be imported.';
  await rowOf(page, "Not Added", "notes.txt").getByText(reason).waitFor();
  const sent = namesOf(changes).filter((name) => name.startsWith("PUT"));
  assert.deepEqual(sent.sort(), [
    "PUT /uploads/:id/files d.zip",
    "PUT /uploads/:id/files e.zip",
    "PUT /uploads/:id/files e.zip.satchel.json",
  ]);
  const there = ["a.zip", "b.zip", "c.zip", "d.zip", "e.zip", "e.zip.satchel.json"];
  assert.deepEqual(await visibleIn(site), there);
});

test("AC-U81 the page says that it compares only names", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [CONFLICT]);
  const folder = await makeFiles(site, { "Forest/a.dat": "a" });
  const [cave = ""] = await makeArchives(site, ["cave.zip"]);
  await dropOn(page, [join(folder, "Forest")]);
  await told(page, /^It was added\./).waitFor();
  await makeFiles(site, { "Forest/new.dat": "n" });
  await dropOn(page, [join(folder, "Forest")]);
  const taken = "It was not added, because its name is in downloads already.";
  const lost = "so what is new in the folder was not added.";
  await told(page, `${taken} Only the name was compared, ${lost}`).waitFor();

  // The name is taken while the file is under way, so it cannot say that nothing was sent.
  const next = await holdFiles(page);
  await dropOn(page, [cave]);
  const { route } = await next("cave.zip");
  await writeFile(join(downloadsOf(site), "cave.zip"), "of somebody else");
  await route.continue();
  await told(page, `${taken} Only the name was compared.`).waitFor();

  await dropOn(page, [join(folder, "Forest"), cave]);
  await upload(page)
    .getByText(
      "2 names were in downloads already: Forest, cave.zip. Only names were compared, so what is new in a folder was not added.",
    )
    .waitFor();
});

test(
  "AC-U124 AC-U125 a folder of archives is split, and can be sent again",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t, {}, [CONFLICT]);
    await makeArchives(site, ["All/north/walls.zip", "All/south/walls.zip", "All/south/doors.zip"]);
    const folder = await makeFiles(site, {
      "All/.DS_Store": "junk",
      "All/south/doors.zip.satchel.json": JSON.stringify(sidecarJson({ name: "Old Doors" })),
      "All/tiles/grass.dat": "g",
      "All/tiles.satchel.json": JSON.stringify(sidecarJson({ name: "Tiles" })),
    });
    const all = join(folder, "All");
    await choose(page, "Choose Folder", all);
    await told(page, "3 of 4 were added, and 1 was not. Of those, 1 was refused.").waitFor();
    await upload(page)
      .getByText("The archives go to the top of downloads, without the folders that they were in.")
      .waitFor();
    const twice = rowOf(page, "Not Added", "walls.zip");
    await twice
      .getByText(/"All\/(north|south)\/walls\.zip".*"All\/(north|south)\/walls\.zip"/)
      .waitFor();
    assert.equal(await button(twice, "Send Again").count(), 0);
    const there = [
      "doors.zip",
      "doors.zip.satchel.json",
      "tiles",
      "tiles.satchel.json",
      "walls.zip",
    ];
    assert.deepEqual(await visibleIn(site), there);
    await site.output.waitForCount(/^Imported/, 3);
    const packs = await site.ctx.db.selectFrom("packs").select("name").orderBy("name").execute();
    assert.deepEqual(
      packs.map(({ name }) => name),
      ["Old Doors", "Tiles", "Walls"],
    );

    await button(upload(page), "Close").click();
    await makeArchives(site, ["All/deep/er/new.zip"]);
    const changes = noteChanges(page);
    await dropOn(page, [all]);
    await told(
      page,
      "1 of 5 was added, and 4 were not. Of those, 3 were there already and 1 was refused.",
    ).waitFor();
    const sent = namesOf(changes).filter((name) => name.startsWith("PUT"));
    assert.deepEqual(sent, ["PUT /uploads/:id/files new.zip"]);
    assert.deepEqual(await visibleIn(site), [...there, "new.zip"].sort());
  },
);

test("AC-U118 changed names and outcomes stay until they are closed", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const [path = "", other = ""] = await makeArchives(site, ["what.zip", "other.zip"]);
  // Not from the disk, because Windows could not have it there. AC-U81 wants the new name told.
  const file = { name: "what?.zip", mimeType: "application/zip", buffer: await readFile(path) };
  await choose(page, "Choose Files", file);
  await dropOn(page, [other]);
  await partOf(page, "Upload of other.zip").waitFor();
  const changed = partOf(page, "Upload of what?.zip");
  await changed.getByText("what?.zip is now what_.zip").waitFor();
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "Library" }).waitFor();
  await page.getByRole("link", { name: "Inbox" }).click();
  await changed.getByText("what?.zip is now what_.zip").waitFor();
  await button(changed, "Close").click();
  await changed.waitFor({ state: "detached" });
  await partOf(page, "Upload of other.zip").waitFor();
  assert.deepEqual(await visibleIn(site), ["other.zip", "what_.zip"]);
});

test("AC-U82 one that fails among many holds up no other", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [FAILED]);
  const names = Array.from({ length: 40 }, (_, n) => `pack-${String(n).padStart(2, "0")}.zip`);
  const archives = await makeArchives(site, names);
  const bad = archives[7] ?? "";
  const data = await readFile(bad);
  const opened = deferred();
  await page.route(OPEN, async (route) => {
    await opened.promise;
    await route.continue();
  });
  await dropOn(page, archives);
  await partOf(page, "Uploading pack-00.zip and 39 more").waitFor();
  // It goes away after the browser took it.
  await rm(bad);
  opened.resolve();
  await told(page, "39 of 40 were added, and 1 was not. Of those, 1 failed.").waitFor();
  const row = rowOf(page, "Not Added", "pack-07.zip");
  await row.getByText(/^The browser cannot read this file/).waitFor();
  assert.equal(await page.getByText("Satchel cannot be reached").count(), 0);
  assert.deepEqual(
    await visibleIn(site),
    names.filter((name) => name !== "pack-07.zip"),
  );
  await waitUntilDropped(site);

  // Only this one is chosen again.
  await writeFile(bad, data);
  await dropOn(page, [bad]);
  await told(page, /^It was added\./).waitFor();
  assert.deepEqual(await visibleIn(site), names);
});

test("AC-U82 one that failed is sent again without the others", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [/500 \(Internal/]);
  const changes = noteChanges(page);
  let isWrong = true;
  await page.route(FILE, async (route) => {
    const isBad = isWrong && route.request().url().endsWith("a.zip");
    const error = { code: "internal", message: "Something went wrong in Satchel." };
    await (isBad ? route.fulfill({ status: 500, json: { error } }) : route.continue());
  });
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip", "c.zip"]));
  await told(page, "2 of 3 were added, and 1 was not. Of those, 1 failed.").waitFor();
  isWrong = false;
  const row = rowOf(page, "Not Added", "a.zip");
  await row.getByText("Something went wrong in Satchel.").waitFor();
  await button(row, "Send Again").click();
  await told(page, "All 3 were added.").waitFor();
  // It keeps its place in the list, so that nothing moves under the pointer.
  await row.getByText("Added", { exact: true }).waitFor();
  const sent = namesOf(changes).filter((name) => name.startsWith("PUT"));
  assert.deepEqual(
    sent.sort(),
    ["a", "a", "b", "c"].map((n) => `PUT /uploads/:id/files ${n}.zip`),
  );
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
  await partOf(page, "Upload of a.zip").waitFor();
  await told(page, /^It was added\./).waitFor();
});

test(
  "AC-U83 leaving asks first, and closing the page drops the upload",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t, {}, [FAILED]);
    const asked: string[] = [];
    let answer: "accept" | "dismiss" = "dismiss";
    page.on("dialog", async (dialog) => {
      asked.push(dialog.type());
      await dialog[answer]();
    });
    const leave = async (): Promise<void> => {
      await page.getByRole("heading", { level: 1 }).click();
      await page.evaluate("location.reload()").catch(() => {});
    };
    // Without a click the browser asks nothing. Nothing is lost yet, so this asks nothing either.
    await page.getByRole("heading", { level: 1 }).click();
    await page.reload();
    assert.deepEqual(asked, []);

    // Also while it only waits for its next try, and nothing is being sent.
    await page.route(OPEN, (route) => route.abort("connectionrefused"));
    await dropOn(page, await makeArchives(site, ["a.zip"]));
    await told(page, "There was no answer. The page tries again by itself.").waitFor();
    await leave();
    assert.deepEqual(asked, ["beforeunload"]);

    const next = await holdFiles(page);
    await page.unroute(OPEN);
    await page.clock.fastForward(MINUTE);
    await next("a.zip");
    await leave();
    await rowOf(page, "Files", "a.zip").waitFor();
    assert.deepEqual(asked, ["beforeunload", "beforeunload"]);
    const folder = join(site.root, "library", ".satchel-tmp", "uploads");
    assert.equal((await readdir(folder)).length, 1, "It goes on.");

    answer = "accept";
    await page.close({ runBeforeUnload: true });
    await waitUntilDropped(site);
    assert.deepEqual(await visibleIn(site), []);
  },
);

test("AC-U84 logging out cancels the upload and asks nothing", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, { env: { UI_PASSWORD: PASSWORD } }, [UNAUTHORIZED]);
  await logIn(page);
  const next = await holdFiles(page);
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip", "c.zip"]));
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
  await button(upload(page), "Choose Files").waitFor();
  assert.doesNotMatch(await page.content(), /[abc]\.zip/);
  assert.deepEqual(await visibleIn(site), []);
});

test("AC-U85 after a login the person goes on with what is missing", TEST_TIMEOUT, async (t) => {
  const env = { UI_PASSWORD: PASSWORD };
  const { site, page } = await openInbox(t, { env }, [UNAUTHORIZED, FAILED]);
  await logIn(page);
  const changes = noteChanges(page);
  const next = await holdFiles(page);
  // It is so large that the refusal comes while it is still being sent.
  const folder = await makeFiles(site, {
    "big.zip": "x".repeat(30_000_000),
    "big.zip.satchel.json": "{}",
  });
  await dropOn(page, [join(folder, "big.zip.satchel.json"), join(folder, "big.zip")]);
  const [sidecar, big] = [await next("big.zip.satchel.json"), await next("big.zip")];
  await sidecar.route.continue();
  await upload(page)
    .getByText(/^1 of 2 files arrived/)
    .waitFor();
  await dropOn(page, await makeArchives(site, ["later.zip"]));
  const small = await next("later.zip");
  await page.context().clearCookies();
  await big.route.continue();
  await page.getByRole("dialog", { name: "Log In" }).waitFor();
  await small.route.continue();
  await page.unroute(FILE);
  await upload(page)
    .getByText(/^Your session has ended\. Log in, and then go on\./)
    .waitFor();
  const before = changes.length;
  await logIn(page);
  await page.clock.fastForward(5 * MINUTE);
  assert.deepEqual(namesOf(changes.slice(before)), ["POST /login"], "Nothing goes on by itself.");
  await button(upload(page), "Go On").click();
  for (const name of ["big.zip", "later.zip"]) {
    await partOf(page, `Upload of ${name}`)
      .getByText(/^It was added\./)
      .waitFor();
  }
  assert.deepEqual(namesOf(changes.slice(before)).sort(), [
    "POST /login",
    "POST /uploads/:id/commit",
    "POST /uploads/:id/commit",
    "PUT /uploads/:id/files big.zip",
    "PUT /uploads/:id/files later.zip",
  ]);
});

test("AC-U86 a folder that cannot be read is refused, and the others go on", {
  ...TEST_TIMEOUT,
  skip: !CAN_DENY_READING,
}, async (t) => {
  const { site, page } = await openInbox(t);
  const folder = await makeFiles(site, { "Forest/a.dat": "a", "Forest/locked/b.dat": "b" });
  const locked = join(folder, "Forest", "locked");
  const paths = [join(folder, "Forest"), ...(await makeArchives(site, ["a.zip"]))];
  denyReading(locked);
  try {
    await dropOn(page, paths);
    await rowOf(page, "Not Added", "Forest")
      .getByText(/^The browser cannot read "Forest\/locked"\./)
      .waitFor();
    await told(page, "1 of 2 was added, and 1 was not. Of those, 1 was refused.").waitFor();
  } finally {
    allowReading(locked);
  }
  assert.deepEqual(await visibleIn(site), ["a.zip"]);
});

test("AC-U86 empty folders are told", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const folder = await makeFiles(site, { "Forest/a.dat": "a" });
  await mkdir(join(folder, "Forest", "empty"));
  await mkdir(join(folder, "Nothing"));
  await dropOn(page, [join(folder, "Nothing")]);
  await partOf(page, "There is nothing to upload").waitFor();
  await dropOn(page, [join(folder, "Forest"), join(folder, "Nothing")]);
  const part = partOf(page, "Upload of Forest");
  await part.getByText(/^2 empty folders were left out/).waitFor();
});

test(
  "AC-U87 AC-U113 a restart in the middle ends with every file there",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page } = await openInbox(t, {}, [NOT_FOUND, FAILED]);
    const changes = noteChanges(page);
    const next = await holdFiles(page);
    const names = ["a.zip", "b.zip", "c.zip", "d.zip", "e.zip"];
    await dropOn(page, await makeArchives(site, names));
    await (await next("a.zip")).route.continue();
    await upload(page)
      .getByText(/^1 of 5 added/)
      .waitFor();
    const [b, c] = [await next("b.zip"), await next("c.zip")];
    await site.restart(async () => {
      await b.route.continue();
      await told(page, "There was no answer. The page tries again by itself.").waitFor();
      await page.clock.fastForward(2 * SECOND);
      await page.clock.fastForward(5 * SECOND);
    });
    // This one only hears from the new server, which does not know it.
    await c.route.continue();
    await page.unroute(FILE);
    await passUntil(page, 5 * SECOND, told(page, "All 5 were added."));
    assert.deepEqual(await visibleIn(site), names);
    const opened = namesOf(changes).filter((name) => name === "POST /uploads");
    assert.ok(opened.length >= 7, "Both that were lost began anew.");
    await waitUntilDropped(site);
  },
);

test(
  "AC-U114 AC-U110 a connection that goes silent in a file is given up",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page, connection } = await openBadly(t);
    const content = "x".repeat(30_000_000);
    const folder = await makeFiles(site, { "Forest/big.dat": content });
    const silent = connection.goSilent(PUT_FILE, 5_000_000);
    await dropOn(page, [join(folder, "Forest")]);
    await silent;
    // The server still waits for the rest of it, because nobody told it either.
    const note = told(page, "There was no answer. The page tries again by itself.");
    await page.clock.fastForward(MINUTE);
    assert.equal(await note.count(), 0, "A minute is not long.");
    await page.clock.fastForward(2 * MINUTE);
    await note.waitFor();
    await page.clock.fastForward(2 * SECOND);
    await told(page, /^It was added\./).waitFor({ timeout: 30_000 });
    assert.deepEqual(await tree(downloadsOf(site)), { "Forest/big.dat": content });
  },
);

test("AC-U114 a proxy may take 15 minutes to pass on a file", TEST_TIMEOUT, async (t) => {
  const { site, page, connection } = await openBadly(t);
  // The browser could send all of it, and nothing of it comes out at the other end.
  const silent = connection.goSilent(PUT_FILE, 0);
  await dropOn(page, await makeArchives(site, ["a.zip"]));
  await silent;
  const row = rowOf(page, "Files", "a.zip");
  await row.getByText(/^(\d+) bytes of \1 bytes$/).waitFor();
  const note = told(page, "There was no answer. The page tries again by itself.");
  await page.clock.fastForward(14 * MINUTE);
  assert.equal(await note.count(), 0);
  await page.clock.fastForward(2 * MINUTE);
  await note.waitFor();
  await page.clock.fastForward(2 * SECOND);
  await told(page, /^It was added\./).waitFor();
  assert.deepEqual(await visibleIn(site), ["a.zip"]);
});

test("AC-U123 a file whose answer was lost is not sent again", TEST_TIMEOUT, async (t) => {
  const { site, page, connection } = await openBadly(t);
  const changes = noteChanges(page);
  const getAnswers = connection.loseAnswers(PUT_FILE);
  await dropOn(page, await makeArchives(site, ["a.zip"]));
  await told(page, "There was no answer. The page tries again by itself.").waitFor();
  getAnswers();
  await page.clock.fastForward(2 * SECOND);
  await told(page, /^It was added\./).waitFor();
  assert.deepEqual(namesOf(changes), [
    "POST /uploads",
    "PUT /uploads/:id/files a.zip",
    "POST /uploads/:id/commit",
  ]);
});

test(
  "AC-U112 AC-U111 the answer to a commit that is lost is asked for again",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page, connection } = await openBadly(t);
    const changes = noteChanges(page);
    const getAnswers = connection.loseAnswers(POST_COMMIT);
    await dropOn(page, await makeArchives(site, ["a.zip"]));
    await told(page, "There was no answer. The page tries again by itself.").waitFor();
    getAnswers();
    await page.clock.fastForward(2 * SECOND);
    await told(page, /^It was added\./).waitFor();
    assert.deepEqual(await visibleIn(site), ["a.zip"]);
    assert.equal(namesOf(changes).filter((name) => name.startsWith("PUT")).length, 1);
  },
);

test(
  "AC-U112 after a lost commit and a restart the page does not guess",
  TEST_TIMEOUT,
  async (t) => {
    const { site, page, connection } = await openBadly(t);
    const changes = noteChanges(page);
    const getAnswers = connection.loseAnswers(POST_COMMIT);
    await dropOn(page, await makeArchives(site, ["a.zip"]));
    await told(page, "There was no answer. The page tries again by itself.").waitFor();
    getAnswers();
    await site.restart();
    const row = rowOf(page, "Not Added", "a.zip");
    const unsure = row.getByText("It may have been added. Look under Recent Activity.");
    await passUntil(page, 5 * SECOND, unsure);
    const before = changes.length;
    await page.clock.fastForward(10 * MINUTE);
    assert.equal(changes.length, before, "It is not sent again by itself.");
    assert.equal(await button(row, "Send Again").count(), 0);
    assert.deepEqual(await visibleIn(site), ["a.zip"]);
  },
);

test("AC-U115 a full disk waits for the person", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [FULL]);
  let isFull = true;
  const error = { code: "disk_full", message: "The disk is full, so this could not be stored." };
  await page.route(COMMIT, (route) =>
    isFull ? route.fulfill({ status: 507, json: { error } }) : route.continue(),
  );
  await dropOn(page, await makeArchives(site, ["a.zip", "b.zip", "c.zip"]));
  const alert = upload(page).getByRole("alert");
  await alert.getByText("The disk is full, so this could not be stored. Make room").waitFor();
  await partOf(page, "The upload of a.zip and 2 more needs you").waitFor();
  isFull = false;
  await button(alert, "Go On").click();
  await told(page, "All 3 were added.").waitFor();
});

test("AC-U116 two fast clicks do no more than one", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, {}, [/500 \(Internal/, FULL]);
  const error = { code: "internal", message: "It went wrong." };
  const full = { code: "disk_full", message: "The disk is full." };
  let answer: "wrong" | "full" | "good" = "wrong";
  const held: Route[] = [];
  let isHolding = false;
  await page.route(FILE, async (route) => {
    if (isHolding) held.push(route);
    else if (answer === "wrong") await route.fulfill({ status: 500, json: { error } });
    else if (answer === "full") await route.fulfill({ status: 507, json: { error: full } });
    else await route.continue();
  });
  const names = ["a.zip", "b.zip", "c.zip"];
  await dropOn(page, await makeArchives(site, names));
  const failed = upload(page).getByText("Failed", { exact: true });
  await told(page, /^0 of 3 were added, and 3 were not\. Of those, 3 failed\./).waitFor();

  // The rows below it have the same button.
  isHolding = true;
  await clickTwice(button(rowOf(page, "Not Added", "a.zip"), "Send Again"));
  await rowOf(page, "Files", "a.zip").waitFor();
  assert.deepEqual([await failed.count(), held.length], [2, 1]);

  // "Cancel" asks, and the second click is no answer.
  const question = upload(page).getByText("Cancel what is not added yet?");
  const part = partOf(page, /a\.zip and 2 more/);
  await page.evaluate("0");
  answer = "good";
  isHolding = false;
  await held.shift()?.continue();
  await told(page, "1 of 3 was added, and 2 were not.").waitFor();
  isHolding = true;
  await clickTwice(button(part, "Send All Again"));
  await rowOf(page, "Files", "b.zip").waitFor();
  await rowOf(page, "Files", "c.zip").waitFor();
  assert.equal(held.length, 2);
  await clickTwice(button(part, "Cancel"));
  await question.waitFor();
  await partOf(page, /^Uploading a\.zip/).waitFor();
  await clickTwice(button(part, "Keep Going"));
  await question.waitFor({ state: "detached" });
  await partOf(page, /^Uploading a\.zip/).waitFor();

  // "Go On" goes away with its text, and what is below moves up.
  answer = "full";
  isHolding = false;
  for (const route of held.splice(0)) {
    await route.fulfill({ status: 507, json: { error: full } });
  }
  await button(part, "Go On").waitFor();
  isHolding = true;
  await clickTwice(button(part, "Go On"));
  await rowOf(page, "Files", "b.zip").waitFor();
  assert.equal(held.length, 2);

  await button(part, "Cancel").click();
  await question.waitFor();
  await clickTwice(button(part, "Cancel Upload"));
  await told(page, /^It was cancelled\. 1 of 3 was added, and 2 were not\./).waitFor();

  // The part below moves to the place of the one that is closed.
  answer = "good";
  isHolding = false;
  await dropOn(page, await makeArchives(site, ["d.zip"]));
  await partOf(page, "Upload of d.zip").waitFor();
  await clickTwice(button(part, "Close"));
  await part.waitFor({ state: "detached" });
  assert.equal(await upload(page).getByRole("group").count(), 1);
  await partOf(page, "Upload of d.zip").waitFor();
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
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  const names = await rows.locator("bdi").allTextContents();
  const held = await Promise.all(names.map((name) => next(name)));
  await page.unroute(FILE);
  for (const { route } of held) await route.continue();
  await upload(page)
    .getByText(/^3,000 of 3,000 files arrived/)
    .waitFor({ timeout: 50_000 });
  assert.equal(await rows.count(), 0);
  commit.resolve();
  await told(page, /^It was added\./).waitFor();
  assert.equal((await readdir(join(downloadsOf(site), "Forest"))).length, 3000);
});

test("AC-U89 what is dropped meanwhile waits for its turn", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t);
  const next = await holdFiles(page);
  const [a = "", b = "", c = ""] = await makeArchives(site, ["a.zip", "b.zip", "c.zip"]);
  await dropOn(page, [a, b]);
  const first = [await next("a.zip"), await next("b.zip")];
  await dropOn(page, [c]);
  await partOf(page, "c.zip waits for another upload").waitFor();
  for (const { route } of first) await route.continue();
  await (await next("c.zip")).route.continue();
  await partOf(page, "Upload of c.zip").waitFor();
  assert.deepEqual(await visibleIn(site), ["a.zip", "b.zip", "c.zip"]);
});

test("AC-U90 one that is too large says why, and the others go on", TEST_TIMEOUT, async (t) => {
  const { site, page } = await openInbox(t, { env: { EXTRACT_MAX_BYTES: "1000" } }, [
    TOO_LARGE,
    /400 \(Bad Request\)/,
  ]);
  const folder = await makeFiles(site, { "big.zip": "x".repeat(2048) });
  const next = await holdFiles(page);
  await dropOn(page, [...(await makeArchives(site, ["small.zip"])), join(folder, "big.zip")]);
  const small = await next("small.zip");
  // It is told although nothing has arrived yet.
  await rowOf(page, "Not Added", "big.zip")
    .getByText(
      "This has 2 KB, and an archive or folder may have at most 1,000 bytes. EXTRACT_MAX_BYTES raises the limit.",
    )
    .waitFor();
  await small.route.continue();
  await told(page, "1 of 2 was added, and 1 was not. Of those, 1 was refused.").waitFor();
  await button(upload(page), "Close").click();

  // Made in the page, because so many files take long to write. A real list of them would, too.
  const dropMany = (count: number, name: string) =>
    page.evaluate(`(() => {
      const input = document.querySelector("input[webkitdirectory]");
      const value = Array.from({ length: ${count} }, (_, n) => {
        const file = new File([], "${name}" + n + ".dat");
        Object.defineProperty(file, "webkitRelativePath", { value: "Forest/" + file.name });
        return file;
      });
      Object.defineProperty(input, "files", { value, configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
      delete input.files;
    })()`);
  const row = rowOf(page, "Not Added", "Forest");
  await dropMany(50_001, "a");
  await row
    .getByText(/^This has 50,001 files, and a folder may have at most 50,000 files\./)
    .waitFor();
  await button(upload(page), "Close").click();
  await dropMany(20_000, "a".repeat(120));
  await row
    .getByText(/^This has 20,000 files, and the list of their names has more than 2 MB\./)
    .waitFor();
  assert.equal(await page.getByText("Satchel cannot be reached").count(), 0);
});
