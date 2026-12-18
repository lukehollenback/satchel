import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import type { VisitEntry } from "./source.ts";

/** Lists a folder on disk in a fixed order. A link is reported rather than followed. */
export async function walkFolder(root: string, visit: VisitEntry, relative = ""): Promise<void> {
  const children = await readdir(join(root, relative), { withFileTypes: true });
  children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const child of children) {
    const path = relative === "" ? child.name : `${relative}/${child.name}`;
    const full = join(root, path);
    const isFile = child.isFile();
    visit({
      path,
      size: isFile ? (await lstat(full)).size : 0,
      // Special files such as sockets count as links, because neither can be copied.
      kind: isFile ? "file" : child.isDirectory() ? "directory" : "link",
      encrypted: false,
      crc32: null,
      open: async () => createReadStream(full),
    });
    if (child.isDirectory()) await walkFolder(root, visit, path);
  }
}
