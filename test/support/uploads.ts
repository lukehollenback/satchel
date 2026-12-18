import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { ulid } from "ulid";

import { type Config, loadConfig } from "../../src/config.ts";
import { UploadStore, type UploadStoreOptions } from "../../src/uploads/upload-store.ts";
import { type FsCall, type FsHook, withFsHook } from "./fs-hook.ts";
import { tree, withSlashes } from "./workspace.ts";

export type UploadFiles = Readonly<Record<string, string>>;

export interface UploadLibrary {
  readonly config: Config;
  readonly store: UploadStore;
  /** What the store could not clean up. */
  readonly problems: unknown[];
  readonly arrivals: () => number;
  /** Every file in `downloads/` with its content, hidden ones too. */
  readonly downloads: () => Promise<Record<string, string>>;
  /** What is left of uploads in the library's temporary folder. */
  readonly leftovers: () => Promise<string[]>;
}

/** An empty library with a store for uploads, removed at the end of the test. */
export async function openUploadLibrary(
  t: TestContext,
  options: Partial<UploadStoreOptions> = {},
  env: Readonly<Record<string, string>> = {},
): Promise<UploadLibrary> {
  const root = await mkdtemp(join(tmpdir(), "satchel-uploads-"));
  const config = loadConfig({
    LIBRARY_ROOT: join(root, "library"),
    DATA_DIR: join(root, "data"),
    ...env,
  });
  await mkdir(config.downloadsDir, { recursive: true });
  const problems: unknown[] = [];
  let arrivals = 0;
  const store = new UploadStore({
    config,
    newId: ulid,
    onArrived: () => {
      arrivals += 1;
    },
    onProblem: (error) => void problems.push(error),
    ...options,
  });
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    config,
    store,
    problems,
    arrivals: () => arrivals,
    downloads: () => tree(config.downloadsDir),
    leftovers: () => listUploads(config),
  };
}

async function listUploads({ libraryRoot }: Config): Promise<string[]> {
  try {
    return await readdir(join(libraryRoot, ".satchel-tmp", "uploads"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function streamOf(...chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
}

export function announce(files: UploadFiles): { path: string; size: number }[] {
  return Object.entries(files).map(([path, data]) => ({ path, size: Buffer.byteLength(data) }));
}

/** Opens an upload and sends all of its files, so that only the commit is missing. */
export async function sendAll(store: UploadStore, files: UploadFiles): Promise<string> {
  const { id } = await store.open(announce(files));
  for (const [path, data] of Object.entries(files)) await store.receive(id, path, streamOf(data));
  return id;
}

/**
 * A hook for a library whose `downloads/` is another disk, between which the system renames and
 * links nothing.
 */
export function onTwoDisks({ libraryRoot }: Config): FsHook {
  const other = `${withSlashes(join(libraryRoot, ".satchel-tmp"))}/`;
  return {
    before: async (call, path) => {
      if ((call === "rename" || call === "link") && withSlashes(path).startsWith(other)) {
        throw fsError("EXDEV");
      }
    },
  };
}

export function fsError(code: string): Error {
  return Object.assign(new Error(`${code}: injected`), { code });
}

/**
 * Runs `work` like a process that dies at its `steps`-th change of the disk: that one and all
 * later ones never happen, so nothing is cleaned up either. Tells whether it died.
 */
export async function dieAfter(
  steps: number,
  work: () => Promise<unknown>,
  hook: FsHook = {},
): Promise<boolean> {
  let done = 0;
  let isDead = false;
  const before = async (call: FsCall, path: string): Promise<void> => {
    if (done >= steps) isDead = true;
    if (isDead) throw new Error("The process is dead.");
    await hook.before?.(call, path);
    done += 1;
  };
  const beforeOpen = async (): Promise<void> => {
    if (isDead) throw new Error("The process is dead.");
  };
  await withFsHook({ ...hook, before, beforeOpen }, work).catch((error: unknown) => {
    if (!isDead) throw error;
  });
  return isDead;
}

export function randomText(bytes: number): string {
  return randomBytes(Math.ceil(bytes / 2))
    .toString("hex")
    .slice(0, bytes);
}
