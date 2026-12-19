import assert from "node:assert/strict";
import { join } from "node:path";
import { after, type TestContext } from "node:test";

import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright-core";

import type { PageReader } from "../../src/licenses/read-page.ts";
import type { ZipEntries } from "./archives.ts";
import { launchBrowser } from "./launch-browser.ts";
import { addressOf, arrive, type Serving, startServing } from "./serving.ts";

const BUILT_PAGES = join(import.meta.dirname, "../../dist/web");
/**
 * Far more than a step takes, also on a machine of GitHub that stands still for 15 seconds. A test
 * that waits longer is told which step it was.
 */
const STEP_TIMEOUT_MS = 30_000;

/** One for all tests of a file. Each test has a context of its own, which shares nothing. */
let browser: Promise<Browser> | null = null;
after(async () => {
  await (await browser)?.close();
});

export interface OpenOptions extends BrowserContextOptions {
  /** Errors in the console that the test causes, such as that of an answer with 401. */
  readonly expected?: readonly RegExp[];
}

export interface Site extends Serving {
  readonly address: string;
  /** Imports an archive as a person does, and waits until it is in the library. */
  readonly add: (name: string, entries: ZipEntries) => Promise<void>;
  /**
   * Opens a page in a browser of its own. Give it a path such as `/inbox`, and a `baseURL` when
   * something stands between the browser and the server.
   */
  readonly open: (path: string, options?: OpenOptions) => Promise<Page>;
}

export interface SiteOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly archives?: Readonly<Record<string, ZipEntries>>;
  /** Stands for the web when the pages of licenses are read. Without it, none may be read. */
  readonly readPage?: PageReader;
}

/**
 * Runs `serve` with the built pages on a free port, and a library of its own. The test fails when
 * a page writes an error to the console or asks another host for anything (AC-U17).
 */
export async function openSite(
  t: TestContext,
  { env = {}, archives = {}, readPage }: SiteOptions = {},
): Promise<Site> {
  const contexts: BrowserContext[] = [];
  const problems: string[] = [];
  // Before the server stops, because a page would tell that as an error.
  t.after(() => Promise.all(contexts.map((context) => context.close())));
  const serving = await startServing(
    t,
    { LICENSE_FETCH: String(readPage !== undefined), ...env },
    { pagesDir: BUILT_PAGES, ...(readPage === undefined ? {} : { readPage }) },
  );
  t.after(() => assert.deepEqual(problems, [], "The pages had no problem."));
  const address = await addressOf(serving.output);

  const open: Site["open"] = async (
    path,
    { expected = [], baseURL = address, ...options } = {},
  ) => {
    browser ??= launchBrowser();
    const context = await (await browser).newContext({ baseURL, ...options });
    contexts.push(context);
    context.setDefaultTimeout(STEP_TIMEOUT_MS);
    const note = (problem: string): void => {
      if (!expected.some((pattern) => pattern.test(problem))) problems.push(problem);
    };
    context.on("request", (request) => {
      const { protocol, origin } = new URL(request.url());
      if (protocol !== "data:" && protocol !== "blob:" && origin !== baseURL) {
        note(`Asked another host → ${request.url()}`);
      }
    });
    context.on("console", (message) => {
      if (message.type() === "error") note(`${message.text()} ${message.location().url}`);
    });
    context.on("weberror", (error) => note(String(error.error())));
    const page = await context.newPage();
    // Playwright takes over the dialog for files only while somebody listens, and begins that without
    // telling when it is done. A key that is pressed right after it would open a real one.
    page.on("filechooser", () => {});
    // Time goes on as usual, and a test can also move it: `page.clock.fastForward(5000)`.
    await page.clock.install();
    await page.goto(path);
    return page;
  };

  const add: Site["add"] = async (name, entries) => {
    await arrive(serving.root, name, entries);
    await serving.output.waitFor(new RegExp(`^Imported → ${name.replace(/\W/g, "\\$&")} `));
  };
  await Promise.all(Object.entries(archives).map(([name, entries]) => add(name, entries)));
  return { ...serving, address, add, open };
}
