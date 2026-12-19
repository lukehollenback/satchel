import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { Budget } from "../../src/archive/budget.ts";
import { type ArchiveError, extractArchive } from "../../src/archive/extract.ts";
import { openSevenZip } from "../../src/archive/read-seven-zip.ts";
import { runSevenZip } from "../../src/archive/seven-zip-process.ts";
import type { SourceEntry } from "../../src/archive/source.ts";
import {
  type FakeSevenZip,
  type FakeSevenZipBehavior,
  prepareSevenZip,
  type SevenZipTool,
  writeFakeSevenZip,
  writeSevenZip,
} from "../support/archives.ts";
import {
  assertFails,
  createWorkspace,
  exists,
  tree,
  type Workspace,
} from "../support/workspace.ts";

const SIGNATURES = {
  sevenZip: Buffer.from("377abcaf271c0004", "hex"),
  rar4: Buffer.from("526172211a0700cf", "hex"),
  rar5: Buffer.from("526172211a070100", "hex"),
};
const LIMITS = { maxBytes: 1000, maxFiles: 10 };
const IS_WINDOWS = process.platform === "win32";

/** Checksums of `hello` and `bye`. */
const LISTING = [
  "Path = a.txt\nSize = 5\nCRC = 3610A686\n\n",
  "Path = empty.txt\nSize = 0\nCRC = \n\n",
  "Path = b.txt\nSize = 3\nCRC = 77379134\n\n",
].join("");

let workspace: Workspace;
let sevenZip: SevenZipTool;

before(async () => {
  workspace = await createWorkspace();
  sevenZip = await prepareSevenZip();
});

after(async () => {
  await sevenZip.dispose();
  await workspace.dispose();
});

interface FakeCase {
  readonly tool: FakeSevenZip;
  readonly archive: string;
  readonly out: string;
  readonly extract: () => Promise<{ readonly warnings: readonly string[] }>;
}

async function fakeCase(
  behavior: FakeSevenZipBehavior,
  name = "pack.7z",
  bytes = SIGNATURES.sevenZip,
): Promise<FakeCase> {
  const { dir, out } = await workspace.sandbox();
  const tool = await writeFakeSevenZip(dir, behavior);
  const archive = join(dir, name);
  await writeFile(archive, bytes);
  const options = { limits: LIMITS, sevenZipPath: tool.path };
  return { tool, archive, out, extract: () => extractArchive(archive, out, options) };
}

/** How 7-Zip is told which archive to read: by its path on Windows, and by a link elsewhere. */
function inputFor(archive: string, linkName: string): string {
  return IS_WINDOWS ? archive : linkName;
}

async function assertGone(processId: number): Promise<void> {
  assert.ok(processId > 0);
  assert.throws(() => process.kill(processId, 0), { code: "ESRCH" });
}

describe("the output stream is cut into files by the listing", () => {
  test("files get their contents and 7-Zip is told to write to its output", async () => {
    const { tool, archive, out, extract } = await fakeCase({
      listing: LISTING,
      output: "hellobye",
    });
    await extract();
    const input = inputFor(archive, "input.7z");
    assert.deepEqual(await tree(out), { "a.txt": "hello", "empty.txt": "", "b.txt": "bye" });
    assert.deepEqual(await tool.calls(), [
      `l -slt -ba -sccUTF-8 -bd -pnone -t7z -- ${input}`,
      `x -so -bd -pnone -t7z -- ${input}`,
    ]);
  });

  for (const [label, behavior, message] of [
    ["shorter than the listing", { output: "helloby" }, /less than it lists/],
    ["longer than the listing", { output: "hellobye!" }, /more than it lists/],
    ["different from the checksums", { output: "hellobyf" }, /checksum of "b.txt"/],
    [
      "complete but followed by an exit code",
      { output: "hellobye", extractExitCode: 2 },
      /exit code 2/,
    ],
  ] as const) {
    test(`AC-I3 output that is ${label} is corrupt`, async () => {
      const { out, extract } = await fakeCase({ listing: LISTING, ...behavior });
      await assertFails(extract(), "corrupt", message);
      assert.equal(await exists(out), false);
    });
  }
});

describe("the process never outlives the work", () => {
  test("AC-I3 it is killed when a check fails while it still runs", async () => {
    const { tool, extract } = await fakeCase({
      listing: LISTING,
      output: "wrong contents",
      stallOn: "x",
    });
    await assertFails(extract(), "corrupt");
    await assertGone(await tool.lastProcessId());
  });

  test("AC-I3 it is killed when the listing fails a check", async () => {
    const listing = `${LISTING}Path = ../evil\nSize = 0\nCRC = \n\n`;
    const { tool, extract } = await fakeCase({ listing, stallOn: "l" });
    await assertFails(extract(), "unsafe_path");
    await assertGone(await tool.lastProcessId());
  });

  for (const stallOn of ["l", "x"] as const) {
    test(`AC-I3 it is killed when the ${stallOn} command goes silent`, async () => {
      const { tool, archive } = await fakeCase({ listing: LISTING, output: "hello", stallOn });
      const budget = new Budget(LIMITS);
      const request = { tool: tool.path, path: archive, label: "pack.7z", budget, idleMs: 1000 };
      const work = async () => {
        const opened = await openSevenZip(request, () => {});
        try {
          await opened.finish();
        } finally {
          await opened.close();
        }
      };
      await assertFails(work(), "corrupt", /stopped responding/);
      await assertGone(await tool.lastProcessId());
      assert.deepEqual(
        (await readdir(workspace.temp)).filter((name) => name.startsWith("satchel-7z-")),
        [],
      );
    });
  }
});

describe("the archive type comes from the signature", () => {
  for (const [label, name, bytes, type, linkName] of [
    ["a 7z", "a.7z", SIGNATURES.sevenZip, "-t7z", "input.7z"],
    ["a rar 4", "a.rar", SIGNATURES.rar4, "-trar", "input.rar"],
    ["a rar 5", "a.rar", SIGNATURES.rar5, "-trar5", "input.rar"],
    ["a rar 5 named .7z", "a.7z", SIGNATURES.rar5, "-trar5", "input.rar"],
  ] as const) {
    test(`${label} is forced to its type for both commands`, async () => {
      const fake = { listing: LISTING, output: "hellobye" };
      const { tool, archive, extract } = await fakeCase(fake, name, bytes);
      const expected = `${type} -- ${inputFor(archive, linkName)}`;
      await extract();
      const calls = await tool.calls();
      assert.equal(calls.length, 2);
      for (const call of calls) assert.ok(call.endsWith(expected), call);
    });
  }

  test("AC-I3 any other signature is corrupt and 7-Zip is not started", async () => {
    for (const bytes of [
      Buffer.from("BZh91AY&SY"),
      Buffer.from("Rar!\x1a\x07\x02\x00"),
      Buffer.alloc(0),
    ]) {
      const { tool, extract } = await fakeCase({ listing: LISTING }, "a.rar", bytes);
      await assertFails(extract(), "corrupt");
      assert.equal(await exists(`${tool.path}.calls`), false);
    }
  });
});

/** Lists and reads an archive as on the given platform, without writing a pack. */
async function readAs(
  platform: NodeJS.Platform,
  tool: string,
  path: string,
  budget = new Budget(LIMITS),
): Promise<string[]> {
  const listed: string[] = [];
  const request = { tool, path, label: basename(path), budget, platform };
  const opened = await openSevenZip(request, (entry) => listed.push(entry.path));
  try {
    await opened.finish();
  } finally {
    await opened.close();
  }
  return listed;
}

describe("on Windows the archive is passed by its path, without a link", () => {
  test("the argument depends on the platform", async () => {
    const { tool, archive } = await fakeCase({ listing: LISTING, output: "hellobye" });
    await readAs("win32", tool.path, archive);
    await readAs("linux", tool.path, archive);
    const inputs = (await tool.calls()).map((call) => call.split(" -- ")[1]);
    assert.deepEqual(inputs, [archive, archive, "input.7z", "input.7z"]);
  });

  test("a relative path is made absolute", async () => {
    const { tool, archive } = await fakeCase({ listing: LISTING, output: "hellobye" });
    await readAs("win32", tool.path, relative(process.cwd(), archive));
    assert.ok((await tool.calls())[0]?.endsWith(` -- ${archive}`));
  });

  test("the real tool reads it and its messages show no path", async () => {
    const { dir } = await workspace.sandbox();
    const folder = join(dir, "my downloads");
    await mkdir(folder);
    const good = join(folder, "good one.7z");
    await writeSevenZip(good, { "a.txt": "A" }, { tool: sevenZip });
    assert.deepEqual(await readAs("win32", sevenZip.path, good), ["a.txt"]);

    const locked = join(folder, "locked one.7z");
    await writeSevenZip(locked, { "a.txt": "A" }, { tool: sevenZip, password: "secret" });
    await assertFails(readAs("win32", sevenZip.path, locked), "encrypted", /^"locked one\.7z" is/);

    for (const name of ["password-pack.7z", "Can not open encrypted archive. Wrong password.7z"]) {
      const garbage = join(folder, name);
      await writeFile(garbage, Buffer.concat([SIGNATURES.sevenZip, Buffer.from("garbage")]));
      const start = `7-Zip could not read "${name}": Open ERROR: `;
      await assert.rejects(readAs("win32", sevenZip.path, garbage), (error: ArchiveError) => {
        assert.equal(error.reason, "corrupt");
        assert.ok(error.message.startsWith(start), error.message);
        // The versions of 7-Zip write the second word in two ways.
        const rest = error.message.slice(start.length);
        assert.match(rest, /^Can ?not open the file as \[7z\] archive\.$/);
        return true;
      });
    }
  });
});

describe("leftovers are counted and skipped without being remembered", () => {
  const entry = (path: string) => `Path = ${path}\nSize = 0\nCRC = \n\n`;

  test("AC-I3 more listed files than the work limit are refused while listing", async () => {
    const leftovers = Array.from({ length: 20 }, (_, index) => entry(`__MACOSX/${index}`)).join("");
    // The tool never ends its listing, so only a refusal that comes before its end is in time.
    const { tool, archive } = await fakeCase({ listing: leftovers + entry("a"), stallOn: "l" });
    const budget = new Budget({ maxBytes: 1000, maxFiles: 10 });
    const seen: string[] = [];
    const opening = openSevenZip(
      { tool: tool.path, path: archive, label: "pack.7z", budget, idleMs: 2000 },
      ({ path }) => void seen.push(path),
    );
    await assertFails(opening, "too_many_files", /EXTRACT_MAX_FILES/);
    assert.equal(seen.length, 20, "the first one over twice the limit was refused");
    assert.equal((await tool.calls()).length, 1);
  });

  test("AC-I3 their names do not stay in memory", async () => {
    const count = 20_000;
    const long = `${"x".repeat(220)}/`.repeat(4);
    const listing: string[] = [];
    for (let index = 0; index < count; index += 1) {
      listing.push(entry(`__MACOSX/${long}${index}`));
      // A few kept names in between must not hold on to the text around them.
      if (index % 100 === 0) listing.push(entry(`a kept file ${index}.txt`));
    }
    const { tool, archive } = await fakeCase({ listing: listing.join("") });
    listing.length = 0;
    const kept: SourceEntry[] = [];
    const budget = new Budget({ maxBytes: 1, maxFiles: count });
    const request = { tool: tool.path, path: archive, label: "pack.7z", budget };
    const before = usedMemory();
    const opened = await openSevenZip(request, (listed) => {
      if (!listed.path.startsWith("__MACOSX")) kept.push(listed);
    });
    const held = usedMemory() - before;
    await opened.close();
    assert.equal(kept.length, count / 100);
    assert.ok(held < 5_000_000, `${held} bytes are held for ${count} leftovers`);
  });
});

/** Heap in use after a full collection, so that only reachable memory counts. */
function usedMemory(): number {
  setFlagsFromString("--expose-gc");
  runInNewContext("gc")();
  return process.memoryUsage().heapUsed;
}

async function drain(chunks: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of chunks);
}

test("AC-I3 a rar with a hard link entry is refused", async () => {
  const listing = `${LISTING}Path = stolen.txt\nSize = 5\nCRC = 3610A686\nHard Link = /etc/passwd\n\n`;
  const { out, extract } = await fakeCase({ listing }, "a.rar", SIGNATURES.rar5);
  await assertFails(extract(), "link_entry");
  assert.equal(await exists(out), false);
});

describe("with the real tool", () => {
  // Windows allows no wildcard in a name, but it has other characters that a shell would expand.
  const special = IS_WINDOWS ? "%TEMP% ^& pack.7z" : "pa*k.7z";
  for (const name of [special, "@at.7z", "-dash.7z", "password, encrypted.7z"]) {
    test(`an archive named ${name} reads only itself`, async () => {
      const { dir, out } = await workspace.sandbox();
      await writeSevenZip(join(dir, "plain.7z"), { "a.txt": "A" }, { tool: sevenZip });
      await rename(join(dir, "plain.7z"), join(dir, name));
      await writeFile(join(dir, "pack.7z"), "decoy");
      await extractArchive(join(dir, name), out, { limits: LIMITS, sevenZipPath: sevenZip.path });
      assert.deepEqual(await tree(out), { "a.txt": "A" });
    });
  }

  test("AC-I21 a 7z that encrypts only its contents is encrypted", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "locked.7z");
    const options = { tool: sevenZip, password: "secret", plainNames: true };
    await writeSevenZip(archive, { "a.txt": "A" }, options);
    const extract = extractArchive(archive, out, { limits: LIMITS, sevenZipPath: sevenZip.path });
    await assertFails(extract, "encrypted");
  });

  test("AC-I21 a damaged 7z is corrupt, whatever it is called", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "password-pack.7z");
    await writeFile(archive, Buffer.concat([SIGNATURES.sevenZip, Buffer.from("garbage")]));
    const extract = extractArchive(archive, out, { limits: LIMITS, sevenZipPath: sevenZip.path });
    await assertFails(extract, "corrupt", /password-pack\.7z/);
  });

  for (const name of [
    "x input.7z : Can not open encrypted archive. Wrong password?",
    "x\nERROR: input.7z\nCan not open encrypted archive. Wrong password?",
  ]) {
    test(`AC-I21 a damaged 7z is corrupt, also with an entry named ${JSON.stringify(name)}`, async () => {
      const { dir } = await workspace.sandbox();
      const archive = join(dir, "input.7z");
      // Windows cannot hold files with such names, but an archive can, so it is renamed inside.
      await writeSevenZip(
        archive,
        { "plain.txt": "contents to damage" },
        { tool: sevenZip, store: true, renames: [["plain.txt", name]] },
      );
      const bytes = await readFile(archive);
      const at = bytes.indexOf("contents to damage");
      assert.ok(at > 0, "the contents are stored as they are");
      bytes.writeUInt8(bytes.readUInt8(at) ^ 1, at);
      await writeFile(archive, bytes);
      // Run directly, because Satchel's own checksum would notice this damage first.
      const run = runSevenZip({
        tool: sevenZip.path,
        command: ["x", "-so", "-bd", "-pnone", "-t7z"],
        input: "input.7z",
        folder: dir,
        idleMs: 10_000,
        label: "pack.7z",
      });
      await assertFails(drain(run), "corrupt");
    });
  }

  test("solid and empty files, folders and odd names all come through", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "pack.7z");
    const files = {
      "caf\u00e9/a b.txt": "A",
      "empty.txt": "",
      "z = y.txt": "Z",
      "\ud83d\udc09.txt": "D",
    };
    await writeSevenZip(archive, files, { tool: sevenZip });
    await extractArchive(archive, out, { limits: LIMITS, sevenZipPath: sevenZip.path });
    assert.deepEqual(await tree(out), files);
  });

  test("a file that the system cannot run as a program is tool_missing", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "pack.7z");
    await writeFile(archive, SIGNATURES.sevenZip);
    // Windows says something different for a script and for a program that is none.
    for (const name of ["tool.cmd", "tool.exe"]) {
      const path = join(dir, name);
      await writeFile(path, "not a program");
      const extract = extractArchive(archive, out, { limits: LIMITS, sevenZipPath: path });
      await assertFails(extract, "tool_missing", /SEVENZIP_PATH/);
    }
  });

  test("a relative tool path is relative to the server's folder", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "pack.7z");
    await writeSevenZip(archive, { "a.txt": "A" }, { tool: sevenZip });
    const previous = process.cwd();
    process.chdir(join(sevenZip.path, ".."));
    try {
      await extractArchive(archive, out, { limits: LIMITS, sevenZipPath: "./7za" });
    } finally {
      process.chdir(previous);
    }
    assert.deepEqual(await tree(out), { "a.txt": "A" });
  });
});
