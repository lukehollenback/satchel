import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { openedUploadSchema } from "../../src/api/contract.ts";
import { openTestApi } from "../support/api.ts";
import { writeZip } from "../support/archives.ts";
import { dumpLibrary } from "../support/dump.ts";
import { openImportLibrary, scanAndImport, writeTree } from "../support/importing.ts";
import { sidecarJson } from "../support/sidecars.ts";

test("AC-I8 uploading packs and copying them in give identical libraries", async (t) => {
  const uploaded = await openTestApi(t, { env: { LICENSE_FETCH: "false" } });
  const copied = await openImportLibrary();
  t.after(() => copied.close());

  const zip = async (name: string, entries: Record<string, string>): Promise<Buffer> => {
    const path = join(copied.config.dataDir, "..", name);
    await writeZip(path, entries);
    return readFile(path);
  };
  const frames = Object.fromEntries(
    Array.from({ length: 4 }, (_, n) => [`Walk/Walk_0${n}.png`, `frame ${n}`]),
  );
  const forest = await zip("forest.zip", { ...frames, "PNG/oak.png": "oak", "license.txt": "MIT" });
  const files: Record<string, Buffer> = {
    "forest.zip": forest,
    "forest.zip.satchel.json": Buffer.from(
      JSON.stringify(sidecarJson({ name: "Great Forest", tags: ["tree"] })),
    ),
    // A folder that is one pack, with what a file manager leaves in it.
    "Ocean Pack/.DS_Store": Buffer.from("x"),
    "Ocean Pack/PNG/Wave.png": Buffer.from("wave"),
    "Ocean Pack/PSD/Wave.psd": Buffer.from("wave in layers"),
    "Ocean Pack/empty.txt": Buffer.alloc(0),
    // A folder that only organizes.
    "bundle/one.zip": await zip("one.zip", { "a.dat": "one" }),
    "bundle/two/two.zip": await zip("two.zip", { "b.dat": "two" }),
  };

  await writeTree(copied.config.downloadsDir, files);
  await scanAndImport(copied);

  const announced = Object.entries(files).map(([path, data]) => ({ path, size: data.length }));
  const opened = await uploaded.post("/uploads", { files: announced });
  const { id, renamed } = openedUploadSchema.parse(await opened.json());
  assert.deepEqual(renamed, []);
  for (const [path, data] of Object.entries(files)) {
    const sent = await uploaded.send(`/uploads/${id}/files?path=${encodeURIComponent(path)}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(data),
    });
    assert.equal(sent.status, 204, path);
  }
  assert.equal((await uploaded.post(`/uploads/${id}/commit`)).status, 204);
  await scanAndImport(uploaded);

  const library = await dumpLibrary(uploaded.ctx);
  assert.deepEqual(library, await dumpLibrary(copied.ctx));
  assert.equal(library.packs.length, 4);
  const names = library.packs.map((pack) => (pack as { name?: string }).name);
  assert.ok(names.includes("Great Forest"), names.join());
});
