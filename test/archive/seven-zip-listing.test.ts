import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { type ListedEntry, parseListing } from "../../src/archive/seven-zip-listing.ts";
import { ArchiveError, type ArchiveErrorReason } from "../../src/archive/source.ts";

function block(fields: Record<string, string>): string {
  const all = { Path: "a.txt", Size: "2", Attributes: "A_ -rw-r--r--", CRC: "DDEAA107", ...fields };
  return `${Object.entries(all)
    .map(([key, value]) => `${key} = ${value}`)
    .join("\n")}\n\n`;
}

async function parse(...parts: string[]): Promise<ListedEntry[]> {
  const entries: ListedEntry[] = [];
  for await (const entry of parseListing(parts)) entries.push(entry);
  return entries;
}

async function assertRefused(text: string, reason: ArchiveErrorReason): Promise<void> {
  await assert.rejects(parse(text), (error: unknown) => {
    assert.ok(error instanceof ArchiveError);
    assert.equal(error.reason, reason);
    assert.doesNotMatch(error.message, /\n/);
    return true;
  });
}

test("reads files, folders, empty files and encrypted files", async () => {
  const entries = await parse(
    block({ Path: "dir", Size: "0", Attributes: "D_ drwxr-xr-x", CRC: "" }),
    block({ Path: "dir/a = b.txt" }),
    block({ Path: "empty", Size: "0", CRC: "" }),
    block({ Path: "locked", Encrypted: "+" }),
  );
  const file = { kind: "file", encrypted: false, size: 2, crc32: 0xddeaa107 };
  assert.deepEqual(entries, [
    { path: "dir", size: 0, kind: "directory", encrypted: false, crc32: null },
    { ...file, path: "dir/a = b.txt" },
    { ...file, path: "empty", size: 0, crc32: 0 },
    { ...file, path: "locked", encrypted: true },
  ]);
});

test("gives the same result however the text is split", async () => {
  const text = `\n${block({ Path: "one" })}${block({ Path: "two" })}`;
  const whole = await parse(text);
  assert.equal(whole.length, 2);
  assert.deepEqual(await parse(...text), whole);
  assert.deepEqual(await parse(text.trimEnd()), whole);
});

test("reads a listing with Windows line ends, however the text is split", async () => {
  const text = `\n${block({ Path: "one" })}${block({ Path: "two" })}`;
  const windows = text.replaceAll("\n", "\r\n");
  const expected = await parse(text);
  assert.deepEqual(await parse(windows), expected);
  assert.deepEqual(await parse(...windows), expected);
  assert.deepEqual(await parse(windows.trimEnd()), expected);
});

describe("folders are recognized in every way they are written", () => {
  for (const fields of [
    { Attributes: "D" },
    { Attributes: "RD_ dr-xr-xr-x" },
    { Attributes: "drwxr-xr-x" },
    { Attributes: "", Folder: "+" },
  ]) {
    test(JSON.stringify(fields), async () => {
      const [entry] = await parse(block({ Size: "0", CRC: "", ...fields }));
      assert.equal(entry?.kind, "directory");
    });
  }
});

describe("AC-I3 links are reported as links", () => {
  const links: Record<string, string>[] = [
    { "Symbolic Link": "/etc/passwd" },
    { "Hard Link": "ok.txt" },
    { "Copy Link": "ok.txt" },
    { "Hard Link": "-" },
    { Attributes: "A_ lrwxr-xr-x" },
    { Attributes: "lrwxrwxrwx" },
    { Attributes: "AL" },
  ];
  for (const fields of links) {
    test(JSON.stringify(fields), async () => {
      const [entry] = await parse(block(fields));
      assert.equal(entry?.kind, "link");
    });
  }

  test("empty link fields, as rar listings have them, are not links", async () => {
    const [entry] = await parse(
      block({ Folder: "-", "Alternate Stream": "-", "Symbolic Link": "", "Hard Link": "" }),
    );
    assert.equal(entry?.kind, "file");
  });
});

describe("AC-I3 a listing that does not fit the format is corrupt", () => {
  for (const [label, text] of [
    ["a name with a line break", block({ Path: "x\ny" })],
    ["a name with a blank line", block({ Path: "x\n\ny" })],
    ["a name that adds a field", block({ Path: "x\nSize = 0" })],
    ["a name that hides a link", block({ Path: "x\nHard Link = ", "Hard Link": "secret" })],
    ["a name with a carriage return", block({ Path: "x\ry" })],
    [
      "a carriage return before a Windows line end",
      block({ Path: "x\r" }).replaceAll("\n", "\r\n"),
    ],
    ["a carriage return at the very end", `${block({}).trimEnd()}\r`],
    ["a missing path", block({}).replace("Path = a.txt\n", "")],
    ["a second path", block({}).replace("Size", "Path = b.txt\nSize")],
    ["a missing size", block({}).replace("Size = 2\n", "")],
    ["an empty size", block({ Size: "" })],
    ["a negative size", block({ Size: "-1" })],
    ["a size that is not a number", block({ Size: "2x" })],
    ["a size beyond what can be counted", block({ Size: "18446744073709551615" })],
    ["a file without a checksum", block({ CRC: "" })],
    ["a malformed checksum", block({ CRC: "DDEA" })],
    ["a folder with a size", block({ Attributes: "D" })],
    ["an alternate stream", block({ "Alternate Stream": "+" })],
    ["an entry that deletes a file", block({ Anti: "+" })],
    ["a line that is not a field", "Enter password:\n"],
  ] as const) {
    test(label, () => assertRefused(text, "corrupt"));
  }

  test("a name that poses as another entry cannot hide the real size or a link", async () => {
    const name = "x\nSize = 0\n\nPath = y";
    const [forged, real] = await parse(block({ Path: name }));
    assert.deepEqual([forged?.path, forged?.size], ["x", 0]);
    assert.deepEqual([real?.path, real?.size, real?.crc32], ["y", 2, 0xddeaa107]);
    const entries = await parse(block({ Path: name, "Hard Link": "secret" }));
    assert.equal(entries.at(-1)?.kind, "link");
  });

  test("an endless entry is refused while it is read", async () => {
    let parts = 0;
    function* endless(): Generator<string> {
      yield "Path = ";
      for (; parts < 1000; parts += 1) yield "x".repeat(10_000);
    }
    await assert.rejects(
      async () => {
        for await (const _ of parseListing(endless()));
      },
      { reason: "unsafe_path" },
    );
    assert.ok(parts < 10);
  });
});
