import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  ArchiveError,
  type ArchiveErrorReason,
  copyFolderPack,
  type ExtractOptions,
  extractArchive,
  listArchive,
} from "../../src/archive/extract.ts";
import {
  clearZipUtf8Flag,
  markZipEncrypted,
  patchZip,
  prepareSevenZip,
  type SevenZipTool,
  writeSevenZip,
  writeZip,
} from "../support/archives.ts";

let root: string;
let counter = 0;
let sevenZip: SevenZipTool;

const LIMITS = { maxBytes: 1_000_000, maxFiles: 100 };
const OPTIONS: ExtractOptions = { limits: LIMITS, sevenZipPath: null };

before(async () => {
  root = await mkdtemp(join(tmpdir(), "satchel-extract-"));
  sevenZip = await prepareSevenZip();
});

after(async () => {
  await sevenZip.dispose();
  await rm(root, { recursive: true, force: true });
});

/** A fresh sandbox per test, so that "nothing written outside" can be checked on its siblings. */
async function sandbox(): Promise<{ archive: string; out: string; dir: string }> {
  counter += 1;
  const dir = join(root, `case-${counter}`);
  await mkdir(dir);
  return { archive: join(dir, "in.zip"), out: join(dir, "out", "pack"), dir };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

async function tree(folder: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    result[relative(folder, full).split("\\").join("/")] = await readFile(full, "utf8");
  }
  return result;
}

async function assertFails(
  work: Promise<unknown>,
  reason: ArchiveErrorReason,
  message?: RegExp,
): Promise<void> {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof ArchiveError, `expected ArchiveError, got ${String(error)}`);
    assert.equal(error.reason, reason);
    if (message) assert.match(error.message, message);
    return true;
  });
}

describe("AC-I3 unsafe archives fail with a reason and leave nothing behind", () => {
  async function assertNothingLeft(dir: string, out: string): Promise<void> {
    assert.equal(await exists(out), false, "destination must not exist");
    const siblings = await readdir(dir, { recursive: true });
    assert.deepEqual(
      siblings.filter((name) => name.includes("evil") || name.includes("abs")),
      [],
    );
  }

  // yazl refuses these names, so each is written as a same-length stand-in and patched in place.
  for (const [label, standIn, name] of [
    ["a parent traversal", "xx/evil.txt", "../evil.txt"],
    ["an absolute path", "xabs.txt", "/abs.txt"],
    ["a Windows drive path", "CX-evil.txt", "C:\\evil.txt"],
    ["a traversal in the middle", "ok/xx/evil.txt", "ok/../evil.txt"],
  ] as const) {
    test(`AC-I3 rejects ${label}`, async () => {
      const { archive, out, dir } = await sandbox();
      await writeZip(archive, { "good.txt": "ok", [standIn]: "bad" });
      await patchZip(archive, standIn, name);
      await assertFails(extractArchive(archive, out, OPTIONS), "unsafe_path");
      await assertNothingLeft(dir, out);
    });
  }

  test("AC-I3 rejects a symbolic link entry", async () => {
    const { archive, out, dir } = await sandbox();
    await writeZip(archive, { "a.txt": "a", link: { data: "/etc/passwd", mode: 0o120777 } });
    await assertFails(extractArchive(archive, out, OPTIONS), "link_entry");
    await assertNothingLeft(dir, out);
  });

  test("AC-I3 rejects more files than the limit", async () => {
    const { archive, out, dir } = await sandbox();
    await writeZip(archive, { "a.txt": "a", "b.txt": "b", "c.txt": "c" });
    const options = { ...OPTIONS, limits: { ...LIMITS, maxFiles: 2 } };
    await assertFails(extractArchive(archive, out, options), "too_many_files");
    await assertNothingLeft(dir, out);
  });

  test("AC-I3 rejects more bytes than the limit", async () => {
    const { archive, out, dir } = await sandbox();
    await writeZip(archive, { "a.bin": Buffer.alloc(600, 1), "b.bin": Buffer.alloc(600, 2) });
    const options = { ...OPTIONS, limits: { ...LIMITS, maxBytes: 1000 } };
    await assertFails(extractArchive(archive, out, options), "too_large");
    await assertNothingLeft(dir, out);
  });

  test("AC-I3 listing applies the same checks", async () => {
    const { archive } = await sandbox();
    await writeZip(archive, { "a.txt": "a", link: { data: "x", mode: 0o120777 } });
    await assertFails(listArchive(archive, OPTIONS), "link_entry");
  });

  test("AC-I3 counts bytes as written, not as the header claims", async () => {
    const { archive, out, dir } = await sandbox();
    await writeZip(archive, { "a.bin": Buffer.alloc(400, 1), "b.bin": Buffer.alloc(400, 2) });
    // Both entries are within the limit alone, together they are not.
    const options = { ...OPTIONS, limits: { ...LIMITS, maxBytes: 700 } };
    await assertFails(extractArchive(archive, out, options), "too_large");
    await assertNothingLeft(dir, out);
  });

  test("AC-I3 refuses a destination that already exists and leaves it alone", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "a.txt": "a" });
    await mkdir(out, { recursive: true });
    await writeFile(join(out, "keep.txt"), "mine");
    await assert.rejects(extractArchive(archive, out, OPTIONS), /already exists/);
    assert.deepEqual(await tree(out), { "keep.txt": "mine" });
  });
});

test("AC-I13 leftovers beside a wrapper folder are dropped and the wrapper still unwraps", async () => {
  const withLeftovers = await sandbox();
  await writeZip(withLeftovers.archive, {
    "Pack/a.png": "A",
    "Pack/sub/b.png": "B",
    "__MACOSX/Pack/._a.png": "junk",
    "Pack/.DS_Store": "junk",
  });
  const plain = await sandbox();
  await writeZip(plain.archive, { "Pack/a.png": "A", "Pack/sub/b.png": "B" });

  const first = await extractArchive(withLeftovers.archive, withLeftovers.out, OPTIONS);
  await extractArchive(plain.archive, plain.out, OPTIONS);

  assert.deepEqual(await tree(withLeftovers.out), { "a.png": "A", "sub/b.png": "B" });
  assert.deepEqual(await tree(withLeftovers.out), await tree(plain.out));
  assert.deepEqual(first.warnings, []);
});

test("a wrapper is kept when files sit beside it or there are several folders", async () => {
  const beside = await sandbox();
  await writeZip(beside.archive, { "Pack/a.png": "A", "readme.txt": "R" });
  await extractArchive(beside.archive, beside.out, OPTIONS);
  assert.deepEqual(Object.keys(await tree(beside.out)).sort(), ["Pack/a.png", "readme.txt"]);

  const several = await sandbox();
  await writeZip(several.archive, { "One/a.png": "A", "Two/b.png": "B" });
  await extractArchive(several.archive, several.out, OPTIONS);
  assert.deepEqual(Object.keys(await tree(several.out)).sort(), ["One/a.png", "Two/b.png"]);
});

test("listArchive reports safe paths with the wrapper and leftovers removed", async () => {
  const { archive } = await sandbox();
  await writeZip(archive, {
    "Pack/a?.png": "AA",
    "Pack/sub/b.png": "B",
    "Pack/dir/": "",
    "__MACOSX/Pack/._a.png": "junk",
  });
  const entries = await listArchive(archive, OPTIONS);
  assert.deepEqual(
    entries.map((entry) => [entry.path, entry.size]),
    [
      ["a_.png", 2],
      ["sub/b.png", 1],
    ],
  );
});

test("AC-I19 entries that differ only by case both survive", async () => {
  const { archive, out } = await sandbox();
  await writeZip(archive, { "Hero.png": "upper", "hero.png": "lower", "sub/Hero.png": "other" });
  await extractArchive(archive, out, OPTIONS);
  assert.deepEqual(await tree(out), {
    "Hero.png": "upper",
    "hero~2.png": "lower",
    "sub/Hero.png": "other",
  });
});

test("AC-I19 a third case variant gets ~3 and names stay unique when lowercased", async () => {
  const { archive, out } = await sandbox();
  await writeZip(archive, { "a.png": "1", "A.png": "2", "A.PNG": "3", "a~2.png": "4" });
  await extractArchive(archive, out, OPTIONS);
  const names = Object.keys(await tree(out));
  assert.equal(names.length, 4);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, 4);
  assert.ok(names.includes("A~3.PNG"));
});

describe("AC-I21 unreadable archives fail with their reason", () => {
  test("AC-I21 an empty zip is empty", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, {});
    await assertFails(extractArchive(archive, out, OPTIONS), "empty");
    assert.equal(await exists(out), false);
  });

  test("AC-I21 an archive with only leftovers is empty", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "__MACOSX/._a": "x", ".DS_Store": "x" });
    await assertFails(extractArchive(archive, out, OPTIONS), "empty");
  });

  test("AC-I21 a truncated zip is corrupt", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "a.bin": Buffer.alloc(5000, 7) });
    const bytes = await readFile(archive);
    await writeFile(archive, bytes.subarray(0, bytes.length - 40));
    await assertFails(extractArchive(archive, out, OPTIONS), "corrupt");
    assert.equal(await exists(out), false);
  });

  test("AC-I21 an entry with the encrypted flag is encrypted", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "a.txt": "secret" });
    await markZipEncrypted(archive);
    await assertFails(extractArchive(archive, out, OPTIONS), "encrypted");
    assert.equal(await exists(out), false);
  });

  test("AC-I21 damaged entry data is corrupt and removes what was extracted so far", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, {
      "first.txt": "fine",
      "second.txt": { data: "A".repeat(3000), store: true },
    });
    // Same-length edit of the stored bytes breaks the checksum.
    await patchZip(archive, "A".repeat(10), "B".repeat(10));
    await assertFails(extractArchive(archive, out, OPTIONS), "corrupt");
    assert.equal(await exists(out), false);
  });
});

describe("nested archives", () => {
  test("a nested zip extracts into a folder named after it and its own file is gone", async () => {
    const { archive, out, dir } = await sandbox();
    const inner = join(dir, "inner-src.zip");
    await writeZip(inner, { "Wrap/x.png": "X", "Wrap/y.png": "Y" });
    await writeZip(archive, { "top.txt": "T", "sets/inner.zip": await readFile(inner) });
    const result = await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(await tree(out), {
      "top.txt": "T",
      "sets/inner/x.png": "X",
      "sets/inner/y.png": "Y",
    });
    assert.deepEqual(result.warnings, []);
  });

  test("two levels of nesting are extracted and the third stays a file", async () => {
    const { archive, out, dir } = await sandbox();
    const level3 = join(dir, "l3.zip");
    await writeZip(level3, { "c.txt": "C" });
    const level2 = join(dir, "l2.zip");
    await writeZip(level2, { "b.txt": "B", "three.zip": await readFile(level3) });
    const level1 = join(dir, "l1.zip");
    await writeZip(level1, { "a.txt": "A", "two.zip": await readFile(level2) });
    await writeZip(archive, { "one.zip": await readFile(level1), "z.txt": "Z" });
    const result = await extractArchive(archive, out, OPTIONS);
    const files = await tree(out);
    assert.equal(files["one/a.txt"], "A");
    assert.equal(files["one/two/b.txt"], "B");
    assert.ok("one/two/three.zip" in files, "third level stays a file");
    assert.equal(files["z.txt"], "Z");
    assert.equal(Object.keys(files).length, 4);
    assert.deepEqual(result.warnings, []);
  });

  test("a corrupt nested zip stays a file with a warning", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "ok.txt": "ok", "broken.zip": Buffer.from("not a zip at all") });
    const result = await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(await tree(out), { "ok.txt": "ok", "broken.zip": "not a zip at all" });
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0] ?? "", /broken\.zip/);
  });

  test("a nested archive with an unsafe path fails the whole import", async () => {
    const { archive, out, dir } = await sandbox();
    const inner = join(dir, "inner-evil.zip");
    await writeZip(inner, { "good.txt": "ok", "xx/evil.txt": "bad" });
    await patchZip(inner, "xx/evil.txt", "../evil.txt");
    await writeZip(archive, { "x.txt": "x", "inner.zip": await readFile(inner) });
    await assertFails(extractArchive(archive, out, OPTIONS), "unsafe_path");
    assert.equal(await exists(out), false);
    assert.equal(await exists(join(dir, "out", "evil.txt")), false);
  });

  test("nested content counts toward the same limits", async () => {
    const { archive, out, dir } = await sandbox();
    const inner = join(dir, "inner-big.zip");
    await writeZip(inner, { "a.bin": Buffer.alloc(400, 1), "b.bin": Buffer.alloc(400, 2) });
    await writeZip(archive, { "c.bin": Buffer.alloc(400, 3), "inner.zip": await readFile(inner) });
    const options = { ...OPTIONS, limits: { ...LIMITS, maxBytes: 1000 } };
    await assertFails(extractArchive(archive, out, options), "too_large");
    const filesOptions = { ...OPTIONS, limits: { ...LIMITS, maxFiles: 2 } };
    await assertFails(extractArchive(archive, `${out}-2`, filesOptions), "too_many_files");
  });

  test("a nested 7z stays a file with a warning when no tool is set", async () => {
    const { archive, out, dir } = await sandbox();
    const inner = join(dir, "inner.7z");
    await writeSevenZip(inner, { "a.txt": "A" }, { tool: sevenZip });
    await writeZip(archive, { "x.txt": "x", "inner.7z": await readFile(inner) });
    const result = await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(Object.keys(await tree(out)).sort(), ["inner.7z", "x.txt"]);
    assert.match(result.warnings[0] ?? "", /SEVENZIP_PATH/);
  });

  test("a nested 7z extracts when a tool is set", async () => {
    const { archive, out, dir } = await sandbox();
    const inner = join(dir, "inner.7z");
    await writeSevenZip(inner, { "a.txt": "A", "sub/b.txt": "B" }, { tool: sevenZip });
    await writeZip(archive, { "x.txt": "x", "inner.7z": await readFile(inner) });
    await extractArchive(archive, out, { ...OPTIONS, sevenZipPath: sevenZip.path });
    assert.deepEqual(await tree(out), { "x.txt": "x", "inner/a.txt": "A", "inner/sub/b.txt": "B" });
  });
});

describe("entry names", () => {
  test("a CP437 name decodes as CP437", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "caf?.png": "x", "b.png": "y" });
    await patchZip(
      archive,
      "caf?.png",
      Buffer.from([0x63, 0x61, 0x66, 0x82, 0x2e, 0x70, 0x6e, 0x67]),
    );
    await clearZipUtf8Flag(archive);
    await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(Object.keys(await tree(out)).sort(), ["b.png", "caf\u00e9.png"]);
  });

  test("a UTF-8 name without the flag decodes as UTF-8", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "caf\u00e9.png": "x", "b.png": "y" });
    await clearZipUtf8Flag(archive);
    await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(Object.keys(await tree(out)).sort(), ["b.png", "caf\u00e9.png"]);
  });

  test("a flagged UTF-8 name decodes as UTF-8", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "caf\u00e9.png": "x" });
    await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(Object.keys(await tree(out)), ["caf\u00e9.png"]);
  });

  test("characters Windows forbids and device names are made safe on disk", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "x/a:b.png": "1", "dir/CON.txt": "2", "file. ": "3" });
    await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(Object.keys(await tree(out)).sort(), ["dir/CON_.txt", "file", "x/a_b.png"]);
  });

  test("names that become identical once made safe both survive", async () => {
    const { archive, out } = await sandbox();
    await writeZip(archive, { "a?.png": "1", "a_.png": "2" });
    await extractArchive(archive, out, OPTIONS);
    assert.deepEqual(await tree(out), { "a_.png": "1", "a_~2.png": "2" });
  });
});

describe("7-Zip archives", () => {
  const options = (): ExtractOptions => ({ ...OPTIONS, sevenZipPath: sevenZip.path });

  test("a 7z archive lists and extracts", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "pack.7z");
    await writeSevenZip(archive, { "Wrap/a.txt": "A", "Wrap/sub/b.txt": "B" }, { tool: sevenZip });
    const entries = await listArchive(archive, options());
    assert.deepEqual(entries.map((entry) => entry.path).sort(), ["a.txt", "sub/b.txt"]);
    await extractArchive(archive, out, options());
    assert.deepEqual(await tree(out), { "a.txt": "A", "sub/b.txt": "B" });
  });

  test("a top-level 7z without a tool names SEVENZIP_PATH", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "pack.7z");
    await writeSevenZip(archive, { "a.txt": "A" }, { tool: sevenZip });
    await assertFails(extractArchive(archive, out, OPTIONS), "tool_missing", /SEVENZIP_PATH/);
    await assertFails(listArchive(archive, OPTIONS), "tool_missing", /SEVENZIP_PATH/);
    assert.equal(await exists(out), false);
  });

  test("a tool path that cannot run is tool_missing", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "pack.7z");
    await writeSevenZip(archive, { "a.txt": "A" }, { tool: sevenZip });
    const broken = { ...OPTIONS, sevenZipPath: join(dir, "no-such-7za") };
    await assertFails(extractArchive(archive, out, broken), "tool_missing", /SEVENZIP_PATH/);
  });

  test("a password-protected 7z is encrypted and does not wait for input", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "locked.7z");
    await writeSevenZip(archive, { "a.txt": "A" }, { tool: sevenZip, password: "secret" });
    await assertFails(extractArchive(archive, out, options()), "encrypted");
    assert.equal(await exists(out), false);
  });

  test("a garbage 7z is corrupt", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "bad.7z");
    await writeFile(archive, "this is not a 7z archive");
    await assertFails(extractArchive(archive, out, options()), "corrupt");
  });

  test("AC-I3 a 7z with a link entry is rejected", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "links.7z");
    await writeSevenZip(
      archive,
      { "a.txt": "A" },
      { tool: sevenZip, links: [["l", "/etc/passwd"]] },
    );
    await assertFails(extractArchive(archive, out, options()), "link_entry");
    assert.equal(await exists(out), false);
  });

  test("AC-I3 a 7z over the file limit is rejected", async () => {
    const { dir, out } = await sandbox();
    const archive = join(dir, "many.7z");
    await writeSevenZip(archive, { "a.txt": "A", "b.txt": "B", "c.txt": "C" }, { tool: sevenZip });
    const limited = { ...options(), limits: { ...LIMITS, maxFiles: 2 } };
    await assertFails(extractArchive(archive, out, limited), "too_many_files");
  });
});

describe("copyFolderPack", () => {
  async function makeSource(files: Record<string, string>): Promise<string> {
    const { dir } = await sandbox();
    const source = join(dir, "source");
    for (const [name, data] of Object.entries(files)) {
      await mkdir(join(source, name, ".."), { recursive: true });
      await writeFile(join(source, name), data);
    }
    return source;
  }

  test("copies a folder with the same wrapper, leftover and name rules", async () => {
    const source = await makeSource({
      "Pack/a?.png": "A",
      "Pack/a_.png": "B",
      "Pack/._a.png": "junk",
    });
    const out = `${source}-out`;
    await copyFolderPack(source, out, OPTIONS);
    assert.deepEqual(await tree(out), { "a_.png": "A", "a_~2.png": "B" });
  });

  test("refuses a symbolic link with link_entry and removes the destination", async () => {
    const source = await makeSource({ "a.txt": "A" });
    await symlink("/etc/passwd", join(source, "link"));
    const out = `${source}-out`;
    await assertFails(copyFolderPack(source, out, OPTIONS), "link_entry");
    assert.equal(await exists(out), false);
  });

  test("applies the limits", async () => {
    const source = await makeSource({ "a.txt": "A", "b.txt": "B", "c.txt": "C" });
    const out = `${source}-out`;
    const options = { ...OPTIONS, limits: { ...LIMITS, maxFiles: 2 } };
    await assertFails(copyFolderPack(source, out, options), "too_many_files");
    assert.equal(await exists(out), false);
  });

  test("extracts nested archives inside the folder", async () => {
    const source = await makeSource({ "x.txt": "x" });
    await writeZip(join(source, "inner.zip"), { "n.txt": "N" });
    const out = `${source}-out`;
    await copyFolderPack(source, out, OPTIONS);
    assert.deepEqual(await tree(out), { "x.txt": "x", "inner/n.txt": "N" });
  });

  test("an empty folder is empty", async () => {
    const { dir } = await sandbox();
    const source = join(dir, "empty-source");
    await mkdir(source);
    await assertFails(copyFolderPack(source, `${source}-out`, OPTIONS), "empty");
  });
});
