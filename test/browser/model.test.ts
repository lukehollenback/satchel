import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";
import sharp from "sharp";

import { openSite, type Site } from "../support/browser.ts";
import { deferred } from "../support/deferred.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import { cellOf, endSessionAt, NO_PREVIEW, panelOf, until } from "../support/library-page.ts";
import { makeGlb, makePng } from "../support/media.ts";
import {
  basisModel,
  dracoModel,
  meshoptModel,
  modelWithFiles,
  plainModel,
} from "../support/models.ts";
import { withSlashes } from "../support/workspace.ts";

/** A browser without a graphics card draws a model slowly, and the first one takes longest. */
const TEST_TIMEOUT = { timeout: 120_000 };
const PASSWORD = "a-password-for-tests";
const DESKTOP = { width: 1400, height: 900 };

async function openModel(page: Page, name: string): Promise<Locator> {
  await cellOf(page, name).click();
  const panel = panelOf(page);
  await panel.getByRole("heading", { level: 1, name }).waitFor();
  return panel;
}

async function colorInTheMiddle(picture: Buffer): Promise<readonly number[]> {
  const image = sharp(picture).ensureAlpha();
  const { width, height } = await image.metadata();
  const middle = { left: Math.floor(width / 2), top: Math.floor(height / 2), width: 1, height: 1 };
  return [...(await image.extract(middle).raw().toBuffer())];
}

/** Whether a color is nearly the one expected. The viewer maps the colors of a model a little. */
const isNear = (color: readonly number[], wanted: readonly number[]): boolean =>
  wanted.every((value, index) => Math.abs((color[index] ?? -999) - value) < 60);

async function waitForColor(place: Locator, wanted: readonly number[]): Promise<void> {
  await until(
    async () => isNear(await colorInTheMiddle(await place.screenshot()), wanted),
    `the color ${wanted}`,
  );
}

async function assetNamed({ ctx }: Site, name: string): Promise<string> {
  const query = ctx.db.selectFrom("assets").select("id").where("name", "=", name);
  return (await query.executeTakeFirstOrThrow()).id;
}

test(
  "AC-U96 AC-U97 a glTF model with a texture beside it is shown and its preview is kept",
  TEST_TIMEOUT,
  async (t) => {
    const { gltf, buffer } = modelWithFiles("parts/shape%20one.bin", "../textures/blue%20wall.png");
    const site = await openSite(t, {
      archives: {
        "houses.zip": {
          "models/House.gltf": gltf,
          "models/parts/shape one.bin": buffer,
          "textures/blue wall.png": await makePng(32, 32, "#0000ff"),
          "Notes.dat": "Nothing to see.",
        },
      },
    });
    const id = await assetNamed(site, "House");
    const page = await site.open("about:blank", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const asked: string[] = [];
    page.on("request", (request) => {
      asked.push(`${request.method()} ${new URL(request.url()).pathname}`);
    });
    const countOf = (pattern: RegExp) => asked.filter((each) => pattern.test(each)).length;
    await page.goto("/");
    await openModel(page, "Notes");
    assert.equal(countOf(/viewer/), 0, "The viewer is loaded only for a model.");

    const told: string[] = [];
    page.on("console", (message) => told.push(message.text()));
    const sent = page
      .waitForResponse((response) => response.request().method() === "PUT")
      .catch((cause: unknown) => {
        throw new Error(`No picture was sent. The page told: ${told.join(" ")}`, { cause });
      });
    await waitForColor((await openModel(page, "House")).locator("model-viewer"), [0, 0, 255]);
    assert.ok(countOf(/viewer/) > 0);
    assert.equal((await sent).status(), 204);
    // The cell shows it from then on, and so does another browser.
    await page.locator(`[data-asset="${id}"] img`).waitFor();
    const other = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const picture = other.locator(`[data-asset="${id}"] img`);
    await picture.waitFor();
    await waitForColor(picture, [0, 0, 255]);
    // The first picture stays, so no other one is sent.
    await openModel(page, "Notes");
    await waitForColor((await openModel(page, "House")).locator("model-viewer"), [0, 0, 255]);
    assert.equal(countOf(/^PUT/), 1);
  },
);

test(
  "AC-U97 the cell of a model has its picture once the model was seen",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, { archives: { "shapes.zip": { "Square.glb": plainModel() } } });
    const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const cell = page.locator(`[data-asset="${await assetNamed(site, "Square")}"]`);
    await cell.getByText("Square.glb").waitFor();
    assert.equal(await cell.locator("img").count(), 0);
    await openModel(page, "Square");
    await cell.locator("img").waitFor();
    await waitForColor(cell.locator("img"), [255, 0, 0]);
  },
);

test(
  "AC-U96 the keyboard reaches nothing in the viewer that cannot be seen",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, { archives: { "shapes.zip": { "Square.glb": plainModel() } } });
    const page = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const panel = await openModel(page, "Square");
    await waitForColor(panel.locator("model-viewer"), [255, 0, 0]);
    const reached: unknown[] = [];
    for (let n = 0; n < 9; n += 1) {
      await page.keyboard.press("Tab");
      reached.push(
        await page.evaluate(`(() => {
          let element = document.activeElement;
          while (element.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
          return element.ariaLabel ?? element.textContent;
        })()`),
      );
    }
    assert.deepEqual(reached, [
      // Its kind, which narrows the library.
      "Model",
      "Edit",
      "Close",
      "PackShapes",
      "Info About Shapes",
      // The notice about the missing license of the pack.
      "Shapes",
      "Choose License",
      "Square. Use mouse, touch or arrow keys to move.",
      "Grey",
    ]);
  },
);

test("AC-U96 a model that needs a decoder loads it from Satchel", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    archives: {
      "packed.zip": {
        "Draco.glb": await dracoModel(),
        "Meshopt.glb": meshoptModel(),
        "Basis.glb": basisModel([0, 200, 0]),
        "Plain.glb": plainModel(),
      },
    },
  });
  for (const [name, color, needs] of [
    ["Plain", [255, 0, 0], []],
    ["Meshopt", [255, 0, 0], []],
    ["Draco", [255, 0, 0], ["draco_decoder.wasm", "draco_wasm_wrapper.js"]],
    ["Basis", [0, 200, 0], ["basis_transcoder.js", "basis_transcoder.wasm"]],
  ] as const) {
    const page = await site.open("about:blank", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const decoders = new Set<string>();
    page.on("request", (request) => {
      const found = /\/((draco|basis)_[^/]+)$/.exec(new URL(request.url()).pathname);
      if (found?.[1]) decoders.add(found[1]);
    });
    await page.goto("/");
    await waitForColor((await openModel(page, name)).locator("model-viewer"), color);
    assert.deepEqual([...decoders].sort(), needs, name);
    await page.close();
  }
});

test("AC-U97 a model that cannot be drawn is told with its kind", TEST_TIMEOUT, async (t) => {
  const { gltf, buffer } = modelWithFiles("shape.bin", "gone.png");
  const site = await openSite(t, {
    archives: {
      "broken.zip": {
        "Broken.glb": makeGlb({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [7] }] }),
        "Bare.gltf": gltf,
        "shape.bin": buffer,
        "Good.glb": plainModel(),
      },
    },
  });
  const withoutGraphics = `{
    const { getContext } = HTMLCanvasElement.prototype;
    HTMLCanvasElement.prototype.getContext = function (type, ...others) {
      return type.startsWith("webgl") ? null : getContext.call(this, type, ...others);
    };
  }`;
  for (const { name, reason, expected = [], prepare = "" } of [
    { name: "Broken", reason: /could not be read/, expected: [/viewer|TypeError/] },
    { name: "Bare", reason: /gone\.png/, expected: [/gone\.png/] },
    { name: "Good", reason: /WebGL/, prepare: withoutGraphics },
  ]) {
    const page = await site.open("about:blank", {
      viewport: DESKTOP,
      expected: [NO_PREVIEW, ...expected],
    });
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT") sent.push(request.url());
    });
    if (prepare !== "") await page.addInitScript(prepare);
    await page.goto("/");
    const stage = (await openModel(page, name)).locator(".stage");
    await stage.getByText(reason).waitFor();
    await stage.getByText("Model", { exact: true }).waitFor();
    assert.deepEqual(sent, [], "No picture is sent of a model that was not drawn.");
    await page.close();
  }
});

/** Notes every picture that the page sends. */
function notePictures(page: Page): readonly string[] {
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "PUT") sent.push(request.url());
  });
  return sent;
}

test(
  "AC-U140 what a model lacks is told each time, and never at another model",
  TEST_TIMEOUT,
  async (t) => {
    const lacking = (texture: string) => modelWithFiles("shape.bin", texture).gltf;
    // A texture in the model itself, which another program than the browser unpacks.
    const packed = basisModel([0, 200, 0]);
    packed.fill(0, packed.indexOf("KTX 20"), packed.indexOf("KTX 20") + 6);
    const site = await openSite(t, {
      archives: {
        "broken.zip": {
          "Bare.gltf": lacking("gone.png"),
          "Percent.gltf": lacking("wall 100%.png"),
          "Late.gltf": lacking("late.png"),
          "Torn.gltf": lacking("ripped.png"),
          "Shapeless.gltf": modelWithFiles("no%20shape.bin", "gone.png").gltf,
          "shape.bin": modelWithFiles("shape.bin", "gone.png").buffer,
          "ripped.png": "This is no picture.",
          "Packed.glb": packed,
          "Good.glb": plainModel(),
        },
      },
    });
    const page = await site.open("about:blank", {
      viewport: DESKTOP,
      expected: [
        NO_PREVIEW,
        /gone\.png|late\.png|wall 100%|wall%20100%|no(%20| )shape\.bin|ripped|viewer|TypeError/,
      ],
    });
    const sent = notePictures(page);
    await page.goto("/");
    for (const _ of ["the first time", "and again"]) {
      for (const [name, reason] of [
        ["Bare", "gone.png could not be read, and the model needs it."],
        ["Percent", "wall 100%.png could not be read, and the model needs it."],
        ["Torn", "ripped.png could not be read, and the model needs it."],
        ["Packed", "A part of the model could not be read."],
        ["Shapeless", "no shape.bin could not be read, and the model needs it."],
      ] as const) {
        const stage = (await openModel(page, name)).locator(".stage");
        await stage.getByText(reason, { exact: true }).waitFor();
        await stage.getByText("Model", { exact: true }).waitFor();
      }
    }
    assert.deepEqual(sent, [], "No picture is sent of a model that lacks something.");

    const { promise: answered, resolve: answer } = deferred();
    await page.route("**/late.png", async (route) => {
      await answered;
      await route.continue();
    });
    const asked = page.waitForRequest("**/late.png");
    await openModel(page, "Late");
    await asked;
    const refused = page.waitForResponse("**/late.png");
    const good = await openModel(page, "Good");
    const kept = page.waitForResponse((response) => response.request().method() === "PUT");
    answer();
    assert.equal((await refused).status(), 404);
    await waitForColor(good.locator("model-viewer"), [255, 0, 0]);
    assert.equal((await kept).status(), 204);
    assert.equal(await good.getByText(/could not be read/).count(), 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0] ?? "", new RegExp(await assetNamed(site, "Good")));
  },
);

test("AC-U140 a failure that has passed is gone with the next try", TEST_TIMEOUT, async (t) => {
  const site = await openSite(t, {
    env: { UI_PASSWORD: PASSWORD },
    archives: { "shapes.zip": { "Good.glb": plainModel(), "Other.dat": "Nothing to see." } },
  });
  const page = await site.open("/", {
    viewport: DESKTOP,
    expected: [NO_PREVIEW, /Good\.glb/, /401 \(Unauthorized\)/],
  });
  const dialog = page.getByRole("dialog", { name: "Log In" });
  const logIn = async () => {
    await dialog.getByLabel("Password").fill(PASSWORD);
    await dialog.getByRole("button", { name: "Log In" }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  await logIn();
  await page.route(
    "**/Good.glb",
    (route) =>
      route.fulfill({
        status: 500,
        json: {
          error: { code: "internal", message: "The disk did not answer." },
        },
      }),
    { times: 1 },
  );
  const stage = (await openModel(page, "Good")).locator(".stage");
  await stage.getByText("The disk did not answer.").waitFor();
  await openModel(page, "Other");
  await waitForColor((await openModel(page, "Good")).locator("model-viewer"), [255, 0, 0]);

  // A session that ended is no fault of the model, which comes by itself after the login.
  await openModel(page, "Other");
  await endSessionAt(page, "**/Good.glb");
  await cellOf(page, "Good").click();
  await logIn();
  await waitForColor(panelOf(page).locator("model-viewer"), [255, 0, 0]);
});

test(
  "AC-U147 a late picture of a model that was split off is not kept for the one that stays",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, {
      archives: {
        "shapes.zip": { "Red.glb": plainModel(), "Sky.glb": basisModel([0, 0, 255]) },
      },
    });
    const id = await assetNamed(site, "Red");
    await mergeShown(site.ctx, id, [await assetNamed(site, "Sky")]);
    const page = await site.open("about:blank", {
      viewport: DESKTOP,
      expected: [NO_PREVIEW, /409 \(Conflict\).*\/preview/],
    });
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.request().method() === "PUT") statuses.push(response.status());
    });
    const { promise: answered, resolve: answer } = deferred();
    await page.route("**/Red.glb", async (route) => {
      await answered;
      await route.continue();
    });
    await page.goto("/");
    const asked = page.waitForRequest("**/Red.glb");
    const panel = await openModel(page, "Red");
    const stage = panel.locator(".stage");
    await asked;
    const red = await splitShown(site.ctx, id, ["Red.glb"], "Red Part");
    const late = page.waitForResponse((response) => response.request().method() === "PUT");
    answer();
    assert.equal((await late).status(), 409);
    // Nothing is said about it, and the model is shown all the same.
    await panel.getByText("Loading Model…").waitFor({ state: "detached" });
    await waitForColor(stage.locator("model-viewer"), [255, 0, 0]);
    assert.equal(await stage.innerText(), "");

    // Who opens it next sees the files that it has now, and sends their picture.
    const next = page.waitForResponse((response) => response.request().method() === "PUT");
    await page.reload();
    assert.equal((await next).status(), 204);
    await waitForColor(panelOf(page).locator("model-viewer"), [0, 0, 255]);
    const other = await site.open("/", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    await waitForColor(other.locator(`[data-asset="${id}"] img`), [0, 0, 255]);
    assert.equal(await other.locator(`[data-asset="${red}"] img`).count(), 0);
    assert.deepEqual(statuses, [409, 204]);
  },
);

test(
  "AC-U140 without its graphics context the page asks for a reload, and draws again with it",
  TEST_TIMEOUT,
  async (t) => {
    const site = await openSite(t, {
      archives: {
        "shapes.zip": { "Red.glb": plainModel(), "Sky.glb": basisModel([0, 0, 255]) },
      },
    });
    const page = await site.open("about:blank", { viewport: DESKTOP, expected: [NO_PREVIEW] });
    const sent = notePictures(page);
    // Notes the context of the viewer, which the page has only one of.
    await page.addInitScript(`{
      const { getContext } = HTMLCanvasElement.prototype;
      HTMLCanvasElement.prototype.getContext = function (type, ...others) {
        const context = getContext.call(this, type, ...others);
        if (this.id === "webgl-canvas" && context !== null) {
          window.graphics = { context, loss: context.getExtension("WEBGL_lose_context") };
        }
        return context;
      };
    }`);
    await page.goto("/");
    const kept = page.waitForResponse((response) => response.request().method() === "PUT");
    const panel = await openModel(page, "Red");
    await waitForColor(panel.locator("model-viewer"), [255, 0, 0]);
    assert.equal((await kept).status(), 204);

    await page.evaluate("window.graphics.loss.loseContext()");
    await panel.getByText("Open the model again to see it.").waitFor();
    for (const name of ["Sky", "Red"]) {
      const stage = (await openModel(page, name)).locator(".stage");
      await stage.getByText(/^Reload the page to see the model/).waitFor();
      await stage.getByText("Model", { exact: true }).waitFor();
    }
    assert.equal(sent.length, 1, "No picture is sent of a model that was not drawn.");

    await page.evaluate("window.graphics.loss.restoreContext()");
    await until(
      async () => !(await page.evaluate<boolean>("window.graphics.context.isContextLost()")),
      "the graphics context to be back",
    );
    await waitForColor((await openModel(page, "Sky")).locator("model-viewer"), [0, 0, 255]);
    await waitForColor((await openModel(page, "Red")).locator("model-viewer"), [255, 0, 0]);
  },
);

test("AC-U141 a model that claims far too much is told at once", TEST_TIMEOUT, async (t) => {
  const huge = (count: number) =>
    makeGlb({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, type: "VEC3", count }],
    });
  const site = await openSite(t, {
    archives: { "huge.zip": { "Huge.glb": huge(60_000_000), "Noise.glb": "This is no model." } },
  });
  const page = await site.open("about:blank", { viewport: DESKTOP, expected: [NO_PREVIEW] });
  const sent = notePictures(page);
  const viewers: string[] = [];
  page.on("request", (request) => {
    if (/model-viewer/.test(request.url())) viewers.push(request.url());
  });
  await page.goto("/");
  for (const [name, reason] of [
    ["Huge", "The model has more than 10 million points."],
    ["Noise", /could not be read as a model/],
  ] as const) {
    const panel = await openModel(page, name);
    await panel.locator(".stage").getByText(reason).waitFor();
    await panel.getByRole("link", { name: `Download ${name}.glb` }).waitFor();
  }
  // The address keeps the asset, so a reload opens it again.
  await openModel(page, "Huge");
  await page.reload();
  await panelOf(page)
    .locator(".stage")
    .getByText(/10 million points/)
    .waitFor();
  assert.deepEqual([sent, viewers], [[], []]);
});

test("the license of everything that draws a model is in the build", async () => {
  const built = new URL("../../dist/web/", import.meta.url);
  const files = (await readdir(built, { recursive: true })).filter((path) =>
    path.endsWith("licenses.txt"),
  );
  const texts = await Promise.all(
    files.map((path) => readFile(new URL(withSlashes(path), built), "utf8")),
  );
  const text = texts.join("\n");
  for (const name of [
    "@google/model-viewer",
    "three",
    "lit",
    "Draco",
    "Basis Universal",
    "meshoptimizer",
    "ktx-parse",
    "zstddec",
    "Yann Collet, Facebook",
  ]) {
    assert.ok(text.includes(name), name);
  }
});
