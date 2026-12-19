// Measures AC-U1: how even the pages scroll on a library of `make-synthetic-library.ts`, with the
// real program and a real browser. Run nothing else meanwhile.
//
//   node scripts/bench-pages.ts <folder>
//
// It needs the built pages, and the browser of the tests of the pages. The library has no files, so
// a few generated pictures stand for all previews.
import { join, resolve } from "node:path";

import type { BrowserContext, Page } from "playwright-core";
import sharp from "sharp";

import { openDatabaseForReading } from "../src/db/database.ts";
import { launchBrowser } from "../test/support/launch-browser.ts";
import { startServeProgram } from "./serve-program.ts";

const LONGEST_FRAME_MS = 100;
/** For 95 of 100 frames, which is 30 in a second. */
const FRAME_MS = 33.4;
const MOST_CELLS = 2000;

const VIEWPORT = { width: 1400, height: 1000 };
/** A fast turn of the wheel, about 8,000 pixels in a second, because each one waits for a frame. */
const WHEEL_PX = 400;
const WHEEL_EVERY_MS = 16;
/** A pack of 50,000 assets takes more than 3 minutes. */
const SCROLL_LIMIT_MS = 600_000;
/** The browser rounds where it is. */
const AT_END_PX = 2;
/** Between two looks at whether the end is reached. */
const LOOK_EVERY_MS = 500;
const SLIDER_STEPS = 40;
const PICTURES = 8;
const CELLS = "[data-asset]";

interface Frames {
  readonly times: readonly number[];
  /** The most that were in the page at once. */
  readonly cells: number;
}

/** Notes the time of each frame, and counts the cells in it. */
const START_FRAMES = `{
  const frames = { times: [], cells: 0, isRunning: true };
  window.benchFrames = frames;
  let last = performance.now();
  const note = (now) => {
    if (!frames.isRunning) return;
    frames.times.push(now - last);
    last = now;
    frames.cells = Math.max(frames.cells, document.querySelectorAll("${CELLS}").length);
    requestAnimationFrame(note);
  };
  requestAnimationFrame((now) => {
    last = now;
    requestAnimationFrame(note);
  });
}`;
const STOP_FRAMES = `(() => {
  window.benchFrames.isRunning = false;
  return window.benchFrames;
})()`;
const PLACE = `(() => {
  const { scrollTop, clientHeight, scrollHeight } = document.querySelector("main");
  return { top: scrollTop, left: scrollHeight - clientHeight - scrollTop };
})()`;

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function measure(page: Page, act: () => Promise<void>): Promise<Frames> {
  await page.evaluate(START_FRAMES);
  await act();
  return (await page.evaluate(STOP_FRAMES)) as Frames;
}

/** Turns the wheel until the end of the page, or until the time is over. */
async function scrollOn(page: Page): Promise<void> {
  const until = performance.now() + SCROLL_LIMIT_MS;
  let looked = performance.now();
  let wasAtEnd = false;
  await page.mouse.move(VIEWPORT.width / 2, VIEWPORT.height / 2);
  while (performance.now() < until) {
    await page.mouse.wheel(0, WHEEL_PX);
    await pause(WHEEL_EVERY_MS);
    if (performance.now() - looked < LOOK_EVERY_MS) continue;
    looked = performance.now();
    const { left } = (await page.evaluate(PLACE)) as { left: number };
    // More may be on its way, so the end has to be there twice.
    if (left < AT_END_PX && wasAtEnd) return;
    wasAtEnd = left < AT_END_PX;
  }
}

async function moveSlider(page: Page): Promise<void> {
  await page.getByRole("slider", { name: "Size" }).focus();
  for (const key of ["ArrowRight", "ArrowLeft"]) {
    for (let step = 0; step < SLIDER_STEPS; step += 1) {
      await page.keyboard.press(key);
      await pause(WHEEL_EVERY_MS);
    }
  }
}

/** Prints what was measured, and says whether it is good enough. */
function report(name: string, { times, cells }: Frames): boolean {
  const sorted = times.toSorted((a, b) => a - b);
  const at = (part: number): number => sorted[Math.ceil(sorted.length * part) - 1] ?? 0;
  const isGood = at(1) <= LONGEST_FRAME_MS && at(0.95) <= FRAME_MS && cells < MOST_CELLS;
  const numbers = [0.5, 0.95, 1].map((part) => at(part).toFixed(1));
  console.log(
    `${isGood ? "Good" : "Too slow"} → ${name}: ${times.length} frames, p50 ${numbers[0]} ms, ` +
      `p95 ${numbers[1]} ms, max ${numbers[2]} ms, at most ${cells} cells.`,
  );
  return isGood && times.length > 0;
}

/** Answers every preview with one of a few pictures, as fast as from the disk. */
async function drawPreviews(context: BrowserContext): Promise<void> {
  const pictures = new Map<string, readonly Buffer[]>();
  for (const size of [256, 1024]) {
    const drawn = Array.from({ length: PICTURES }, (_, index) =>
      sharp({
        create: {
          width: size,
          height: size,
          channels: 3,
          background: "#808080",
          noise: { type: "gaussian", mean: 60 + index * 20, sigma: 30 },
        },
      })
        .webp()
        .toBuffer(),
    );
    pictures.set(String(size), await Promise.all(drawn));
  }
  let next = 0;
  await context.route(/\/preview\?size=/, async (route) => {
    const size = new URL(route.request().url()).searchParams.get("size") ?? "";
    next += 1;
    const body = pictures.get(size)?.[next % PICTURES];
    if (body === undefined) throw new Error(`No picture has the size "${size}".`);
    await route.fulfill({ contentType: "image/webp", body });
  });
}

async function findLargestPack(folder: string): Promise<{ id: string; assets: number }> {
  const db = await openDatabaseForReading(join(folder, "data", "satchel.sqlite"));
  if (db === null) throw new Error(`"${folder}" has no library. Make one first.`);
  try {
    return await db
      .selectFrom("assets")
      .select(({ fn }) => ["pack_id as id", fn.countAll<number>().as("assets")])
      .groupBy("pack_id")
      .orderBy("assets", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
  } finally {
    await db.destroy();
  }
}

const [named] = process.argv.slice(2);
if (named === undefined) throw new Error("Name the folder of a synthetic library.");
const folder = resolve(named);
const pack = await findLargestPack(folder);
const program = await startServeProgram(folder);
try {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ baseURL: program.address, viewport: VIEWPORT });
    await drawPreviews(context);
    const page = await context.newPage();
    const places = [
      ["the library", "/"],
      [`a pack of ${pack.assets} assets`, `/?packId=${pack.id}`],
    ] as const;
    for (const [name, path] of places) {
      await page.goto(path);
      await page.locator(CELLS).first().waitFor();
      const scrolled = await measure(page, () => scrollOn(page));
      const { top, left } = (await page.evaluate(PLACE)) as { top: number; left: number };
      const resized = await measure(page, () => moveSlider(page));
      const results = [
        report(`scrolling ${name}`, scrolled),
        report(`changing the size of the cells in ${name}`, resized),
      ];
      console.log(`It scrolled ${Math.round(top)} pixels, and ${Math.round(left)} were left.`);
      if (results.includes(false) || left >= AT_END_PX) process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
} finally {
  await program.stop();
}
