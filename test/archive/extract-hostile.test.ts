import assert from "node:assert/strict";
import { fstatSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";

import {
  copyFolderPack,
  type ExtractOptions,
  extractArchive,
  listArchive,
} from "../../src/archive/extract.ts";
import { mapConcurrent } from "../../src/import/map-concurrent.ts";
import {
  prepareSevenZip,
  type RawZipEntry,
  rawZip,
  type SevenZipOptions,
  type SevenZipTool,
  writeSevenZip,
} from "../support/archives.ts";
import { type FsCall, withFsHook } from "../support/fs-hook.ts";
import {
  assertFails,
  createWorkspace,
  exists,
  tempEnvironment,
  tree,
  type Workspace,
} from "../support/workspace.ts";

const MEGABYTE = 1_000_000;
const BROKEN = "not a zip at all";
/** Three million zero bytes as bzip2. */
const BZIP2_BOMB = Buffer.from(
  "QlpoOTFBWSZTWaZFgLIAFvpACMAAQAAACCAAMMwJqmmpAi2pIEXi7kinChIUyLAWQA==",
  "base64",
);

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

function limits(maxBytes: number, maxFiles: number): ExtractOptions {
  return { limits: { maxBytes, maxFiles }, sevenZipPath: sevenZip.path };
}

/** Extracts a hand-built zip with room to spare unless the test gives its own limits. */
async function extractRaw(
  entries: readonly RawZipEntry[],
  options: ExtractOptions = limits(MEGABYTE, 1000),
): Promise<{ files: Record<string, string>; warnings: readonly string[] }> {
  const { archive, out } = await workspace.sandbox();
  await writeFile(archive, rawZip(entries));
  try {
    const { warnings } = await extractArchive(archive, out, options);
    return { files: await tree(out), warnings };
  } catch (error) {
    assert.equal(await exists(out), false, "a failed extraction must leave no destination");
    throw error;
  } finally {
    const beside = await readdir(dirname(out));
    assert.deepEqual(
      beside.filter((name) => name !== basename(out)),
      [],
      "the staging folder must be removed",
    );
  }
}

describe("a nested archive owns its folder", () => {
  for (const name of ["a/..zip", "a/b/...zip", "a/sub.zip"]) {
    test(`AC-I3 rolling back a corrupt ${name} deletes nothing else`, async () => {
      const { files, warnings } = await extractRaw([
        { name: "a/keep.txt", data: "KEEP" },
        { name: "a/sub/k2.txt", data: "K2" },
        { name, data: BROKEN },
        { name: "z.txt", data: "z" },
      ]);
      assert.deepEqual(files, {
        "a/keep.txt": "KEEP",
        "a/sub/k2.txt": "K2",
        [name]: BROKEN,
        "z.txt": "z",
      });
      assert.equal(warnings.length, 1);
    });
  }

  test("AC-I3 rolling back keeps a folder that only the disk sees as the same", async () => {
    const { files } = await extractRaw([
      { name: "\u03c2/keep.txt", data: "KEEP" },
      { name: "\u03c3.zip", data: BROKEN },
    ]);
    assert.deepEqual(files, { "\u03c2/keep.txt": "KEEP", "\u03c3.zip": BROKEN });
  });

  test("a partly written nested archive is removed and kept as a file", async () => {
    const inner = rawZip([
      { name: "good.txt", data: "good" },
      { name: "bad.txt", data: "bad", badCrc: true },
    ]);
    const { files, warnings } = await extractRaw([
      { name: "x.txt", data: "x" },
      { name: "sets/inner.zip", data: inner },
    ]);
    assert.deepEqual(Object.keys(files).sort(), ["sets/inner.zip", "x.txt"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /"sets\/inner\.zip"/);
    assert.doesNotMatch(warnings[0] ?? "", /nested-|satchel-/);
  });

  test("a folder name freed by a rollback can be used by later files", async () => {
    const { files } = await extractRaw([
      { name: "inner.zip", data: BROKEN },
      { name: "inner/a.txt", data: "A" },
    ]);
    assert.deepEqual(files, { "inner.zip": BROKEN, "inner/a.txt": "A" });
  });

  test("folder names made of dots or ending in spaces are made safe", async () => {
    const inner = rawZip([
      { name: "n1.txt", data: "N1" },
      { name: "n2.txt", data: "N2" },
    ]);
    const { files, warnings } = await extractRaw([
      { name: "a/n1.txt", data: "KEEP" },
      { name: "a/b/...zip", data: inner },
      { name: "...zip", data: inner },
      { name: "foo .zip", data: inner },
    ]);
    assert.deepEqual(warnings, []);
    assert.deepEqual(files, {
      "a/n1.txt": "KEEP",
      "a/b/_/n1.txt": "N1",
      "a/b/_/n2.txt": "N2",
      "_/n1.txt": "N1",
      "_/n2.txt": "N2",
      "foo/n1.txt": "N1",
      "foo/n2.txt": "N2",
    });
  });

  test("a nested archive beside a folder of the same name gets its own folder", async () => {
    const { files } = await extractRaw([
      { name: "Art/a.txt", data: "outer" },
      { name: "art.zip", data: rawZip([{ name: "a.txt", data: "inner" }]) },
    ]);
    assert.deepEqual(files, { "Art/a.txt": "outer", "art~2/a.txt": "inner" });
  });
});

/** Asks for every number that an open file can have here, as only some systems can list them. */
function countOpenFiles(): number {
  let count = 0;
  for (let number = 0; number < 1024; number += 1) {
    try {
      fstatSync(number);
      count += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
    }
  }
  return count;
}

describe("entries that cannot be opened", () => {
  test("many nested zips with an unsupported method are kept without crashing", async () => {
    const inner = rawZip([{ name: "q.bin", data: "2", method: 99 }]);
    const entries = [
      { name: "ok.txt", data: "ok" },
      ...Array.from({ length: 60 }, (_, index) => ({ name: `n${index}.zip`, data: inner })),
    ];
    // Whether the process crashed depended on timing, so one round would often miss it.
    for (let round = 0; round < 10; round += 1) {
      const { files, warnings } = await extractRaw(entries);
      assert.equal(Object.keys(files).length, 61);
      assert.equal(warnings.length, 60);
    }
    // A write stream that was left behind would report its error after the extraction returned.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  test("failed extractions leave no file open", async () => {
    const failing = [
      [{ name: "q.bin", data: "2", method: 99 }],
      [{ name: "q.bin", data: "2".repeat(5000), badCrc: true }],
      [{ name: "q.bin", data: Buffer.alloc(400_000), deflate: true }],
    ];
    const before = countOpenFiles();
    for (let round = 0; round < 10; round += 1) {
      for (const entries of failing) {
        await assert.rejects(extractRaw(entries, limits(300_000, 10)));
      }
    }
    // The zip reader closes its file just after the extraction settles.
    for (let wait = 0; wait < 40 && countOpenFiles() > before; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(countOpenFiles() <= before, "file descriptors leaked");
  });

  test("AC-I27 nested archives do not need the system's temp folder", async () => {
    const nested = [{ name: "in.zip", data: rawZip([{ name: "a.txt", data: "a" }]) }];
    Object.assign(process.env, tempEnvironment(join(workspace.temp, "missing")));
    try {
      const { files } = await extractRaw([{ name: "out.zip", data: rawZip(nested) }]);
      assert.deepEqual(files, { "out/in/a.txt": "a" });
    } finally {
      Object.assign(process.env, tempEnvironment(workspace.temp));
    }
  });

  test("a destination is not left behind when the staging folder cannot be created", async () => {
    const before = async (call: FsCall): Promise<void> => {
      if (call === "mkdtemp") throw new Error("Injected failure.");
    };
    await withFsHook({ before }, () =>
      assert.rejects(extractRaw([{ name: "a.txt", data: "a" }]), /Injected/),
    );
  });
});

describe("AC-I3 limits hold while work is done, not only in the listing", () => {
  const zeros = (size: number) => Buffer.alloc(size);

  test("AC-I3 listing refuses a header over each limit", async () => {
    const { archive } = await workspace.sandbox();
    await writeFile(archive, rawZip(["a", "b", "c"].map((name) => ({ name, data: "12345" }))));
    await assertFails(listArchive(archive, limits(14, 10)), "too_large", /14 .*EXTRACT_MAX_BYTES/);
    await assertFails(
      listArchive(archive, limits(100, 2)),
      "too_many_files",
      /2\b.*EXTRACT_MAX_FILES/,
    );
    assert.equal((await listArchive(archive, limits(15, 3))).length, 3);
  });

  test("AC-I3 files written after a nested archive count its bytes", async () => {
    const entries = [
      { name: "inner.zip", data: rawZip([{ name: "i", data: zeros(600), deflate: true }]) },
      { name: "outer.bin", data: zeros(600) },
    ];
    await assertFails(extractRaw(entries, limits(1100, 10)), "too_large");
    assert.equal(Object.keys((await extractRaw(entries, limits(1200, 10))).files).length, 2);
  });

  test("AC-I3 files written after a nested archive count its files", async () => {
    const entries = [
      { name: "inner.zip", data: rawZip([{ name: "a" }, { name: "b" }]) },
      { name: "c.txt" },
      { name: "d.txt" },
    ];
    await assertFails(extractRaw(entries, limits(MEGABYTE, 3)), "too_many_files");
    assert.equal(Object.keys((await extractRaw(entries, limits(MEGABYTE, 4))).files).length, 4);
  });

  test("AC-I3 nested archives that fail do not give their bytes back", async () => {
    const inner = rawZip([{ name: "big", data: zeros(900_000), deflate: true, badCrc: true }]);
    const nested = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `n${index}.zip`, data: inner }));
    await assertFails(
      extractRaw(nested(80), limits(MEGABYTE, 1000)),
      "too_large",
      /EXTRACT_MAX_BYTES/,
    );
    assert.equal((await extractRaw(nested(2), limits(MEGABYTE, 1000))).warnings.length, 2);
  });

  test("AC-I3 nested archives that fail do not give their files back", async () => {
    const inner = rawZip([
      { name: "a" },
      { name: "b" },
      { name: "c" },
      { name: "d", badCrc: true },
    ]);
    const nested = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `n${index}.zip`, data: inner }));
    await assertFails(
      extractRaw(nested(5), limits(MEGABYTE, 10)),
      "too_many_files",
      /EXTRACT_MAX_FILES/,
    );
    assert.equal((await extractRaw(nested(2), limits(MEGABYTE, 10))).warnings.length, 2);
  });

  test("AC-I3 an archive that lists far more folders than files is refused", async () => {
    const entries = [
      { name: "a.txt" },
      ...Array.from({ length: 50 }, (_, index) => ({ name: `d${index}/` })),
    ];
    const work = extractRaw(entries, limits(MEGABYTE, 10));
    await assertFails(work, "too_many_files", /EXTRACT_MAX_FILES/);
  });
});

describe("AC-I3 created folders count as work", () => {
  /** Empty files that each need folders of their own. */
  const deepFiles = (count: number, depth: number) =>
    Array.from({ length: count }, (_, index) => `${`d${index}/`.repeat(depth)}f`);
  const deep = deepFiles(10, 5);

  test("AC-I3 already when an archive is only listed, as their names take memory", async () => {
    const { archive } = await workspace.sandbox();
    const list = async (count: number) => {
      await writeFile(archive, rawZip(deepFiles(count, 5).map((name) => ({ name }))));
      return listArchive(archive, limits(MEGABYTE, 10));
    };
    assert.equal((await list(3)).length, 3);
    await assertFails(list(4), "too_many_files", /EXTRACT_MAX_FILES/);
  });

  test("AC-I3 in a zip", async () => {
    const work = extractRaw(
      deep.map((name) => ({ name })),
      limits(MEGABYTE, 10),
    );
    await assertFails(work, "too_many_files", /EXTRACT_MAX_FILES/);
  });

  test("AC-I3 in a 7z", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "deep.7z");
    const entries = Object.fromEntries(deep.map((name) => [name, ""]));
    await writeSevenZip(archive, entries, { tool: sevenZip });
    // All 60 listed folders and files pass the listing, which allows 4 times the limit.
    await assertFails(extractArchive(archive, out, limits(MEGABYTE, 16)), "too_many_files");
    assert.equal(await exists(out), false);
  });

  test("AC-I3 in a folder pack", async () => {
    const { dir, out } = await workspace.sandbox();
    const source = join(dir, "source");
    for (const name of deep) {
      await mkdir(join(source, name, ".."), { recursive: true });
      await writeFile(join(source, name), "");
    }
    await assertFails(copyFolderPack(source, out, limits(MEGABYTE, 16)), "too_many_files");
    assert.equal(await exists(out), false);
  });

  test("AC-I3 also when they belong to nested archives that fail", async () => {
    const inner = rawZip([{ name: "a/b/c/d/e/f" }, { name: "bad", badCrc: true }]);
    const nested = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `n${index}.zip`, data: inner }));
    // Each takes 4 files and 6 folders.
    await assertFails(extractRaw(nested(3), limits(MEGABYTE, 10)), "too_many_files");
    assert.equal((await extractRaw(nested(2), limits(MEGABYTE, 10))).warnings.length, 2);
  });

  test("a normal pack at the file limit is unaffected", async () => {
    const names = Array.from({ length: 30 }, (_, index) => `set${index % 10}/${index}.png`);
    const { files } = await extractRaw(
      names.map((name) => ({ name })),
      limits(MEGABYTE, 30),
    );
    assert.equal(Object.keys(files).length, 30);
  });
});

describe("AC-I19 names that clash are renamed and every file survives", () => {
  for (const [label, names] of [
    ["both forms of sigma", ["\u03c2.png", "\u03c3.png"]],
    ["sharp s and ss", ["stra\u00dfe.png", "strasse.png"]],
    ["a file, then a folder", ["Readme", "readme/a.txt", "readme/b.txt"]],
    ["a folder, then a file", ["readme/a.txt", "Readme"]],
    ["a nested file name under a file", ["x/Readme", "X/README/a.txt"]],
  ] as const) {
    test(`AC-I19 ${label}`, async () => {
      const { files } = await extractRaw(names.map((name) => ({ name, data: name })));
      assert.deepEqual(Object.values(files).sort(), [...names].sort());
    });
  }

  test("AC-I19 files keep sharing a folder that had to be renamed", async () => {
    const { files } = await extractRaw([
      { name: "Readme", data: "1" },
      { name: "readme/a.txt", data: "2" },
      { name: "readme/b.txt", data: "3" },
    ]);
    assert.deepEqual(files, { Readme: "1", "readme~2/a.txt": "2", "readme~2/b.txt": "3" });
  });

  test("AC-I19 a 7z with names that differ only by case keeps both files", async () => {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "twins.7z");
    await writeSevenZip(
      archive,
      { "Hero.png": "upper", "other.png": "lower", "z.txt": "z" },
      { tool: sevenZip, renames: [["other.png", "hero.png"]] },
    );
    await extractArchive(archive, out, limits(MEGABYTE, 10));
    assert.deepEqual(await tree(out), { "Hero.png": "upper", "hero~2.png": "lower", "z.txt": "z" });
  });
});

describe("AC-I3 names that would exhaust the disk or memory are refused", () => {
  for (const [label, name, limit] of [
    ["a path that is too long", "abc/".repeat(260), /1,024 characters/],
    ["a segment that is too long", `${"x".repeat(251)}`, /250 bytes/],
    ["a segment that is too long as UTF-8", "\u00e9".repeat(126), /250 bytes/],
    ["too many folders", `${"a/".repeat(33)}b`, /32 folders/],
    ["a very long name of short folders", `${"a/".repeat(32_000)}b`, /1,024 characters/],
  ] as const) {
    test(`AC-I3 refuses ${label}`, async () => {
      const entries = [{ name: "ok.txt" }, { name, data: "2" }];
      await assertFails(extractRaw(entries), "unsafe_path", limit);
    });
  }

  test("names at the limits still extract", async () => {
    const names = ["x".repeat(250), `${"a/".repeat(32)}b`];
    const { files } = await extractRaw(names.map((name) => ({ name })));
    assert.deepEqual(Object.keys(files).sort(), names.sort());
  });

  test("AC-I3 nesting cannot build a path over the limits", async () => {
    const deep = `${"a/".repeat(20)}b`;
    const inner = rawZip([{ name: deep }, { name: "c" }]);
    const entries = [{ name: "c" }, { name: `${"d/".repeat(20)}in.zip`, data: inner }];
    await assertFails(extractRaw(entries), "unsafe_path", /32 folders/);
  });
});

test("AC-I3 a folder with very many files is walked without overflowing the stack", async () => {
  const { dir, out } = await workspace.sandbox();
  const source = join(dir, "source");
  await mkdir(join(source, "sub"), { recursive: true });
  const names = Array.from({ length: 20_000 }, (_, index) => join(source, "sub", `${index}.t`));
  // One process may only have so many files open, and some systems allow very few.
  await mapConcurrent(names, 64, (name) => writeFile(name, ""));
  // A small stack stands in for the 130,000 files that overflow a normal one.
  const script = `
    const { workerData, parentPort } = require("node:worker_threads");
    import(workerData.module).then(async ({ copyFolderPack }) => {
      const options = { limits: { maxBytes: 1, maxFiles: 19999 }, sevenZipPath: null };
      const error = await copyFolderPack(workerData.source, workerData.out, options).catch((e) => e);
      parentPort.postMessage(error.reason ?? String(error));
    });`;
  const module = new URL("../../src/archive/extract.ts", import.meta.url).href;
  const worker = new Worker(script, {
    eval: true,
    workerData: { module, source, out },
    resourceLimits: { stackSizeMb: 0.35 },
  });
  const outcome = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  await worker.terminate();
  assert.equal(outcome, "too_many_files");
});

describe("AC-I3 a hostile 7z is refused or bounded", () => {
  async function sevenZipBytes(
    entries: Record<string, string | Buffer>,
    renames: SevenZipOptions["renames"] = [],
  ): Promise<Buffer> {
    const { dir } = await workspace.sandbox();
    const archive = join(dir, "made.7z");
    await writeSevenZip(archive, entries, { tool: sevenZip, renames });
    return readFile(archive);
  }

  /** The same archive as the upload itself, and inside a zip. */
  async function extractBoth(bytes: Buffer, options: ExtractOptions) {
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "bomb.7z");
    await writeFile(archive, bytes);
    return {
      direct: extractArchive(archive, out, options),
      nested: () => extractRaw([{ name: "ok.txt" }, { name: "bomb.7z", data: bytes }], options),
    };
  }

  const lyingGzip = gzipSync(Buffer.alloc(3 * MEGABYTE));
  lyingGzip.writeUInt32LE(5, lyingGzip.length - 4);

  for (const [label, bytes] of [
    ["a bzip2 file", BZIP2_BOMB],
    ["a gzip with a false size", lyingGzip],
    ["a garbage file", Buffer.from("password, encrypted, wrong password")],
    ["an empty file", Buffer.alloc(0)],
  ] as const) {
    test(`AC-I3 ${label} named .7z is corrupt`, async () => {
      const { direct, nested } = await extractBoth(bytes, limits(MEGABYTE, 10));
      await assertFails(direct, "corrupt");
      const { files, warnings } = await nested();
      assert.deepEqual(Object.keys(files).sort(), ["bomb.7z", "ok.txt"]);
      assert.equal(warnings.length, 1);
    });
  }

  test("AC-I3 leftovers count as work even though they are not kept", async () => {
    const bytes = await sevenZipBytes({
      "__MACOSX/bomb": Buffer.alloc(3 * MEGABYTE),
      "a.txt": "a",
    });
    const { direct, nested } = await extractBoth(bytes, limits(MEGABYTE, 10));
    await assertFails(direct, "too_large");
    await assertFails(nested(), "too_large");
  });

  test("AC-I3 leftover files count as work even though they are not kept", async () => {
    const leftovers = Array.from({ length: 20 }, (_, index) => [`__MACOSX/${index}`, "x"]);
    const bytes = await sevenZipBytes({ ...Object.fromEntries(leftovers), "a.txt": "a" });
    const { direct } = await extractBoth(bytes, limits(MEGABYTE, 10));
    await assertFails(direct, "too_many_files");
  });

  test("AC-I3 leftovers of several nested archives add up", async () => {
    const leftovers = Array.from({ length: 6 }, (_, index) => [`__MACOSX/${index}`, "x"]);
    const bytes = await sevenZipBytes({ ...Object.fromEntries(leftovers), "a.txt": "a" });
    const nested = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ name: `n${index}.7z`, data: bytes }));
    // Each takes a staged file, a folder, 6 leftovers and 1 kept file.
    await assertFails(extractRaw(nested(3), limits(MEGABYTE, 10)), "too_many_files");
    assert.deepEqual((await extractRaw(nested(2), limits(MEGABYTE, 10))).warnings, []);
  });

  test("leftovers within the limits are left out", async () => {
    const bytes = await sevenZipBytes({ "__MACOSX/a": "junk", "a.txt": "A", "b/._c": "junk" });
    const { dir, out } = await workspace.sandbox();
    const archive = join(dir, "pack.7z");
    await writeFile(archive, bytes);
    await extractArchive(archive, out, limits(MEGABYTE, 10));
    assert.deepEqual(await tree(out), { "a.txt": "A" });
  });

  test("AC-I3 a name with newlines cannot hide the size of an entry", async () => {
    // Windows cannot hold a file with such a name, but an archive can, so it is renamed inside.
    const bytes = await sevenZipBytes({ "a.txt": "a", "x--y": Buffer.alloc(3 * MEGABYTE) }, [
      ["x--y", "x\n\ny"],
    ]);
    const { direct, nested } = await extractBoth(bytes, limits(MEGABYTE, 10));
    if (process.platform === "win32") {
      // The newer 7-Zip of the Windows tests prints the name without its line breaks, so the size
      // is read, and counts like any other.
      await assertFails(direct, "too_large");
      await assertFails(nested(), "too_large");
    } else {
      await assertFails(direct, "corrupt");
      assert.equal((await nested()).warnings.length, 1);
    }
  });
});

test("copyFolderPack gives every file in deep and shallow folders", async () => {
  const { dir, out } = await workspace.sandbox();
  const source = join(dir, "source");
  await mkdir(join(source, "b", "c"), { recursive: true });
  await writeFile(join(source, "a.txt"), "A");
  await writeFile(join(source, "b", "c", "d.txt"), "D");
  await copyFolderPack(source, out, limits(MEGABYTE, 10));
  assert.deepEqual(await tree(out), { "a.txt": "A", "b/c/d.txt": "D" });
});
