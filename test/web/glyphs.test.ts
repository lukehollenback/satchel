import assert from "node:assert/strict";
import { glob, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { GLYPHS, type GlyphName, pathOfArt } from "../../web/src/glyphs.ts";
import { LOGO_ART, LOGO_COLORS, logoParts } from "../../web/src/logo-art.ts";
import { NOTICES } from "../../web/src/notice-words.ts";
import { KIND_NAMES, TERM_VALUE_LABELS } from "../../web/src/words.ts";

const SOURCES = join(import.meta.dirname, "../../web/src");
const SIDE = 12;
const drawings = Object.entries(GLYPHS);

test("AC-U164 every glyph is drawn on a grid of 12 × 12, in its middle", () => {
  for (const [name, { art }] of drawings) {
    assert.equal(art.length, SIDE, name);
    for (const row of art) assert.match(row, /^[.#]{12}$/, name);
    const columns = art.flatMap((row) => [...row.matchAll(/#/g)].map(({ index }) => index));
    const rows = art.flatMap((row, y) => (row.includes("#") ? [y] : []));
    for (const used of [columns, rows]) {
      const before = Math.min(...used);
      const after = SIDE - 1 - Math.max(...used);
      assert.ok(Math.abs(before - after) <= 1, `${name} has ${before} before and ${after} after.`);
    }
  }
});

test("AC-U163 no two glyphs look the same or mean the same", () => {
  const arts = drawings.map(([, { art }]) => art.join("\n"));
  assert.equal(new Set(arts).size, drawings.length);
  const meanings = drawings.map(([, { group, meaning }]) => `${group}: ${meaning}`);
  assert.deepEqual([...new Set(meanings)], meanings);
});

test("AC-U163 every kind, term, answer and notice has a glyph", () => {
  const isGlyph = (name: string): boolean => Object.hasOwn(GLYPHS, name);
  for (const name of [
    ...Object.keys(KIND_NAMES),
    ...LICENSE_TERMS.map(({ key }) => key),
    ...Object.keys(TERM_VALUE_LABELS),
    ...Object.values(NOTICES).map(({ glyph }) => glyph),
  ]) {
    assert.ok(isGlyph(name), `${name} has a glyph.`);
  }
  // A notice has the name of its glyph, or the state of the license that it is about.
  const glyphs = Object.values(NOTICES).map(({ glyph }) => glyph);
  assert.equal(new Set<GlyphName>(glyphs).size, glyphs.length);
});

test("the cells of a row are one shape, so that no seam shows between them", () => {
  assert.equal(pathOfArt(["##.#", "...."]), "M0 0h2v1h-2zM3 0h1v1h-1z");
});

/** Others would blur the edges of the drawings. */
test("AC-U164 glyphs are only shown in their three sizes", async () => {
  for await (const path of glob("**/*.tsx", { cwd: SOURCES })) {
    const source = await readFile(join(SOURCES, path), "utf8");
    for (const [tag] of source.matchAll(/<Glyph\b[^>]*>/g)) {
      const size = /\bsize=\{([^}]*)\}/.exec(tag)?.[1] ?? "12";
      assert.match(size, /^(?:\w+ \? (?:12|24|48) : )?(?:12|24|48)$/, `${path} has ${tag}`);
    }
  }
});

test("the icon of the page is the same drawing as the logo", async () => {
  const icon = await readFile(join(SOURCES, "icon.svg"), "utf8");
  for (const { color, path } of logoParts()) {
    assert.ok(icon.includes(`<path fill="${color}" d="${path}"/>`), `The icon has ${color}.`);
  }
  assert.equal(LOGO_ART.length, 16);
  for (const row of LOGO_ART) assert.equal(row.length, 16);
  const letters = new Set(LOGO_ART.join("").replaceAll(".", "").trim());
  assert.deepEqual([...letters].sort(), Object.keys(LOGO_COLORS).sort());
});
