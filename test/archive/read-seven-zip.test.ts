import assert from "node:assert/strict";
import { readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { Budget } from "../../src/archive/budget.ts";
import { extractArchive } from "../../src/archive/extract.ts";
import { openSevenZip } from "../../src/archive/read-seven-zip.ts";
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

async function assertGone(processId: number): Promise<void> {
  assert.ok(processId > 0);
  assert.throws(() => process.kill(processId, 0), { code: "ESRCH" });
}

describe("the output stream is cut into files by the listing", () => {
  test("files get their contents and 7-Zip is told to write to its output", async () => {
    const { tool, out, extract } = await fakeCase({ listing: LISTING, output: "hellobye" });
    await extract();
    assert.deepEqual(await tree(out), { "a.txt": "hello", "empty.txt": "", "b.txt": "bye" });
    assert.deepEqual(await tool.calls(), [
      "l -slt -ba -sccUTF-8 -bd -pnone -t7z -- input.7z",
      "x -so -bd -pnone -t7z -- input.7z",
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
      const request = { tool: tool.path, path: archive, label: "pack.7z", budget, idleMs: 300 };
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
  for (const [label, name, bytes, expected] of [
    ["a 7z", "a.7z", SIGNATURES.sevenZip, "-t7z -- input.7z"],
    ["a rar 4", "a.rar", SIGNATURES.rar4, "-trar -- input.rar"],
    ["a rar 5", "a.rar", SIGNATURES.rar5, "-trar5 -- input.rar"],
    ["a rar 5 named .7z", "a.7z", SIGNATURES.rar5, "-trar5 -- input.rar"],
  ] as const) {
    test(`${label} is forced to its type for both commands`, async () => {
      const fake = { listing: LISTING, output: "hellobye" };
      const { tool, extract } = await fakeCase(fake, name, bytes);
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

test("AC-I3 a rar with a hard link entry is refused", async () => {
  const listing = `${LISTING}Path = stolen.txt\nSize = 5\nCRC = 3610A686\nHard Link = /etc/passwd\n\n`;
  const { out, extract } = await fakeCase({ listing }, "a.rar", SIGNATURES.rar5);
  await assertFails(extract(), "link_entry");
  assert.equal(await exists(out), false);
});

describe("with the real tool", () => {
  for (const name of ["pa*k.7z", "@at.7z", "-dash.7z", "password, encrypted.7z"]) {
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
