import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";

import { openZip } from "../../src/archive/read-zip.ts";
import { ArchiveError } from "../../src/archive/source.ts";
import { rawZip } from "../support/archives.ts";
import { createWorkspace, type Workspace } from "../support/workspace.ts";

let workspace: Workspace;

before(async () => {
  workspace = await createWorkspace();
});

after(() => workspace.dispose());

test("AC-I3 listing stops at the entry that is refused and reads no further", async () => {
  const { archive } = await workspace.sandbox();
  const bytes = rawZip(Array.from({ length: 5 }, (_, index) => ({ name: `${index}` })));
  // Breaking the header of the last entry makes any attempt to read it fail in its own way.
  bytes.writeUInt32LE(0, bytes.lastIndexOf(Buffer.from("PK\x01\x02")));
  await writeFile(archive, bytes);
  const refusal = new ArchiveError("too_many_files", "Too many.");
  const seen: string[] = [];
  const listing = openZip(archive, "in.zip", (entry) => {
    seen.push(entry.path);
    if (seen.length === 3) throw refusal;
  });
  await assert.rejects(listing, (error) => error === refusal);
  assert.deepEqual(seen, ["0", "1", "2"]);
  await assert.rejects(
    openZip(archive, "in.zip", () => {}),
    { reason: "corrupt" },
  );
});
