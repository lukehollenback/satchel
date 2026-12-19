import { Readable } from "node:stream";

import type { Context as RequestContext } from "hono";

import { openLibraryFile } from "../previews/read-file.ts";
import type { StoredFile } from "../query/pack-files.ts";
import { RequestFailure } from "./failures.ts";

/**
 * The types that a browser shows or plays and never runs. Everything else is only saved, SVG and
 * HTML above all, because both can hold scripts (AC-A19).
 */
const SHOWN_TYPES: ReadonlySet<string> = new Set([
  ..."png jpeg webp gif bmp x-tga tiff".split(" ").map((type) => `image/${type}`),
  ..."wav ogg mpeg flac mp4 aiff".split(" ").map((type) => `audio/${type}`),
  ..."ttf otf woff woff2".split(" ").map((type) => `font/${type}`),
  "model/gltf-binary",
  "model/gltf+json",
]);

/** For everything that came out of a pack. Even opened on its own it can load and run nothing. */
export const PACK_CONTENT_HEADERS = {
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "X-Content-Type-Options": "nosniff",
  // It may be kept, but Satchel is asked each time whether it is still the same.
  "Cache-Control": "private, no-cache",
} as const;

/** Sends a file of the library as it is on the disk now, or the part that was asked for. */
export async function sendFile(
  c: RequestContext,
  libraryRoot: string,
  { path, mime }: StoredFile,
): Promise<Response> {
  const { handle, size, mtimeMs } = await openLibraryFile(libraryRoot, path);
  let isStreaming = false;
  try {
    const etag = `"${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}"`;
    const isShown = mime !== null && SHOWN_TYPES.has(mime);
    const headers: Record<string, string> = {
      ...PACK_CONTENT_HEADERS,
      "Accept-Ranges": "bytes",
      "Content-Type": isShown ? mime : "application/octet-stream",
      "Content-Disposition": contentDisposition(isShown ? "inline" : "attachment", path),
      ETag: etag,
    };
    if (isKnown(c, etag)) return new Response(null, { status: 304, headers });
    const ifRange = c.req.header("if-range");
    const asked = ifRange === undefined || ifRange === etag ? c.req.header("range") : undefined;
    const range = parseRange(asked, size);
    if (range === "outside") {
      throw new RequestFailure(416, "range_not_satisfiable", `The file has only ${size} bytes.`, {
        "Content-Range": `bytes */${size}`,
      });
    }
    const { start, end } = range ?? { start: 0, end: size - 1 };
    headers["Content-Length"] = String(end - start + 1);
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    const status = range ? 206 : 200;
    if (c.req.method === "HEAD" || size === 0) return new Response(null, { status, headers });
    // The stream closes the file at its end, and also when the browser goes away.
    const stream = Readable.toWeb(handle.createReadStream({ start, end }));
    isStreaming = true;
    return new Response(stream as ReadableStream<Uint8Array>, { status, headers });
  } finally {
    if (!isStreaming) await handle.close();
  }
}

/** Whether the browser has this already. */
export function isKnown(c: RequestContext, etag: string): boolean {
  const known = c.req.header("if-none-match")?.split(",") ?? [];
  return known.some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

interface ByteRange {
  readonly start: number;
  /** The last byte, which belongs to it. */
  readonly end: number;
}

/**
 * Reads one range. Null sends the whole file, which is also the right answer to a range that has
 * another form, or to several at once.
 */
function parseRange(header: string | undefined, size: number): ByteRange | "outside" | null {
  const [, first, last] = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(header ?? "") ?? [];
  if (first === undefined || last === undefined || (first === "" && last === "")) return null;
  if (first === "") {
    const length = Math.min(Number(last), size);
    return length === 0 ? "outside" : { start: size - length, end: size - 1 };
  }
  const start = Number(first);
  if (last !== "" && Number(last) < start) return null;
  if (start >= size) return "outside";
  return { start, end: last === "" ? size - 1 : Math.min(Number(last), size - 1) };
}

/** The name comes out of a pack, so it is written in the form that can hold any character. */
export function contentDisposition(type: "inline" | "attachment", path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toWellFormed();
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename*=UTF-8''${encoded}`;
}
