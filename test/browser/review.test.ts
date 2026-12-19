import assert from "node:assert/strict";
import { test } from "node:test";
import { packDetailsSchema } from "../../src/api/contract.ts";
import { setPackStatus } from "../../src/query/packs.ts";
import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { editPackShown } from "../support/edits.ts";
import {
  button,
  clickTwice,
  countChanges,
  hold,
  itemOf,
  POLL_MS,
  poll,
  told,
} from "../support/inbox-page.ts";
import {
  boxOf,
  drawn,
  endSessionAt,
  NO_PREVIEW,
  openInfo,
  packPanelOf,
  panelOf,
  passUntil,
  untilFocused,
} from "../support/library-page.ts";
import { addPack } from "../support/licenses.ts";

const TEST_TIMEOUT = { timeout: 60_000 };
const REVIEWED = "**/api/v1/packs/reviewed";
const LOST = [/ERR_FAILED/];
const TITLE = "Not Reviewed";

async function addReady(site: Site, name: string): Promise<string> {
  const id = await addPack(site.ctx, name);
  await setPackStatus(site.ctx, id, "analyzed");
  return id;
}

/** Changes something that a review would accept. */
const rename = ({ ctx }: Site, id: string, name: string) => editPackShown(ctx, id, { name });

async function statuses({ ctx }: Site): Promise<Record<string, string>> {
  const rows = await ctx.db.selectFrom("packs").select(["name", "status"]).execute();
  return Object.fromEntries(rows.map((row) => [row.name, row.status]));
}

test(
  "AC-U183 only the packs that were left selected are marked as reviewed",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (const name of ["Castle", "Cave", "Desert"]) await addReady(site, name);
    const page = await site.open("/inbox", { expected: [NO_PREVIEW] });
    const item = itemOf(page, TITLE);
    await button(item, "Review").click();
    await button(item, "Mark 3 Packs as Reviewed").waitFor();
    await item.getByLabel("Cave").uncheck();
    // One that becomes ready now was not seen when the packs were selected.
    await addReady(site, "Dungeon");
    await poll(page);
    await item.getByText("4 Packs", { exact: true }).waitFor();
    assert.equal(await item.getByLabel("Dungeon").isChecked(), false);
    await button(item, "Mark 2 Packs as Reviewed").click();
    await told(page, "2 packs were marked as reviewed.").waitFor();
    assert.deepEqual(await statuses(site), {
      Castle: "reviewed",
      Cave: "analyzed",
      Desert: "reviewed",
      Dungeon: "analyzed",
    });

    await button(item, "Review").click();
    await button(item, "Select None").click();
    assert.equal(await button(item, "Mark 0 Packs as Reviewed").isDisabled(), true);
    await button(item, "Select All").click();
    await item.getByRole("link", { name: "Cave" }).click();
    await page.waitForURL("**/packs/*");
    await page.goBack();
    await button(item, "Mark 2 Packs as Reviewed").click();
    await told(page, "2 packs were marked as reviewed.").waitFor();
    await item.waitFor({ state: "detached" });
  },
);

test("AC-U202 a pack that changed is marked and left out", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addReady(site, "Castle");
  const cave = await addReady(site, "Cave");
  await addReady(site, "Desert");
  const page = await site.open("/inbox");
  const item = itemOf(page, TITLE);
  await button(item, "Review").click();
  await rename(site, castle, "Old Castle");
  await poll(page);
  const changed = item.getByRole("listitem").filter({ hasText: "Changed" });
  await changed.filter({ hasText: "Old Castle" }).waitFor();
  await button(item, "Mark 2 Packs as Reviewed").waitFor();
  await item.getByLabel("Old Castle").check();
  assert.equal(await changed.count(), 0);

  // The page does not know of this one when it asks.
  const asked = await hold(page, REVIEWED);
  await button(item, "Mark 3 Packs as Reviewed").click();
  await asked.arrived;
  await rename(site, cave, "Old Cave");
  asked.release();
  await item.getByRole("alert").getByText("1 pack changed meanwhile and was left out.").waitFor();
  await told(page, "2 packs were marked as reviewed.").waitFor();
  assert.deepEqual(await statuses(site), {
    "Old Castle": "reviewed",
    "Old Cave": "analyzed",
    Desert: "reviewed",
  });
  await changed.filter({ hasText: "Old Cave" }).waitFor();
  await item.getByLabel("Old Cave").check();
  await button(item, "Mark 1 Pack as Reviewed").click();
  await item.waitFor({ state: "detached" });
});

test(
  "AC-U201 a review whose answer is lost is asked for again and told once",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t);
    for (const name of ["Castle", "Cave"]) await addReady(site, name);
    const page = await site.open("/inbox", { expected: LOST });
    const changes = countChanges(page);
    const item = itemOf(page, TITLE);
    await button(item, "Review").click();
    const bodies: (string | null)[] = [];
    const answered = deferred();
    await page.route(REVIEWED, async (route) => {
      bodies.push(route.request().postData());
      if (bodies.length > 1) return route.fallback();
      // The server does it, and nobody learns of it.
      await route.fetch();
      await answered.promise;
      await route.abort();
    });
    const mark = button(item, "Mark 2 Packs as Reviewed");
    await clickTwice(mark);
    const running = button(item, "Marking 2 Packs…");
    await running.waitFor();
    assert.equal(await running.getAttribute("aria-disabled"), "true");
    await running.click({ force: true });
    answered.resolve();
    // It waits until something is answered, which the look for news is.
    const again = page.waitForResponse(REVIEWED);
    await poll(page);
    await again;
    await told(page, "2 packs were marked as reviewed.").waitFor();
    assert.deepEqual(changes, ["/api/v1/packs/reviewed", "/api/v1/packs/reviewed"]);
    assert.equal(bodies[0], bodies[1]);
  },
);

test("AC-U201 a review is not repeated after a login", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, { env: { UI_PASSWORD: "correct horse" } });
  for (const name of ["Castle", "Cave"]) await addReady(site, name);
  const page = await site.open("/inbox", { expected: [/401 \(Unauthorized\)/] });
  const logIn = async () => {
    await page.getByLabel("Password").fill("correct horse");
    await button(page, "Log In").click();
  };
  await logIn();
  const changes = countChanges(page);
  const item = itemOf(page, TITLE);
  await button(item, "Review").click();
  await item.getByLabel("Cave").uncheck();
  await endSessionAt(page, REVIEWED);
  await button(item, "Mark 1 Pack as Reviewed").click();
  await logIn();
  await item
    .getByRole("alert")
    .getByText(/^Your session had ended/)
    .waitFor();
  await page.clock.fastForward(4 * POLL_MS);
  assert.deepEqual(changes.filter((path) => path.endsWith("/reviewed")).length, 1);
  await button(item, "Mark 1 Pack as Reviewed").click();
  await told(page, "1 pack was marked as reviewed.").waitFor();
  assert.deepEqual(await statuses(site), { Castle: "reviewed", Cave: "analyzed" });
});

test("AC-U203 on its page only that pack is marked as reviewed", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const { ctx } = site;
  const castle = await addReady(site, "Castle");
  const cave = await addPack(ctx, "Cave", ["Elm"]);
  await setPackStatus(ctx, cave, "analyzed");
  const page = await site.open(`/packs/${castle}`, { expected: [NO_PREVIEW] });
  const notice = itemOf(page, TITLE);
  assert.equal(await notice.locator(".fact").count(), 0);
  await button(notice, "Mark as Reviewed").click();
  await told(page, "Castle was marked as reviewed.").waitFor();
  await notice.waitFor({ state: "detached" });
  assert.deepEqual(await statuses(site), { Castle: "reviewed", Cave: "analyzed" });

  const { id: elm } = await ctx.db
    .selectFrom("assets")
    .select("id")
    .where("pack_id", "=", cave)
    .executeTakeFirstOrThrow();
  await page.goto(`/?asset=${elm}`);
  const inPanel = panelOf(page).locator(".notice").filter({ hasText: TITLE });
  // The panel does not show the pack, so it only leads there.
  await inPanel.getByRole("link", { name: "Open" }).waitFor();
  assert.equal(await button(inPanel, "Mark as Reviewed").count(), 0);
  await inPanel.getByRole("link", { name: "Open" }).click();
  await page.waitForURL(`**/packs/${cave}`);
  await button(itemOf(page, TITLE), "Mark as Reviewed").waitFor();
});

test("AC-U203 the page of a pack reviews what it shows", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addReady(site, "Castle");
  const page = await site.open("about:blank", { expected: [NO_PREVIEW, /409 \(Conflict\)/] });
  // The notice can be newer than the rest of the page.
  let shown: string | undefined;
  await page.route(`**/api/v1/packs/${castle}`, async (route) => {
    const response = await route.fetch();
    const pack = packDetailsSchema.parse(await response.json());
    shown = pack.reviewRevision;
    const notices = pack.notices.map((item) =>
      item.type === "ready-for-review"
        ? { ...item, packs: item.packs.map((one) => ({ ...one, revision: "newer" })) }
        : item,
    );
    await route.fulfill({ json: { ...pack, notices } });
  });
  await page.goto(`${site.address}/packs/${castle}`);
  const asked = page.waitForRequest(REVIEWED);
  await button(itemOf(page, TITLE), "Mark as Reviewed").click();
  assert.deepEqual((await asked).postDataJSON(), { packs: [{ id: castle, revision: shown }] });
});

for (const width of [1440, 390]) {
  test(
    `AC-U203 a second click on the review of a pack does nothing, ${width} wide`,
    TEST_TIMEOUT,
    async (t) => {
      const site = await openSite(t);
      const castle = await addPack(site.ctx, "Castle");
      const viewport = { width, height: 844 };
      const page = await site.open(`/packs/${castle}`, { viewport, expected: [NO_PREVIEW] });
      const changes = countChanges(page);
      const head = page.locator(".pack-head");
      const info = packPanelOf(page);
      // On a phone the panel lies over the head, so only one of the two can be pressed at a time.
      const isSheet = width <= 900;
      if (!isSheet) await openInfo(page);
      for (const [name, other, status] of [
        ["Mark as Reviewed", "Send Back to Agents", "reviewed"],
        ["Send Back to Agents", "Mark as Reviewed", "imported"],
      ] as const) {
        const [from, to] = name === "Mark as Reviewed" ? [head, info] : [info, head];
        if (isSheet && from === info) await openInfo(page);
        const box = await boxOf(button(from, name));
        // Two clicks and no double click, as from a finger that is slow.
        const place = [box.x + box.width / 2, box.y + box.height / 2] as const;
        await page.mouse.click(...place);
        if (isSheet && to === info) await button(from, name).waitFor({ state: "detached" });
        else await button(to, other).waitFor();
        await page.mouse.click(...place);
        await Promise.all([page.waitForResponse("**/api/v1/activity"), poll(page)]);
        await drawn(page);
        assert.equal((await statuses(site)).Castle, status);
      }
      assert.equal(changes.length, 2);
    },
  );
}

test("AC-U130 the focus stays in a review that left a pack", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addReady(site, "Castle");
  await addReady(site, "Cave");
  const page = await site.open("/inbox");
  const item = itemOf(page, TITLE);
  await button(item, "Review").click();
  const asked = await hold(page, REVIEWED);
  await button(item, "Mark 2 Packs as Reviewed").focus();
  await page.keyboard.press("Enter");
  await asked.arrived;
  await rename(site, castle, "Old Castle");
  asked.release();
  await item.getByRole("alert").getByText("1 pack changed meanwhile").waitFor();
  await untilFocused(button(item, "Mark 0 Packs as Reviewed"), "the button of the review");
});

test("AC-U201 a review without any answer says what may be done", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  for (const name of ["Castle", "Cave"]) await addReady(site, name);
  const page = await site.open("/inbox", { expected: LOST });
  const item = itemOf(page, TITLE);
  let tries = 0;
  await page.route(REVIEWED, (route) => {
    tries += 1;
    return route.abort();
  });
  await button(item, "Review").click();
  await button(item, "Mark 2 Packs as Reviewed").click();
  const alert = item.getByRole("alert").getByText("some packs may be marked as reviewed");
  await passUntil(page, POLL_MS, alert);
  assert.equal(tries, 5);

  const lost = page.waitForEvent("requestfailed");
  await button(item, "Mark 2 Packs as Reviewed").click();
  await lost;
  await button(item, "Cancel").and(page.locator('[aria-disabled="false"]')).click();
  await told(page, "Some packs may be marked as reviewed already.").waitFor();
});

test("AC-U201 a review that was answered in the end is no longer lost", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addReady(site, "Castle");
  await addReady(site, "Cave");
  const page = await site.open("/inbox", { expected: LOST });
  const item = itemOf(page, TITLE);
  await button(item, "Review").click();
  let tries = 0;
  await page.route(REVIEWED, (route) => {
    tries += 1;
    return tries === 1 ? route.abort() : route.fallback();
  });
  const lost = page.waitForEvent("requestfailed");
  await button(item, "Mark 2 Packs as Reviewed").click();
  await lost;
  await rename(site, castle, "Old Castle");
  await poll(page);
  await item.getByRole("alert").getByText("1 pack changed meanwhile").waitFor();
  await button(item, "Cancel").click();
  await button(item, "Review").waitFor();
  await told(page, "1 pack was marked as reviewed.").waitFor();
});

test("AC-U203 the page of a pack marks it and sends it back", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t);
  const castle = await addPack(site.ctx, "Castle");
  const page = await site.open(`/packs/${castle}`, { expected: [/409 \(Conflict\)/, NO_PREVIEW] });
  const head = page.locator(".pack-title");
  const names = () => head.getByRole("button").allTextContents();
  const mark = button(head, "Mark as Reviewed");
  const about = packPanelOf(page);
  const sendBack = button(about, "Send Back to Agents");
  await mark.waitFor();
  await openInfo(page);
  await about.getByText("Imported", { exact: true }).first().waitFor();
  assert.equal(await sendBack.count(), 0);
  assert.deepEqual(await names(), ["Edit", "Info", "Mark as Reviewed"]);

  // It is another pack by now than the one that the page shows.
  const asked = await hold(page, REVIEWED);
  await mark.click();
  await asked.arrived;
  await rename(site, castle, "Old Castle");
  asked.release();
  const alert = page.locator(".pack-head").getByRole("alert");
  await alert.getByText("The pack changed meanwhile, so nothing was done.").waitFor();
  await head.getByRole("heading", { level: 1, name: "Old Castle" }).waitFor();
  assert.deepEqual(await statuses(site), { "Old Castle": "imported" });

  await mark.focus();
  await page.keyboard.press("Enter");
  await sendBack.waitFor();
  await about.getByText("Reviewed", { exact: true }).waitFor();
  assert.deepEqual(await names(), ["Edit", "Info"]);
  assert.equal(await page.locator("body:focus").count(), 0);
  assert.deepEqual(await statuses(site), { "Old Castle": "reviewed" });
  await sendBack.press("Enter");
  await mark.waitFor();
  await untilFocused(about.locator("section").last(), "the part of the review");
  assert.deepEqual(await statuses(site), { "Old Castle": "imported" });

  // The notice has the one, so the head has only the other.
  await setPackStatus(site.ctx, castle, "analyzed");
  await page.reload();
  await button(itemOf(page, TITLE), "Mark as Reviewed").waitFor();
  assert.deepEqual(await names(), ["Edit", "Info"]);
  await button(itemOf(page, TITLE), "Dismiss").click();
  await mark.waitFor();
  assert.deepEqual(await names(), ["Edit", "Info", "Mark as Reviewed"]);
  await button(head, "Edit").click();
  assert.equal(await mark.count(), 0);
});
