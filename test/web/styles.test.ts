import assert from "node:assert/strict";
import { glob, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";

const SOURCES = join(import.meta.dirname, "../../web/src");
/** Every page has these. */
const SHARED = ["tokens.css", "base.css", "header.css"];
/** The style sheets of each page, or of pages that are shown together. A new one is one more line. */
const PAGES: Readonly<Record<string, readonly string[]>> = {
  library: ["library.css", "pack.css", "asset.css"],
  inbox: ["inbox.css", "upload.css"],
  licenses: ["licenses.css"],
  settings: ["settings.css"],
};

const THEMES = ["light", "dark"] as const;
type Theme = (typeof THEMES)[number];
const TEXT_CONTRAST = 4.5;
/** What text stands on, and in which colors. Every other pair is a mistake. */
const TEXTS: Readonly<Record<string, readonly string[]>> = {
  ground: ["ink", "quiet", "act", "warn", "ok", "no"],
  raised: ["ink", "quiet", "act", "warn", "ok", "no"],
  slot: ["ink"],
  act: ["act-ink"],
  "warn-fill": ["warn-ink"],
};
/**
 * What a picture is shown on. It is compared with a game, so it is the same in both themes. No text
 * stands there, which a test of AC-U93 checks.
 */
const PICTURE_GROUND = /^\.stage\[data-ground="\w+"\]$/;
/** Behind the login and the filters, where no text is. */
const SHADE = "rgb(15 19 30 / 55%)";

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

/** The colors of `tokens.css`, each as it is in one theme. */
function readTokens(sheet: string, theme: Theme): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  for (const [, name = "", value = ""] of sheet.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    const both = /^light-dark\((#\w{6}), (#\w{6})\)$/.exec(value);
    const color = both === null ? value : both[theme === "light" ? 1 : 2];
    if (color !== undefined && /^#\w{6}$/.test(color)) tokens.set(name, color);
  }
  return tokens;
}

/** The contrast of two colors as WCAG 2 has it, from 1 to 21. */
function contrastOf(one: string, other: string): number {
  const [darker = 0, lighter = 0] = [one, other].map(luminanceOf).sort((a, b) => a - b);
  return (lighter + 0.05) / (darker + 0.05);
}

function luminanceOf(color: string): number {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((start) => {
    const part = Number.parseInt(color.slice(start, start + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test("the contrast is computed as WCAG has it", () => {
  assert.equal(contrastOf("#ffffff", "#000000"), 21);
  assert.equal(contrastOf("#777777", "#777777"), 1);
  assert.equal(contrastOf("#ffffff", "#767676").toFixed(2), "4.54");
});

test("AC-U120 text has enough contrast in both themes", async () => {
  const tokens = (await readSheets()).get("tokens.css") ?? "";
  for (const theme of THEMES) {
    const colors = readTokens(tokens, theme);
    for (const [surface, texts] of Object.entries(TEXTS)) {
      for (const text of texts) {
        const [below, above] = [colors.get(surface), colors.get(text)];
        assert.ok(below !== undefined && above !== undefined, `${text} on ${surface} are colors.`);
        const contrast = contrastOf(below, above);
        assert.ok(
          contrast >= TEXT_CONTRAST,
          `${text} on ${surface} has ${contrast.toFixed(2)} in the ${theme} theme.`,
        );
      }
    }
  }
});

/** What was measured above is all that the pages use. */
test("AC-U120 the pages use no color that was not measured", async () => {
  const TEXT_COLORS = new Set(Object.values(TEXTS).flat());
  const tokenIn = (body: string, property: string): string | undefined =>
    new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(body)?.[1];
  const nameOf = (value: string): string => /^var\(--([\w-]+)\)$/.exec(value)?.[1] ?? value;
  for (const [name, sheet] of await readSheets()) {
    if (name === "tokens.css") continue;
    for (const { selector, body } of rulesOf(sheet)) {
      const where = `"${selector}" in ${name}`;
      const color = nameOf(tokenIn(body, "color") ?? "inherit");
      const surface = nameOf(tokenIn(body, "background") ?? "none");
      assert.ok(color === "inherit" || TEXT_COLORS.has(color), `${where} has text in ${color}.`);
      const isSurface = surface === "none" || surface === SHADE || surface in TEXTS;
      // The fill of a bar or a mark, which nobody reads text on.
      const isMark = /::(before|after|-webkit-progress|-moz-progress)/.test(selector);
      assert.ok(
        isSurface || isMark || PICTURE_GROUND.test(selector),
        `${where} stands on ${surface}.`,
      );
      if (color !== "inherit" && surface in TEXTS) {
        assert.ok(TEXTS[surface]?.includes(color), `${where} has ${color} on ${surface}.`);
      }
    }
  }
});
