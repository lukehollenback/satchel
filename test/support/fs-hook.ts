import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

/** The calls that change the disk, which are the points where a crash leaves something behind. */
const CHANGING_CALLS = ["mkdir", "mkdtemp", "rename", "rm", "unlink", "writeFile"] as const;

export type FsCall = (typeof CHANGING_CALLS)[number];
type AnyCall = (...args: unknown[]) => Promise<unknown>;

export interface FsHook {
  readonly before?: (call: FsCall, path: string) => Promise<void>;
  readonly after?: (call: FsCall, path: string) => Promise<void>;
}

/**
 * Runs `work` while every disk change in this process calls the hook, so production code needs no
 * test seam. Node updates the named imports of built-in modules when asked to.
 */
export async function withFsHook<T>(hook: FsHook, work: () => Promise<T>): Promise<T> {
  const originals = { ...fs };
  const target = fs as unknown as Record<FsCall, AnyCall>;
  for (const call of CHANGING_CALLS) {
    const original = target[call];
    target[call] = async (...args) => {
      await hook.before?.(call, String(args[0]));
      const result = await original(...args);
      await hook.after?.(call, String(args[0]));
      return result;
    };
  }
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
}
