// Makes the pictures of the README: a library of made-up packs, as the real program shows it.
//
//   npm run build
//   node scripts/make-readme-pictures.ts
//
// It writes docs/pictures/. It needs the browser of the tests of the pages.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Browser, Page } from "playwright-core";
import sharp from "sharp";

import { writeZip } from "../test/support/archives.ts";
import { launchBrowser } from "../test/support/launch-browser.ts";
import { sidecarJson } from "../test/support/sidecars.ts";
import { critters, gems, landscapes, potions, sounds, tiles } from "./picture-art.ts";
import { type ServeProgram, startServeProgram } from "./serve-program.ts";

const PICTURES = join(import.meta.dirname, "../docs/pictures");
const VIEWPORT = { width: 1280, height: 800 };
const THEMES = ["light", "dark"] as const;
const QUALITY = 80;
const DRAWN_LIMIT_MS = 30_000;

const OPEN_LICENSE = {
  name: "Example Open License",
  url: "https://license.example/open",
  terms: {
    commercial_use: { value: "yes" },
    modification: { value: "yes" },
    attribution_required: { value: "no" },
    ai_training: { value: "no" },
    resale_as_asset: { value: "no" },
  },
};
const STUDIO_LICENSE = { ...OPEN_LICENSE, name: "Example Studio License", url: null };

const PACKS = [
  { name: "Airy Hills", vendor: "Sample Works", license: OPEN_LICENSE, draw: landscapes },
  { name: "Bright Gems", vendor: "Example Studio", license: STUDIO_LICENSE, draw: gems },
  { name: "Little Critters", vendor: "Sample Works", license: OPEN_LICENSE, draw: critters },
  { name: "Potion Shelf", vendor: "Example Studio", license: STUDIO_LICENSE, draw: potions },
  { name: "Simple Ground", vendor: "Sample Works", license: OPEN_LICENSE, draw: tiles },
  { name: "Small Sounds", vendor: "Sample Works", license: OPEN_LICENSE, draw: sounds },
];

/** Puts the packs where `serve` finds them at its start. */
async function makeLibrary(folder: string): Promise<void> {
  const downloads = join(folder, "library", "downloads");
  await mkdir(downloads, { recursive: true });
  await mkdir(join(folder, "data"));
  for (const { name, vendor, license, draw } of PACKS) {
    const archive = `${name.toLowerCase().replaceAll(" ", "-")}.zip`;
    const files = { ...(await draw()), "License.txt": `${license.name}\n\nUse it in any game.` };
    const sidecar = sidecarJson({ name, vendor, license });
    await writeFile(join(downloads, `${archive}.satchel.json`), JSON.stringify(sidecar));
    await writeZip(join(downloads, archive), files);
  }
}

/** The notice of the Inbox that one of the licenses is not confirmed. */
const openLicenseNotice = (page: Page) =>
  page
    .getByRole("listitem")
    .filter({ hasText: "License Not Confirmed" })
    .filter({ hasText: OPEN_LICENSE.name });

async function untilImported(page: Page): Promise<void> {
  await page.goto("/inbox");
  await openLicenseNotice(page).waitFor();
  // Each import is a line of its own, and nothing else has the number of its assets.
  const lines = page.getByText(/^\d+ Assets?$/);
  await lines.nth(PACKS.length - 1).waitFor();
}

/** One of the two licenses, so that the pictures show both states. */
async function confirmOne(page: Page): Promise<void> {
  await openLicenseNotice(page).getByRole("link", { name: "Review" }).click();
  await page.getByRole("button", { name: /^Confirm for / }).click();
  await page.getByText(/^Confirmed for /).waitFor();
}

/** Waits until every picture that can be seen is there. */
async function untilDrawn(page: Page): Promise<void> {
  await page.locator("[data-asset] img").first().waitFor();
  const until = performance.now() + DRAWN_LIMIT_MS;
  for (;;) {
    const missing = await page.evaluate<number>(`
      [...document.querySelectorAll("[data-asset], .asset .stage")]
        .filter((place) => place.getBoundingClientRect().top < innerHeight)
        .filter((place) => place.querySelector("canvas") === null)
        .map((place) => place.querySelector("img"))
        .filter((image) => image === null || !image.complete || image.naturalWidth === 0).length
    `);
    if (missing === 0) return;
    if (performance.now() > until) throw new Error(`${missing} pictures did not come.`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function save(page: Page, name: string): Promise<void> {
  await untilDrawn(page);
  // So that no cell is shown as pointed at.
  await page.mouse.move(0, 0);
  const picture = await sharp(await page.screenshot())
    .webp({ quality: QUALITY })
    .toBuffer();
  await writeFile(join(PICTURES, `${name}.webp`), picture);
  console.log(`${name}.webp → ${Math.ceil(picture.length / 1024)} KB`);
}

async function takePictures(browser: Browser, { address }: ServeProgram): Promise<void> {
  const options = { baseURL: address, viewport: VIEWPORT };
  const first = await browser.newPage(options);
  await untilImported(first);
  await confirmOne(first);
  for (const theme of THEMES) {
    const page = await browser.newPage({ ...options, colorScheme: theme });
    await page.goto("/");
    await save(page, `library-${theme}`);
    await page.getByRole("link", { name: "Little Critters", exact: true }).click();
    await page.getByRole("link", { name: /^Jade Walk/ }).click();
    await page.getByRole("complementary", { name: "Asset" }).getByRole("heading").first().waitFor();
    await save(page, `pack-${theme}`);
  }
}

const folder = await mkdtemp(join(tmpdir(), "satchel-pictures-"));
try {
  await makeLibrary(folder);
  await mkdir(PICTURES, { recursive: true });
  const program = await startServeProgram(folder);
  try {
    const browser = await launchBrowser();
    try {
      await takePictures(browser, program);
    } finally {
      await browser.close();
    }
  } finally {
    await program.stop();
  }
} finally {
  await rm(folder, { recursive: true, force: true });
}
