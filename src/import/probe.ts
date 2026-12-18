import { open, readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";

import { parseFile } from "music-metadata";
import sharp from "sharp";
import { z } from "zod";

import { hashFile } from "../archive/hash.ts";
import { normalizeRelPath, toSafeRelPath } from "../paths.ts";
import { asSentence } from "../printable.ts";
import { extractUrls, findOnlyAddress, isLicenseFile } from "../rules/evidence.ts";
import type { GroupingFile } from "../rules/grouping.ts";
import { mediaClassOf, splitPath } from "../rules/path-parts.ts";
import { decodeText } from "../rules/plain-text.ts";

/** One extracted file and what its content says. Everything here came from untrusted input. */
export interface ProbedFile extends GroupingFile {
  readonly sha256: string;
  readonly size: number;
  readonly mime: string;
  readonly durationMs: number | null;
  readonly frameCount: number | null;
  /** Web addresses in a text or shortcut file. They are kept as evidence and never followed. */
  readonly urls: readonly string[];
  /** Whether the file holds one web address and nothing else (spec §7). */
  readonly isAddressOnly: boolean;
}

export interface ProbeResult {
  readonly file: ProbedFile;
  /** Set when the content could not be read. The file is cataloged all the same. */
  readonly warning: string | null;
  /** Whether the file names more than may be kept of one file (spec §5.3). */
  readonly isCut: { readonly urls: boolean; readonly references: boolean };
}

export const MAX_URLS_PER_FILE = 50;
export const MAX_REFERENCES_PER_FILE = 10_000;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_URL_LENGTH = 2048;
const MAX_REFERENCE_LENGTH = 1024;
const AUDIO_TIMEOUT_MS = 10_000;

export interface ProbeLimits {
  /** How long one sound may take to read. Some damaged files keep a parser busy for minutes. */
  readonly audioTimeoutMs: number;
}
const FALLBACK_MIME = "application/octet-stream";

const MIME_BY_EXTENSION: ReadonlyMap<string, string> = new Map(
  Object.entries({
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    tga: "image/x-tga",
    tif: "image/tiff",
    tiff: "image/tiff",
    svg: "image/svg+xml",
    psd: "image/vnd.adobe.photoshop",
    ai: "application/postscript",
    eps: "application/postscript",
    hdr: "image/vnd.radiance",
    exr: "image/x-exr",
    wav: "audio/wav",
    ogg: "audio/ogg",
    mp3: "audio/mpeg",
    flac: "audio/flac",
    m4a: "audio/mp4",
    aif: "audio/aiff",
    aiff: "audio/aiff",
    ttf: "font/ttf",
    otf: "font/otf",
    woff: "font/woff",
    woff2: "font/woff2",
    glb: "model/gltf-binary",
    gltf: "model/gltf+json",
    obj: "model/obj",
    mtl: "model/mtl",
    json: "application/json",
    xml: "application/xml",
    pdf: "application/pdf",
    zip: "application/zip",
    "7z": "application/x-7z-compressed",
    rar: "application/vnd.rar",
    txt: "text/plain",
    atlas: "text/plain",
    md: "text/markdown",
    html: "text/html",
    htm: "text/html",
    rtf: "application/rtf",
  }),
);

/** The image types sharp can open. Others are cataloged without dimensions. */
const SHARP_EXTENSIONS: ReadonlySet<string> = new Set(
  "png jpg jpeg webp gif tif tiff svg".split(" "),
);
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set("txt md url webloc html htm rtf".split(" "));

type Findings = Partial<
  Pick<
    ProbedFile,
    "width" | "height" | "durationMs" | "frameCount" | "references" | "urls" | "isAddressOnly"
  >
> & { readonly isCut?: boolean };

/** Hashes a file under `root` and reads what its type allows. Only a disk error rejects. */
export async function probeFile(
  root: string,
  path: string,
  limits: ProbeLimits = { audioTimeoutMs: AUDIO_TIMEOUT_MS },
): Promise<ProbeResult> {
  const full = join(root, path);
  const storedPath = normalizeRelPath(path);
  const { ext } = splitPath(storedPath);
  const { size } = await stat(full);
  const sha256 = await hashFile(full);
  let findings: Findings = {};
  let warning: string | null = null;
  try {
    findings = await readFindings(full, storedPath, ext, size, limits);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    warning = `The file "${storedPath}" was cataloged but could not be read. ${asSentence(reason)}`;
  }
  const { isCut = false, ...found } = findings;
  return {
    file: {
      path: storedPath,
      sha256,
      size,
      mime: MIME_BY_EXTENSION.get(ext) ?? FALLBACK_MIME,
      width: null,
      height: null,
      durationMs: null,
      frameCount: null,
      references: [],
      urls: [],
      isAddressOnly: false,
      ...found,
    },
    warning,
    isCut: {
      urls: isCut && found.urls !== undefined,
      references: isCut && found.references !== undefined,
    },
  };
}

async function readFindings(
  full: string,
  path: string,
  ext: string,
  size: number,
  limits: ProbeLimits,
): Promise<Findings> {
  if (SHARP_EXTENSIONS.has(ext)) return readImage(full);
  if (mediaClassOf(ext) === "audio") return readAudio(full, limits.audioTimeoutMs);
  if (ext === "gltf" || ext === "glb") {
    const json = ext === "glb" ? await readGlbJson(full) : await readGltfJson(full, size);
    return textureReferences(json, path);
  }
  if (size > MAX_TEXT_BYTES) return {};
  if (TEXT_EXTENSIONS.has(ext)) return readUrls(await readFile(full));
  if (ext === "" && isLicenseFile(path)) {
    const bytes = await readFile(full);
    // No extension says that this is text, and no text holds such a character.
    return decodeText(bytes).includes("\0") ? {} : readUrls(bytes);
  }
  return {};
}

/** Reads only the header. For an animation the size is that of one frame. */
async function readImage(full: string): Promise<Findings> {
  const { width, height, pages } = await sharp(full).metadata();
  return { width, height, frameCount: pages ?? null };
}

async function readAudio(full: string, timeoutMs: number): Promise<Findings> {
  const signal = AbortSignal.timeout(timeoutMs);
  let duration: number | undefined;
  try {
    // The parser closes the file when the signal stops it.
    const { format } = await parseFile(full, { duration: true, skipCovers: true, signal });
    duration = format.duration;
  } catch (cause) {
    if (signal.aborted) throw new Error("It took too long to read.", { cause });
    throw cause;
  }
  // Text in a file named `.mp3` raises no error. It only comes back without a duration.
  if (duration === undefined) throw new Error("It holds no readable audio.");
  return { durationMs: Math.round(duration * 1000) };
}

function readUrls(bytes: Buffer): Findings {
  const content = decodeText(bytes);
  const text = content
    // The document type of every `.webloc` and many web pages names an address of the format itself.
    .replace(/<!DOCTYPE[^<>]*>/gi, " ")
    // A binary `.webloc` has no separator after the address except control bytes.
    .replace(/\p{Cc}|\uFFFD/gu, " ");
  const urls: string[] = [];
  for (const url of extractUrls(text)) {
    if (url.length > MAX_URL_LENGTH) continue;
    if (urls.length === MAX_URLS_PER_FILE) return { urls, isCut: true };
    // A copy, because a part of a string keeps the whole text in memory.
    urls.push(Buffer.from(url).toString());
  }
  // An address that was too long to keep leaves the file without the mark.
  return { urls, isAddressOnly: urls.length === 1 && findOnlyAddress(content) === urls[0] };
}

const TOO_MUCH_TEXT = "Its description is over 1 MiB, so its textures were not matched.";

async function readGltfJson(full: string, size: number): Promise<unknown> {
  if (size > MAX_TEXT_BYTES) throw new Error(TOO_MUCH_TEXT);
  return JSON.parse(await readFile(full, "utf8"));
}

/** Reads the JSON chunk, which the format puts first, and never the geometry behind it. */
async function readGlbJson(full: string): Promise<unknown> {
  const handle = await open(full);
  try {
    const header = Buffer.alloc(20);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const isGlb = header.toString("latin1", 0, 4) === "glTF";
    if (bytesRead < header.length || !isGlb || header.toString("latin1", 16, 20) !== "JSON") {
      throw new Error("It is not a binary glTF file.");
    }
    const length = header.readUInt32LE(12);
    if (length > MAX_TEXT_BYTES) throw new Error(TOO_MUCH_TEXT);
    const json = Buffer.alloc(length);
    const chunk = await handle.read(json, 0, length, header.length);
    if (chunk.bytesRead < length) throw new Error("It ends too early.");
    return JSON.parse(json.toString("utf8"));
  } finally {
    await handle.close();
  }
}

const gltfSchema = z.object({ images: z.array(z.unknown()).default([]) });
const gltfImageSchema = z.object({ uri: z.string().optional() });

/** Pack paths of the images a model names. They are compared with the pack's files, never opened. */
function textureReferences(json: unknown, modelPath: string): Findings {
  const invalid = "Its image list is not valid glTF.";
  const model = gltfSchema.safeParse(json);
  if (!model.success) throw new Error(invalid);
  const { images } = model.data;
  const references = images.slice(0, MAX_REFERENCES_PER_FILE).flatMap((entry) => {
    const image = gltfImageSchema.safeParse(entry);
    if (!image.success) throw new Error(invalid);
    const { uri } = image.data;
    // No real path is this long, and cleaning up one full of `../` takes quadratic time.
    if (uri === undefined || uri.length > MAX_REFERENCE_LENGTH) return [];
    return resolveReference(uri, posix.dirname(modelPath)) ?? [];
  });
  return { references, isCut: images.length > MAX_REFERENCES_PER_FILE };
}

function resolveReference(uri: string, folder: string): string | null {
  // Embedded data and web addresses are not files of this pack.
  if (/^[a-z][a-z0-9+.-]*:/i.test(uri)) return null;
  const path = posix.normalize(`${folder}/${normalizeRelPath(decodeUri(uri))}`);
  const isOutside = normalizeRelPath(uri).startsWith("/") || path.split("/")[0] === "..";
  // Extraction made the pack's names safe, so a reference only matches after the same change.
  return isOutside ? null : toSafeRelPath(path);
}

function decodeUri(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    // A stray percent sign is a name that was never encoded.
    return uri;
  }
}
