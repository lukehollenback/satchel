import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const TEST_INDEX = "<!doctype html><title>Satchel</title>";
export const TEST_SCRIPT = "/assets/index-Ab12_-9z.js";

/** A folder as the build leaves it, for tests that need no real page. */
export async function writeTestPages(folder: string): Promise<string> {
  await mkdir(join(folder, "assets"), { recursive: true });
  await writeFile(join(folder, "index.html"), TEST_INDEX);
  await writeFile(join(folder, TEST_SCRIPT), "export {};");
  await writeFile(join(folder, "decoder.wasm"), "wasm");
  return folder;
}
