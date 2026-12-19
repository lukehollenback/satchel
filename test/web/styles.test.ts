import assert from "node:assert/strict";
import { glob, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";

const SOURCES = join(import.meta.dirname, "../../web/src");
/** Every page has these. */
const SHARED = [
  "tokens.css",
  "font.css",
  "base.css",
  "header.css",
  "notice.css",
  "item-notice.css",
];
/** The style sheets of each page, or of pages that are shown together. A new one is one more line. */
const PAGES: Readonly<Record<string, readonly string[]>> = {
  library: ["library.css", "pack.css", "side-panel.css", "asset.css"],
  inbox: ["inbox.css", "upload.css"],
  licenses: ["licenses.css", "policies.css"],
  settings: ["settings.css"],
  icons: ["icons.css"],
};

const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];
const TEXT_CONTRAST = 4.5;
const TEXT_COLORS = ["ink", "quiet", "act", "ok", "no"] as const;
/** Text on a color of its own. */
const FILLS: Readonly<Record<string, string>> = { act: "act-ink", amber: "amber-ink" };
/** What text stands on in the pages, each of which is measured with what shines through it. */
const SURFACES = ["glass", "raised", "slot", "float", "bar", "sheet"];
/** The ground of the pictures in the library, with only the darkest or lightest text on it. */
const ART = { surface: "art", color: "ink", contrast: 2 };
/** The tile of a notice has a glyph and no text. */
const TILE = { surface: "tile-warn", color: "tile-warn-ink" };
/**
 * What a picture is shown on. It is compared with a game, so it is the same in both themes. No text
 * stands there, which a test of AC-U93 checks.
 */
const PICTURE_GROUND = /^\.stage\[data-ground="\w+"\]$/;

interface Rule {
  readonly selector: string;
  readonly body: string;
}

async function readSheets(): Promise<ReadonlyMap<string, string>> {
  const sheets = new Map<string, string>();
  for await (const path of glob("**/*.css", { cwd: SOURCES })) {
    assert.ok(!sheets.has(basename(path)), `Two style sheets are named ${basename(path)}.`);
    const text = await readFile(join(SOURCES, path), "utf8");
    sheets.set(basename(path), text.replaceAll(/\/\*[\s\S]*?\*\//g, ""));
  }
  return sheets;
}

/** The rules of a style sheet, also those inside of a media query. */
function rulesOf(sheet: string): readonly Rule[] {
  return [...sheet.matchAll(/([^{};]+)\{([^{}]*)\}/g)]
    .map(([, selector = "", body = ""]) => ({ selector: selector.trim(), body }))
    .filter(({ selector }) => !/^(from|to|[\d.]+%)$/.test(selector));
}

function classesIn(selector: string): readonly string[] {
  return [...selector.matchAll(/\.([a-z][\w-]*)/gi)].map(([, name = ""]) => name);
}

/** Splits at the commas between selectors, and not at those inside of `:is()`. */
function selectorsOf({ selector }: Rule): readonly string[] {
  const parts = [""];
  let depth = 0;
  for (const letter of selector) {
    if (letter === "(") depth += 1;
    if (letter === ")") depth -= 1;
    if (letter === "," && depth === 0) parts.push("");
    else parts[parts.length - 1] += letter;
  }
  return parts.map((part) => part.trim());
}

const classesOf = (sheets: readonly string[]): ReadonlySet<string> =>
  new Set(sheets.flatMap(rulesOf).flatMap(({ selector }) => classesIn(selector)));

/** The whole app is one style sheet when it is built, so each rule counts on every page. */
test("no page has a rule that changes another page", async () => {
  const sheets = await readSheets();
  const known = [...SHARED, ...Object.values(PAGES).flat()];
  assert.deepEqual([...sheets.keys()].sort(), known.sort(), "Each style sheet belongs somewhere.");
  const read = (names: readonly string[]) => names.map((name) => sheets.get(name) ?? "");
  const shared = classesOf(read(SHARED));

  const owners = new Map<string, string>();
  for (const [page, names] of Object.entries(PAGES)) {
    for (const name of classesOf(read(names))) {
      if (shared.has(name)) continue;
      const owner = owners.get(name);
      assert.equal(owner, undefined, `The pages ${owner} and ${page} both style ".${name}".`);
      owners.set(name, page);
    }
    for (const selector of read(names).flatMap(rulesOf).flatMap(selectorsOf)) {
      assert.ok(
        classesIn(selector).some((name) => owners.get(name) === page),
        `"${selector}" of the page ${page} has no class of its own, so it counts on every page.`,
      );
    }
  }
});

/** Red, green and blue, each from 0 to 1. */
type Color = readonly [number, number, number];
interface Layer {
  readonly color: Color;
  readonly alpha: number;
}

const BLACK: Color = [0, 0, 0];
const WHITE: Color = [1, 1, 1];

function mapColor(color: Color, change: (part: number, index: number) => number): Color {
  return [change(color[0], 0), change(color[1], 1), change(color[2], 2)];
}

function parseColor(text: string): Layer | null {
  const hex = /^#(\w\w)(\w\w)(\w\w)$/.exec(text);
  if (hex !== null) {
    const part = (index: number): number => Number.parseInt(hex[index] ?? "", 16) / 255;
    return { color: [part(1), part(2), part(3)], alpha: 1 };
  }
  const rgb = /^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+)%)?\)$/.exec(text);
  if (rgb === null) return null;
  const part = (index: number): number => Number(rgb[index]) / 255;
  return { color: [part(1), part(2), part(3)], alpha: Number(rgb[4] ?? 100) / 100 };
}

/** The colors of `tokens.css`, each as it is in one theme. */
function readTokens(sheet: string, theme: Theme): ReadonlyMap<string, Layer> {
  const tokens = new Map<string, Layer>();
  for (const [, name = "", value = ""] of sheet.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    const both = /^light-dark\((#\w{6}|rgb\([^)]+\)), (#\w{6}|rgb\([^)]+\))\)$/.exec(value);
    const color = parseColor(both === null ? value : (both[theme === "light" ? 1 : 2] ?? ""));
    if (color !== null) tokens.set(name, color);
  }
  return tokens;
}

/** What is seen when something that lets light through lies over a color. */
const over = ({ color, alpha }: Layer, below: Color): Color =>
  mapColor(color, (part, index) => part * alpha + (below[index] ?? 0) * (1 - alpha));

/** What `saturate()` of the filter below glass makes of a color. */
function saturate([red, green, blue]: Color, amount: number): Color {
  const gray = 0.213 * red + 0.715 * green + 0.072 * blue;
  return mapColor([red, green, blue], (part) =>
    Math.min(1, Math.max(0, gray + (part - gray) * amount)),
  );
}

/** The contrast of two colors as WCAG 2 has it, from 1 to 21. */
function contrastOf(one: Color, other: Color): number {
  const [darker = 0, lighter = 0] = [one, other].map(luminanceOf).sort((a, b) => a - b);
  return (lighter + 0.05) / (darker + 0.05);
}

function luminanceOf(color: Color): number {
  const [red, green, blue] = mapColor(color, (part) =>
    part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test("the contrast is computed as WCAG has it", () => {
  const gray = (level: number): Color => [level / 255, level / 255, level / 255];
  assert.equal(contrastOf(WHITE, BLACK), 21);
  assert.equal(contrastOf(gray(119), gray(119)), 1);
  assert.equal(contrastOf(WHITE, gray(118)).toFixed(2), "4.54");
});

/** Mixes of the ground and the three fields, which overlap anywhere in a window of any form. */
function groundsOf(colors: readonly Color[]): readonly Color[] {
  const STEPS = 6;
  const mixes: Color[] = [];
  const add = (weights: readonly number[], left: number): void => {
    if (weights.length === colors.length - 1) {
      const all = [...weights, left];
      const mix = (part: number): number =>
        colors.reduce((sum, color, i) => sum + ((color[part] ?? 0) * (all[i] ?? 0)) / STEPS, 0);
      mixes.push([mix(0), mix(1), mix(2)]);
      return;
    }
    for (let weight = 0; weight <= left; weight += 1) add([...weights, weight], left - weight);
  };
  add([], STEPS);
  return mixes;
}

/** Every color that a surface can have, whatever lies below it. */
function surfacesOf(token: (name: string) => Layer): ReadonlyMap<string, readonly Color[]> {
  const grounds = groundsOf(
    ["base", "field-1", "field-2", "field-3"].map((name) => token(name).color),
  );
  const on = (name: string, below: readonly Color[]) => below.map((c) => over(token(name), c));
  const glass = [
    ...on("glass", grounds),
    ...on(
      "glass",
      grounds.map((c) => saturate(c, 1.7)),
    ),
  ];
  // Pictures pass below bars and sheets, and these can have any color. Black and white are the
  // most different ones.
  const float = on("float", [BLACK, WHITE]);
  const sheet = on("sheet", [BLACK, WHITE]);
  const bar = on("glass", [...float, ...grounds]);
  const panels = [...glass, ...float, ...sheet, ...bar];
  const raised = [...on("raised", panels), ...on("raised", on("raised", panels))];
  return new Map([
    ["ground", grounds],
    ["glass", glass],
    ["float", float],
    ["sheet", sheet],
    ["bar", bar],
    ["raised", raised],
    ["slot", on("slot", [...grounds, ...panels, ...raised])],
  ]);
}

/** The tokens of one theme, with or without those for somebody who wants no transparency. */
async function readTheme(theme: Theme, isSolid: boolean): Promise<(name: string) => Layer> {
  const sheet = (await readSheets()).get("tokens.css") ?? "";
  const [first = "", solid] = sheet.split("@media (prefers-reduced-transparency: reduce)");
  assert.ok(solid !== undefined, "The tokens have solid surfaces (AC-U172).");
  const tokens = new Map([
    ...readTokens(first, theme),
    ...(isSolid ? readTokens(solid, theme) : []),
  ]);
  return (name) => {
    const token = tokens.get(name);
    assert.ok(token !== undefined, `${name} is a color of both themes.`);
    return token;
  };
}

test("AC-U120, AC-U172 text has enough contrast in both themes, whatever shines through", async () => {
  for (const theme of THEMES) {
    for (const isSolid of [false, true]) {
      const token = await readTheme(theme, isSolid);
      const where = `in the ${theme} theme${isSolid ? " without transparency" : ""}`;
      const check = (text: string, name: string, surfaces: readonly Color[]): void => {
        const { color } = token(text);
        const lowest = Math.min(...surfaces.map((surface) => contrastOf(surface, color)));
        assert.ok(lowest >= TEXT_CONTRAST, `${text} on ${name} has ${lowest.toFixed(2)} ${where}.`);
      };
      for (const [name, surfaces] of surfacesOf(token)) {
        for (const text of TEXT_COLORS) check(text, name, surfaces);
      }
      check(ART.color, ART.surface, [token(ART.surface).color]);
      for (const [fill, text] of Object.entries(FILLS)) check(text, fill, [token(fill).color]);
    }
  }
});

test("AC-U190 light and dark art can be told from its ground in both themes", async () => {
  for (const theme of THEMES) {
    const { color, alpha } = (await readTheme(theme, false))(ART.surface);
    assert.equal(alpha, 1, "Nothing that shines through changes it.");
    for (const [name, art] of Object.entries({ white: WHITE, black: BLACK })) {
      const contrast = contrastOf(color, art);
      const what = `${name} has ${contrast.toFixed(2)} in the ${theme} theme.`;
      assert.ok(contrast >= ART.contrast, what);
    }
  }
});

test("AC-U172 nothing shines through for somebody who asks for that", async () => {
  for (const theme of THEMES) {
    const token = await readTheme(theme, true);
    for (const name of ["glass", "raised", "slot", "float", "sheet"]) {
      assert.equal(token(name).alpha, 1, `${name} is solid in the ${theme} theme.`);
    }
  }
});

const tokenIn = (body: string, property: string): string | undefined =>
  new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(body)?.[1];
const nameOf = (value: string): string => /^var\(--([\w-]+)\)$/.exec(value)?.[1] ?? value;

/** What was measured above is all that the pages use. */
test("AC-U120 the pages use no color that was not measured", async () => {
  const known = new Set<string>([...TEXT_COLORS, ...Object.values(FILLS), "inherit"]);
  // Amber is never the color of text (spec §11.4).
  const glyphColors = new Set(["amber", TILE.color]);
  for (const [name, sheet] of await readSheets()) {
    if (name === "tokens.css") continue;
    for (const { selector, body } of rulesOf(sheet)) {
      const where = `"${selector}" in ${name}`;
      const color = nameOf(tokenIn(body, "color") ?? "inherit");
      const surface = nameOf(tokenIn(body, "background") ?? "none");
      const isOfGlyph = glyphColors.has(color) && /\.(glyph|tile)/.test(selector);
      assert.ok(known.has(color) || isOfGlyph, `${where} has text in ${color}.`);
      const isSurface =
        ["none", "base", "shade", TILE.surface, ART.surface].includes(surface) ||
        surface in FILLS ||
        SURFACES.includes(surface);
      // The fill of a bar or a mark, which nobody reads text on.
      const isMark = /::(before|after|-webkit-|-moz-)|\[type="range"\]/.test(selector);
      assert.ok(
        isSurface || isMark || PICTURE_GROUND.test(selector),
        `${where} stands on ${surface}.`,
      );
      const fill = surface === ART.surface ? ART.color : FILLS[surface];
      if (fill !== undefined && !isMark) assert.equal(color, fill, `The text of ${where}.`);
    }
  }
});

/** Text that lets its ground through has less contrast than what was measured. */
test("AC-U120 no text is made pale, also not that of an inactive button", async () => {
  // The picture of a blocked asset is dimmed, and not the name in place of one (AC-U192).
  const isWithoutText = /\.glyph|::before|\.blocked :is\(img, canvas\)$/;
  const inactive: string[] = [];
  for (const [name, sheet] of await readSheets()) {
    for (const rule of rulesOf(sheet)) {
      const opacity = tokenIn(rule.body, "opacity") ?? "1";
      for (const selector of selectorsOf(rule)) {
        // With 0 it is not there for the eye, as a field is that only its glyph or label stands for.
        const isFine = ["0", "1"].includes(opacity) || isWithoutText.test(selector);
        assert.ok(isFine, `"${selector}" in ${name} has opacity ${opacity}.`);
      }
      if (/:disabled|aria-disabled/.test(rule.selector)) {
        inactive.push(nameOf(tokenIn(rule.body, "color") ?? ""));
      }
    }
  }
  assert.ok(inactive.includes("quiet"), "An inactive button has a color that was measured.");
});

test("the pages take shapes, colors and fonts from the tokens", async () => {
  const OWN = {
    "border-radius": /^(?:(?:var\(--(?:pill|panel|inner|cell)\)|0) ?)+$/,
    "font-family": /^var\(--(?:sans|display)\)$/,
    font: /var\(--(?:sans|display)\)$/,
  };
  const sheets = await readSheets();
  for (const name of Object.values(PAGES).flat()) {
    for (const { selector, body } of rulesOf(sheets.get(name) ?? "")) {
      const where = `"${selector}" in ${name}`;
      for (const [property, allowed] of Object.entries(OWN)) {
        const value = tokenIn(body, property);
        assert.ok(value === undefined || allowed.test(value), `${where} has ${property} ${value}.`);
      }
      if (PICTURE_GROUND.test(selector)) continue;
      assert.doesNotMatch(
        body,
        /#[\da-f]{3,8}\b|\b(?:rgb|hsl|oklch)a?\(/i,
        `${where} has a color.`,
      );
    }
  }
});
