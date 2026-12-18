import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { writeFakeSevenZip } from "../support/archives.ts";

const HOLDER = join(import.meta.dirname, "..", "support", "seven-zip-holder.ts");
const TEST_TIMEOUT = { timeout: 20_000 };
const IS_POSIX = process.platform !== "win32";

interface Holder {
  readonly program: ChildProcess;
  /** The process id of the 7-Zip that the program started. */
  readonly toolId: number;
  readonly ended: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Resolves when the program has printed this line. */
  readonly nextLine: (line: string) => Promise<void>;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The operating system tells nothing when a process ends, so this looks until it is gone. */
async function waitUntilGone(pid: number): Promise<void> {
  while (isRunning(pid)) await delay(10);
}

/** Alive and not a zombie. A process that ends between the two looks is gone, not an error. */
function isRunning(pid: number): boolean {
  if (!isAlive(pid)) return false;
  if (!IS_POSIX) return true;
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (result.error) throw result.error;
  // `ps` exits with 1 and prints nothing for a process that does not exist. Anything else is a
  // failure of `ps`, which must fail the test.
  if (result.status === 1 && result.stdout.trim() === "" && result.stderr.trim() === "")
    return false;
  assert.equal(result.status, 0, `ps failed: ${result.stderr}`);
  return !result.stdout.trim().startsWith("Z");
}

/** Runs the holder in a process group of its own, as a terminal would for a program it starts. */
async function withHolder(mode: string, run: (holder: Holder) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-holder-"));
  const fake = await writeFakeSevenZip(folder, { listing: "output\n", stallOn: "l" });
  const program = spawn(process.execPath, [HOLDER, fake.path, mode], {
    cwd: folder,
    stdio: ["ignore", "pipe", "inherit"],
    detached: IS_POSIX,
  });
  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    program.once("exit", (code, signal) => resolve({ code, signal })),
  );
  let toolId = 0;
  const lines: string[] = [];
  const waiting: { line: string; resolve: () => void }[] = [];
  program.stdout.setEncoding("utf8").on("data", (text: string) => {
    for (const line of text.split("\n").filter((entry) => entry !== "")) {
      lines.push(line);
      for (const entry of waiting.filter((other) => other.line === line)) entry.resolve();
    }
  });
  const nextLine = (line: string): Promise<void> =>
    lines.includes(line)
      ? Promise.resolve()
      : new Promise((resolve) => waiting.push({ line, resolve }));
  try {
    await nextLine("started ok");
    toolId = await fake.lastProcessId();
    await run({ program, toolId, ended, nextLine });
  } finally {
    // Whatever a test left running ends here, the program and what it started.
    if (program.pid !== undefined && isAlive(program.pid)) program.kill("SIGKILL");
    if (toolId > 0 && isAlive(toolId)) process.kill(toolId, "SIGKILL");
    await ended;
    await rm(folder, { recursive: true, force: true });
  }
}

/** Sends the signal to the whole process group, as a terminal does for Ctrl-C. */
function sendToGroup(holder: Holder, signal: NodeJS.Signals): void {
  if (holder.program.pid === undefined) throw new Error("The program did not start.");
  process.kill(IS_POSIX ? -holder.program.pid : holder.program.pid, signal);
}

test("7-Zip runs in a process group of its own, apart from Satchel", TEST_TIMEOUT, () =>
  withHolder("graceful", async ({ program, toolId }) => {
    if (!IS_POSIX) return assert.ok(isAlive(toolId));
    const groupOf = (pid: number) =>
      execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
    assert.notEqual(groupOf(toolId), groupOf(program.pid ?? 0));
  }),
);

test("a first Ctrl-C leaves the running 7-Zip alone, and a second one ends it", TEST_TIMEOUT, () =>
  withHolder("graceful", async (holder) => {
    sendToGroup(holder, "SIGINT");
    await holder.nextLine("signal 1");
    assert.ok(isAlive(holder.toolId), "7-Zip went on after the first signal");
    sendToGroup(holder, "SIGINT");
    assert.equal((await holder.ended).code, 1);
    await waitUntilGone(holder.toolId);
    assert.equal(isRunning(holder.toolId), false);
  }),
);

test(
  "a Satchel without a signal handler ends 7-Zip when it is stopped by Ctrl-C",
  TEST_TIMEOUT,
  () =>
    withHolder("plain", async (holder) => {
      sendToGroup(holder, "SIGINT");
      const ended = await holder.ended;
      if (IS_POSIX)
        assert.equal(ended.signal, "SIGINT", "the program ended in the way a signal does");
      await waitUntilGone(holder.toolId);
      assert.equal(isRunning(holder.toolId), false);
    }),
);

test("closing the terminal ends 7-Zip with Satchel, also when 7-Zip is silent", TEST_TIMEOUT, () =>
  withHolder("plain", async (holder) => {
    sendToGroup(holder, "SIGHUP");
    const ended = await holder.ended;
    if (IS_POSIX) assert.equal(ended.signal, "SIGHUP", "it ended in the way a signal does");
    await waitUntilGone(holder.toolId);
    assert.equal(isRunning(holder.toolId), false);
  }),
);

test(
  "a crash of Satchel ends the 7-Zip that is running, also when it is silent",
  TEST_TIMEOUT,
  () =>
    withHolder("crash", async (holder) => {
      const ended = await holder.ended;
      assert.notEqual(ended.code, 0);
      await waitUntilGone(holder.toolId);
      assert.equal(isRunning(holder.toolId), false);
    }),
);
