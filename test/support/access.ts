import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";

const IS_WINDOWS = process.platform === "win32";
/** The group Everyone by its id, because its name depends on the language of Windows. */
const EVERYONE = "*S-1-1-0";

/** Nothing can be hidden from root, so tests of hidden files mean nothing there. */
export const CAN_DENY_READING = process.getuid?.() !== 0;

/** Makes a file or folder one that this process cannot read. `allowReading` must follow. */
export function denyReading(path: string): void {
  if (IS_WINDOWS) changeAccess(path, "/deny", `${EVERYONE}:(RD)`);
  else chmodSync(path, 0);
}

export function allowReading(path: string): void {
  if (IS_WINDOWS) changeAccess(path, "/remove:d", EVERYONE);
  else chmodSync(path, 0o755);
}

/** Windows ignores the mode of a file. Its lists of who may do what are changed by a tool. */
function changeAccess(path: string, ...change: readonly string[]): void {
  execFileSync("icacls", [path, ...change], { stdio: "pipe", windowsHide: true });
}
