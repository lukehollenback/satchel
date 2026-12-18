import assert from "node:assert/strict";
import { mkdir, readdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Budget } from "../../src/archive/budget.ts";
import { openSevenZip } from "../../src/archive/read-seven-zip.ts";
import { removeSevenZipLeftovers } from "../../src/archive/seven-zip-folder.ts";
import { writeFakeSevenZip } from "../support/archives.ts";
import { createWorkspace, type Workspace } from "../support/workspace.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
let workspace: Workspace;

before(async () => {
  workspace = await createWorkspace();
});

after(() => workspace.dispose());

test("AC-I29 the folder that an import left when it was killed is removed", async () => {
  const { dir } = await workspace.sandbox();
  const tool = await writeFakeSevenZip(dir, { listing: "" });
  const path = join(dir, "pack.7z");
  await writeFile(path, Buffer.from("377abcaf271c0004", "hex"));
  const budget = new Budget({ maxBytes: 1000, maxFiles: 10 });
  // A killed import never closes the archive.
  const killed = await openSevenZip({ tool: tool.path, path, label: "pack.7z", budget }, () => {});
  const [name, ...others] = await readdir(workspace.temp);
  assert.ok(name && others.length === 0);
  // Without a link, as on Windows, only its age shows that nobody uses it.
  const hasLink = (await readdir(join(workspace.temp, name))).length === 1;
  assert.equal(hasLink, process.platform !== "win32");
  await removeSevenZipLeftovers([dir], Date.now() + (hasLink ? 0 : 2 * DAY_MS));
  assert.deepEqual(await readdir(workspace.temp), []);
  await killed.close();
});

test("AC-I29 a folder that Satchel may not have made, or may be using, is left alone", async () => {
  const { dir } = await workspace.sandbox();
  const archive = join(dir, "library", "downloads", "pack.7z");
  const at = (...parts: string[]): string => join(workspace.temp, ...parts);
  const make = async (name: string, files: Record<string, string>, target = archive) => {
    await mkdir(at(name));
    for (const [file, kind] of Object.entries(files)) {
      if (kind === "link") await symlink(target, at(name, file), "file");
      else await writeFile(at(name, file), kind);
    }
  };
  const yesterday = new Date(Date.now() - 2 * DAY_MS);
  await make("satchel-7z-kept-longer", { "input.7z": "link" });
  await make("satchel-7z-file01", { "input.7z": "a person's file" });
  await make("satchel-7z-more01", { "input.7z": "link", "mine.txt": "mine" });
  await make("satchel-7z-name01", { "other.7z": "link" });
  await make("satchel-7z-lib001", { "input.7z": "link" }, join(dir, "library-2", "pack.7z"));
  // A library inside the folder of this one, which has a lock and imports of its own.
  const inner = join(dir, "library", "inner");
  await make("satchel-7z-inner1", { "input.7z": "link" }, join(inner, "downloads", "pack.7z"));
  await make("satchel-7z-inner2", { "input.7z": "link" }, join(inner, ".satchel-tmp", "x", "1"));
  await make("satchel-7z-rel001", { "input.rar": "link" }, "pack.rar");
  await make("satchel-7z-fresh1", {});
  await mkdir(at("satchel-7z-sub001", "input.7z"), { recursive: true });
  await symlink(dir, at("satchel-7z-link01"), "dir");
  await writeFile(at("satchel-7z-plain1"), "a file");
  const kept = (await readdir(workspace.temp, { recursive: true })).toSorted();
  for (const name of kept) {
    if (name.includes("fresh1") || !name.startsWith("satchel-7z-") || name.length !== 17) continue;
    if (!name.includes("link01")) await utimes(at(name), yesterday, yesterday);
  }
  await make("satchel-7z-mine01", { "input.7z": "link" });
  const nested = join(dir, "library", ".satchel-tmp", "id", "nested-x", "1");
  await make("satchel-7z-mine02", { "input.rar": "link" }, nested);
  await make("satchel-7z-empty1", {});
  await utimes(at("satchel-7z-empty1"), yesterday, yesterday);

  const library = join(dir, "library");
  await removeSevenZipLeftovers([join(library, "downloads"), join(library, ".satchel-tmp")]);
  assert.deepEqual((await readdir(workspace.temp, { recursive: true })).toSorted(), kept);
});
