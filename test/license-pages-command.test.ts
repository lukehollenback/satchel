import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runCli } from "../src/cli.ts";
import { PageFailedError, type PageReader, PageRefusedError } from "../src/licenses/read-page.ts";
import { writeZip } from "./support/archives.ts";
import { deferred } from "./support/deferred.ts";
import { fakeReader } from "./support/license-copies.ts";
import { sidecarJson, writeSidecar } from "./support/sidecars.ts";

interface Commands {
  readonly addPack: (name: string, license: object) => Promise<void>;
  readonly run: (
    command: string,
    readPage: PageReader,
    onOutput?: (output: string) => void,
    changes?: Record<string, string>,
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
      run: async (command, readPage, onOutput = () => {}, changes = {}) => {
        let output = "";
        const write = (text: string): void => {
          output += text;
          onOutput(output);
        };
        const code = await runCli([command], { ...env, ...changes }, write, { readPage });
        return { code, output };
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const PAGE = "https://example.com/license";

test("AC-L25 import ends well when pages refuse, and says who is needed for what", () =>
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
  }));

test("AC-L28 import reads nothing with LICENSE_FETCH=false, and catches up once it may", () =>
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
  }));

test("AC-L25 watch saves pages that still wait, and a stop does not wait for a slow one", () =>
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
  }));

test("watch says which license needs a person, and why", () =>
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
  }));
