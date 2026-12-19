import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

import type { Locator, Page } from "playwright-core";
import sharp from "sharp";

import { openSite, type Site } from "../support/browser.ts";
import { NO_PREVIEW, panelOf, until } from "../support/library-page.ts";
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
const DESKTOP = { width: 1400, height: 900 };

async function openModel(page: Page, name: string): Promise<Locator> {
  await page.locator(`[data-asset][aria-label^="${name},"]`).click();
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

    const sent = page.waitForResponse((response) => response.request().method() === "PUT");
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
    for (let n = 0; n < 3; n += 1) {
      await page.keyboard.press("Tab");
      reached.push(
        await page.evaluate(`(() => {
          let element = document.activeElement;
          while (element.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
          return element.ariaLabel ?? element.textContent;
        })()`),
      );
    }
    assert.deepEqual(reached, ["Close", "Square. Use mouse, touch or arrow keys to move.", "Grey"]);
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
  ]) {
    assert.ok(text.includes(name), name);
  }
});
