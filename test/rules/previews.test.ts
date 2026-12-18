import assert from "node:assert/strict";
import { test } from "node:test";

import { choosePreviewFile, isPixelArt } from "../../src/rules/previews.ts";

const choose = (primary: string, ...others: string[]): string | null =>
  choosePreviewFile([
    ...others.map((path) => ({ path, isPrimary: false })),
    { path: primary, isPrimary: true },
  ])?.path ?? null;

test("a preview is made from the primary file when it can be read", () => {
  assert.equal(choose("b.PNG", "a.png"), "b.PNG");
  assert.equal(choose("font.ttf", "sample.png"), "font.ttf");
});

test("another image stands in for a primary file that cannot be read, then a font", () => {
  assert.equal(choose("hero.psd", "z.png", "hero.jpg"), "hero.jpg");
  assert.equal(choose("tree.glb", "bark.webp"), "bark.webp");
  assert.equal(choose("font.zip", "a.otf", "b.svg"), "b.svg");
  assert.equal(choose("font.zip", "b.otf", "a.woff2"), "a.woff2");
});

test("an asset without a readable file has no preview", () => {
  assert.equal(choose("tree.glb"), null);
  assert.equal(choose("hit.wav", "hero.psd", "notes"), null);
  assert.equal(choosePreviewFile([]), null);
});

test("small images, and those that a style or tag calls so, are pixel art", () => {
  const asset = { width: 512, height: 512, style: null, tags: [] as string[] };
  assert.equal(isPixelArt(asset), false);
  assert.equal(isPixelArt({ ...asset, width: 128, height: 64 }), true);
  assert.equal(isPixelArt({ ...asset, width: 129, height: 16 }), false);
  assert.equal(isPixelArt({ ...asset, style: "Pixel Art" }), true);
  for (const tag of ["pixel-art", "pixelart", "Pixel Art 16x16", "PixelArt"]) {
    assert.equal(isPixelArt({ ...asset, tags: ["forest", tag] }), true, tag);
  }
  assert.equal(isPixelArt({ ...asset, tags: ["pixel", "art"] }), false);
  assert.equal(isPixelArt({ ...asset, width: null, height: null }), false);
});
