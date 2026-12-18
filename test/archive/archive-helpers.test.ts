import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { writeZip } from "../support/archives.ts";

/** The bytes that `write` gives at two times, in two time zones. */
async function writeTwice(
  t: TestContext,
  write: (path: string) => Promise<void>,
): Promise<readonly [Buffer, Buffer]> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-helpers-"));
  const zone = process.env.TZ;
  t.after(async () => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    await rm(folder, { recursive: true, force: true });
  });
  // Only `Date` is mocked, so nothing here waits.
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  process.env.TZ = "UTC";
  await write(join(folder, "first"));
  t.mock.timers.setTime(Date.UTC(2026, 5, 1));
  process.env.TZ = "Asia/Tokyo";
  await write(join(folder, "second"));
  return [await readFile(join(folder, "first")), await readFile(join(folder, "second"))];
}

// Satchel knows an archive by its checksum, so tests need the same one for the same content.
test("writeZip gives the same file for the same entries, whenever it is called", async (t) => {
  const entries = { "a.dat": "a", "folder/": "" };
  const [first, second] = await writeTwice(t, (path) => writeZip(path, entries));
  assert.ok(first.equals(second));
});
