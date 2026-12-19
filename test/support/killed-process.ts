import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

/**
 * Opens a library in another process and kills that one just before it prepares a statement that
 * starts with `statement`, for the `time`-th time. The process stops there and waits, because only
 * a kill from outside looks the same on every system. `work` is the text of what it does once the
 * library is open as `db`.
 */
export async function killWhileOpening(
  file: string,
  statement: string,
  time = 1,
  work = "",
): Promise<void> {
  const databaseUrl = new URL("../../src/db/database.ts", import.meta.url).href;
  const script = `import { writeSync } from "node:fs";
    import Database from ${JSON.stringify(import.meta.resolve("better-sqlite3"))};
    import { openDatabase } from ${JSON.stringify(databaseUrl)};
    const { prepare } = Database.prototype;
    let times = 0;
    Database.prototype.prepare = function (text) {
      if (text.startsWith(${JSON.stringify(statement)}) && ++times === ${time}) {
        writeSync(1, "inside");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      return prepare.call(this, text);
    };
    const db = await openDatabase(${JSON.stringify(file)});
    ${work}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ended = once(child, "exit");
  const isInside = await Promise.race([
    once(child.stdout, "data").then(() => true),
    ended.then(() => false),
  ]);
  assert.ok(isInside, `It ended before statement ${time} that starts with: ${statement}`);
  child.kill("SIGKILL");
  const [, signal] = await ended;
  assert.equal(signal, "SIGKILL", "It died at that statement, not after it.");
}
