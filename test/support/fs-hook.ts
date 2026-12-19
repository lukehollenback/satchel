import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

/** The calls that change the disk, which are the points where a crash leaves something behind. */
const CHANGING_CALLS = [
  "copyFile",
  "link",
  "mkdir",
  "mkdtemp",
  "rename",
  "rm",
  "unlink",
  "writeFile",
] as const;

/** `sync` is the flush of an open file or folder, and its path is the one that was opened. */
export type FsCall = (typeof CHANGING_CALLS)[number] | "sync";
type AnyCall = (...args: unknown[]) => Promise<unknown>;

export interface FsHook {
  readonly before?: (call: FsCall, path: string) => Promise<void>;
  readonly after?: (call: FsCall, path: string) => Promise<void>;
  /** Opening a file changes nothing, so it is no step of its own. */
  readonly beforeOpen?: (path: string) => Promise<void>;
  /** Before an open file is closed, when all of it was written. */
  readonly beforeClose?: (path: string) => Promise<void>;
  /** After a folder was listed, and before the caller gets the list. */
  readonly afterList?: (path: string) => Promise<void>;
  /** Waits for no flush, for a test that takes very many steps and is not about a crash. */
  readonly skipsFlush?: boolean;
}

/**
 * Runs `work` while every disk change in this process calls the hook, so production code needs no
 * test seam. Node updates the named imports of built-in modules when asked to. Files that `work`
 * left open are closed at the end, as they are when a process dies.
 */
export async function withFsHook<T>(hook: FsHook, work: () => Promise<T>): Promise<T> {
  const originals = { ...fs };
  const target = fs as unknown as Record<string, AnyCall>;
  const hooked =
    (call: FsCall, path: string, original: () => Promise<unknown>) =>
    async (): Promise<unknown> => {
      await hook.before?.(call, path);
      const result = await original();
      await hook.after?.(call, path);
      return result;
    };
  for (const call of CHANGING_CALLS) {
    const original = target[call] as AnyCall;
    target[call] = (...args) => hooked(call, String(args[0]), () => original(...args))();
  }
  target.readdir = async (...args) => {
    const entries = await originals.readdir(...(args as Parameters<typeof fs.readdir>));
    await hook.afterList?.(String(args[0]));
    return entries;
  };
  const closing: (() => Promise<void>)[] = [];
  target.open = async (...args) => {
    await hook.beforeOpen?.(String(args[0]));
    const handle = await originals.open(...(args as Parameters<typeof fs.open>));
    const close = handle.close.bind(handle);
    closing.push(close);
    const flush = hook.skipsFlush ? async () => {} : handle.sync.bind(handle);
    const sync = hooked("sync", String(args[0]), flush);
    return Object.assign(handle, {
      sync,
      close: async () => {
        await hook.beforeClose?.(String(args[0]));
        await close();
      },
    });
  };
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
    // Closing one that is closed already does nothing.
    await Promise.all(closing.map((close) => close()));
  }
}
