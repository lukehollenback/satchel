import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import { runCli } from "../src/cli.ts";
import { PageFailedError, type PageReader, PageRefusedError } from "../src/licenses/read-page.ts";
import { writeZip } from "./support/archives.ts";
import { deferred } from "./support/deferred.ts";
import { fakeReader, NO_READER } from "./support/license-copies.ts";
import { sidecarJson, writeSidecar } from "./support/sidecars.ts";

interface Commands {
  readonly addPack: (name: string, license: object) => Promise<void>;
  readonly run: (
    command: string,
    readPage: PageReader,
    onOutput?: (output: string) => void,
    changes?: Record<string, string>,
    pagesTimeoutMs?: number,
  ) => Promise<{ readonly code: number; readonly output: string }>;
}

async function withCommands(work: (commands: Commands) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "satchel-pages-"));
  const env = { LIBRARY_ROOT: root, DATA_DIR: join(root, "data"), LICENSE_FETCH: "true" };
  try {
    await mkdir(join(root, "downloads"));
    await work({
      addPack: async (name, license) => {
        const inDownloads = async (path: string) => join(root, "downloads", path);
        await writeZip(await inDownloads(`${name}.zip`), { "a.dat": name });
        await writeSidecar({ inDownloads }, `${name}.zip`, sidecarJson({ name, license }));
      },
      run: async (
        command,
        readPage,
        onOutput = () => {},
        changes = {},
        pagesTimeoutMs = 60_000,
      ) => {
        let output = "";
        const write = (text: string): void => {
          output += text;
          onOutput(output);
        };
        const code = await runCli([command], { ...env, ...changes }, write, {
          readPage,
          pagesTimeoutMs,
        });
        return { code, output };
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const PAGE = "https://example.com/license";
/** A test that hangs fails under its own name, and does not hold up all the others. */
const LIMITED = { timeout: 60_000 };

test("AC-L25 import ends well when pages refuse, and says who is needed for what", LIMITED, () =>
  withCommands(async ({ addPack, run }) => {
    await addPack("Forest", { name: "Kept License", url: `${PAGE}/kept` });
    await addPack("Ocean", { name: "Closed License", url: `${PAGE}/closed` });
    await addPack("Desert", { name: "Slow \u001b[31mLicense", url: `${PAGE}/slow` });
    await addPack("Meadow", { name: "No Address" });
    const { readPage, asked } = fakeReader((url) => {
      if (url.endsWith("closed")) return new PageRefusedError("The site does not let Satchel in.");
      if (url.endsWith("slow")) return new PageFailedError("The page took too long.");
      return "Terms.";
    });
    const { code, output } = await run("import", readPage);
    assert.equal(code, 0, output);
    assert.equal(asked.length, 3);
    assert.match(output, /4 imported, 0 held as possible updates, 0 failed/);
    const [, list = ""] = output.split(
      "3 licenses need a person, because Satchel has no copy of their text:\n",
    );
    assert.deepEqual(list.trimEnd().split("\n"), [
      `  Closed License → ${PAGE}/closed → The site does not let Satchel in.`,
      "  No Address → no web address is known",
      `  Slow [31mLicense → ${PAGE}/slow → The page took too long.`,
    ]);
    const again = await run("import", readPage);
    assert.equal(again.code, 0);
    assert.equal(asked.length, 3, "nobody is asked again");
    assert.match(again.output, /3 licenses need a person/);
  }),
);

test(
  "AC-L28 import reads nothing with LICENSE_FETCH=false, and catches up once it may",
  LIMITED,
  () =>
    withCommands(async ({ addPack, run }) => {
      await addPack("Forest", { name: "Example License", url: PAGE });
      const { readPage, asked } = fakeReader();
      const off = await run("import", readPage, undefined, { LICENSE_FETCH: "false" });
      assert.equal(off.code, 0);
      assert.deepEqual(asked, []);
      assert.match(
        off.output,
        /1 license needs a person, because Satchel has no copy of its text:\n {2}Example License → https:\/\/example\.com\/license\n/,
      );
      const on = await run("import", readPage);
      assert.deepEqual(asked, [PAGE]);
      assert.doesNotMatch(on.output, /needs? a person/);
    }),
);

test(
  "AC-L25 watch saves pages that still wait, and a stop does not wait for a slow one",
  LIMITED,
  () =>
    withCommands(async ({ addPack, run }) => {
      await addPack("Forest", { name: "Example License", url: PAGE });
      const { readPage } = fakeReader();
      await run("import", readPage, undefined, { LICENSE_FETCH: "false" });

      const reading = deferred();
      const endless: PageReader = (_url, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          reading.resolve();
        });
      const watching = run("watch", endless);
      await Promise.race([reading.promise, watching]);
      // `watch` takes its signals from the process, so this stops it the way the system would.
      process.emit("SIGINT");
      const stopped = await watching;
      assert.equal(stopped.code, 0, stopped.output);

      let isSaved = false;
      const next = await run("watch", readPage, (output) => {
        if (isSaved || !output.includes("License text saved → Example License\n")) return;
        isSaved = true;
        process.emit("SIGINT");
      });
      assert.equal(next.code, 0);
      const { output } = await run("import", readPage);
      assert.doesNotMatch(output, /needs? a person/);
    }),
);

test("watch says which license needs a person, and why", LIMITED, () =>
  withCommands(async ({ addPack, run }) => {
    await addPack("Forest", { name: "Closed License", url: PAGE });
    let isTold = false;
    const { readPage } = fakeReader(
      () => new PageRefusedError("The site does not let Satchel in."),
    );
    const { output } = await run("watch", readPage, (text) => {
      if (isTold || !text.includes("License text needed")) return;
      isTold = true;
      process.emit("SIGINT");
    });
    assert.match(
      output,
      /License text needed → Closed License → https:\/\/example\.com\/license → The site does not let Satchel in\./,
    );
  }),
);

/** Never resolves, and rejects when the command stops. */
const untilStopped = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

test(
  "AC-L25 import prints its results before it waits for pages, and says how many it reads",
  LIMITED,
  () =>
    withCommands(async ({ addPack, run }) => {
      // A page that waits already takes the only place, unless pages have places of their own.
      await addPack("Forest", { name: "Forest License", url: `${PAGE}/forest` });
      await run("import", NO_READER, undefined, { LICENSE_FETCH: "false" });
      await addPack("Ocean", { name: "Ocean License", url: `${PAGE}/ocean` });
      const printed = deferred();
      const limit = new AbortController();
      const { readPage } = fakeReader();
      const { code, output } = await run(
        "import",
        async (url, signal) => {
          // Without places of its own, the first page gives up here, and the test fails below.
          const late = setTimeout(10_000, undefined, { signal: limit.signal });
          await Promise.race([printed.promise, untilStopped(signal), late]);
          return readPage(url, signal);
        },
        (text) => {
          if (!text.includes("Still reading")) return;
          assert.match(text, /1 imported, 0 held[\s\S]*Still reading 2 license pages/);
          printed.resolve();
        },
        { JOB_CONCURRENCY: "1" },
      );
      limit.abort();
      assert.equal(code, 0);
      assert.match(output, /Still reading 2 license pages/);
      assert.doesNotMatch(output, /next start|needs? a person/);
    }),
);

test(
  "AC-L25 import waits for all pages together, and leaves the rest to the next start",
  LIMITED,
  () =>
    withCommands(async ({ addPack, run }) => {
      for (let pack = 0; pack < 6; pack += 1) {
        await addPack(`Pack${pack}x`, { name: `License ${pack}`, url: `${PAGE}/${pack}` });
      }
      const { readPage, asked } = fakeReader();
      const slow: PageReader = (url, signal) =>
        url.endsWith("/0") ? readPage(url, signal) : untilStopped(signal);
      const first = await run("import", slow, undefined, undefined, 50);
      assert.equal(first.code, 0, first.output);
      assert.match(first.output, /6 imported/);
      assert.match(
        first.output,
        /5 license pages were not read in time\. The next start reads them\./,
      );
      assert.doesNotMatch(first.output, /needs? a person/);
      const second = await run("import", readPage);
      assert.equal(asked.length, 6);
      assert.doesNotMatch(second.output, /next start|needs? a person/);
    }),
);

test("AC-L25 watch imports a new archive while the only page it waits for is slow", LIMITED, () =>
  withCommands(async ({ addPack, run }) => {
    await addPack("Forest", { name: "Forest License", url: PAGE });
    await run("import", NO_READER, undefined, { LICENSE_FETCH: "false" });
    const imported = deferred();
    const limit = new AbortController();
    const { output } = await run(
      "watch",
      async (_url, signal) => {
        await addPack("Ocean", { name: "MIT License" });
        // Without places of its own, this page gives up here, and the test fails below.
        const late = setTimeout(15_000, undefined, { signal: limit.signal });
        await Promise.race([imported.promise, untilStopped(signal), late]);
        process.emit("SIGINT");
        return untilStopped(signal);
      },
      (text) => {
        if (text.includes("Imported → Ocean.zip")) imported.resolve();
      },
      { JOB_CONCURRENCY: "1" },
    );
    limit.abort();
    assert.match(output, /Imported → Ocean\.zip[\s\S]*Stopping/);
  }),
);
