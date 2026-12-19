import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

import type { Hono } from "hono";

import { readPagePath } from "../rules/page-paths.ts";

const INDEX = "index.html";
/** The build puts a hash into the name of each file here, so a changed file has another address. */
const HASHED_FOLDER = "/assets/";

const TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
};

/** What the pages may load, and who may show them (spec §2.4, AC-A25, AC-U17). */
export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "img-src 'self' blob: data:",
    "connect-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "Referrer-Policy": "no-referrer",
};

export interface PageFile {
  readonly type: string;
  readonly body: Uint8Array<ArrayBuffer>;
}

/** The result of the build, in memory, so no request can name another file. */
export interface Pages {
  readonly index: PageFile;
  /** By the path in the address. The index is not among them. */
  readonly files: ReadonlyMap<string, PageFile>;
}

export async function readBuiltPages(folder: string): Promise<Pages> {
  let index: PageFile;
  try {
    index = await readPageFile(join(folder, INDEX));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    throw new Error(
      `The pages are not built. Run npm run build in the folder of Satchel, which writes them to ${folder}.`,
      { cause },
    );
  }
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => `/${relative(folder, path).split(sep).join("/")}`)
    // An operating system puts hidden files into folders that a person opens (AC-A27).
    .filter((path) => path !== `/${INDEX}` && !path.includes("/."));
  const files = await Promise.all(
    paths.map(async (path) => [path, await readPageFile(join(folder, path))] as const),
  );
  return { index, files: new Map(files) };
}

async function readPageFile(path: string): Promise<PageFile> {
  const type = TYPES[extname(path)];
  if (type === undefined) {
    throw new Error(
      `${path} is not a file that the pages have. Run npm run build in the folder of Satchel, which clears the folder and builds them again.`,
    );
  }
  return { type, body: new Uint8Array(await readFile(path)) };
}

/** Answers for the pages and the files that they load. Everything else goes on to the next route. */
export function addPageRoutes(app: Hono, { index, files }: Pages): void {
  app.get("*", async (c, next) => {
    const file = files.get(c.req.path);
    if (file !== undefined) {
      if (c.req.path.startsWith(HASHED_FOLDER)) {
        c.header("Cache-Control", "public, max-age=31536000, immutable");
      }
      return c.body(file.body, 200, { "Content-Type": file.type });
    }
    if (readPagePath(c.req.path) === null) return next();
    return c.body(index.body, 200, { "Content-Type": index.type });
  });
}
