import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { writeFakeSevenZip } from "../support/archives.ts";
import { windowsProgram } from "../support/windows-programs.ts";
import { removeProgramFolder } from "../support/workspace.ts";

const HOLDER = join(import.meta.dirname, "..", "support", "seven-zip-holder.ts");
const TEST_TIMEOUT = { timeout: 20_000 };
const IS_POSIX = process.platform !== "win32";
/** The exit code that Windows gives a program which a key of its console ended. */
const ENDED_BY_CONSOLE = 0xc000013a;

interface Holder {
  /** A folder that is removed after the test. */
  readonly folder: string;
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

/**
 * Runs the holder in a process group of its own, as a terminal would for a program it starts. On
 * Windows it gets a console of its own instead, which takes a program that inherits no output.
 */
async function withHolder(mode: string, run: (holder: Holder) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-holder-"));
  const fake = await writeFakeSevenZip(folder, { listing: "output\n", stallOn: "l" });
  const program = spawn(process.execPath, [HOLDER, fake.path, mode], {
    cwd: folder,
    stdio: ["ignore", "pipe", "pipe"],
    detached: IS_POSIX,
    windowsHide: true,
  });
  program.stderr.pipe(process.stderr, { end: false });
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
    await run({ folder, program, toolId, ended, nextLine });
  } finally {
    // Whatever a test left running ends here, the program and what it started.
    if (program.pid !== undefined && isAlive(program.pid)) program.kill("SIGKILL");
    if (toolId > 0 && isAlive(toolId)) process.kill(toolId, "SIGKILL");
    await ended;
    await removeProgramFolder(folder);
  }
}

/** Sends the signal to the whole process group, as a terminal does for Ctrl-C. */
function sendToGroup({ program }: Holder, signal: NodeJS.Signals): void {
  if (program.pid === undefined) throw new Error("The program did not start.");
  process.kill(-program.pid, signal);
}

/** Looks at the Windows console of the holder, or presses a key in it. Gives what that printed. */
async function useConsole(
  { folder, program }: Holder,
  action: "list" | "ctrl-c" | "ctrl-break",
): Promise<string> {
  const tool = join(folder, "console-tool.exe");
  await writeFile(tool, await windowsProgram("console-tool"));
  const options = { encoding: "utf8", windowsHide: true, stdio: "pipe" } as const;
  return execFileSync(tool, [String(program.pid), action], options);
}

/** Presses Ctrl-C in the terminal of the holder. */
async function pressCtrlC(holder: Holder): Promise<void> {
  if (IS_POSIX) sendToGroup(holder, "SIGINT");
  else await useConsole(holder, "ctrl-c");
}

/** Every process that gets the Ctrl-C of the holder's terminal. */
async function reachedByCtrlC(holder: Holder): Promise<readonly number[]> {
  const output = IS_POSIX
    ? execFileSync("ps", ["-axo", "pgid=,pid="], { encoding: "utf8" })
        .split("\n")
        .filter((line) => Number.parseInt(line, 10) === holder.program.pid)
        .map((line) => line.trim().split(/\s+/)[1])
        .join("\n")
    : await useConsole(holder, "list");
  return output.trim().split(/\s+/).map(Number);
}

test("the terminal's Ctrl-C reaches Satchel and not the 7-Zip that it runs", TEST_TIMEOUT, () =>
  withHolder("graceful", async (holder) => {
    const reached = await reachedByCtrlC(holder);
    assert.ok(reached.includes(holder.program.pid ?? 0), `Satchel is not in ${reached}.`);
    assert.ok(!reached.includes(holder.toolId), `7-Zip is in ${reached}.`);
  }),
);

test("a first Ctrl-C leaves the running 7-Zip alone, and a second one ends it", TEST_TIMEOUT, () =>
  withHolder("graceful", async (holder) => {
    await pressCtrlC(holder);
    await holder.nextLine("signal 1");
    assert.ok(isAlive(holder.toolId), "7-Zip went on after the first signal");
    await pressCtrlC(holder);
    assert.equal((await holder.ended).code, 1);
    await waitUntilGone(holder.toolId);
    assert.equal(isRunning(holder.toolId), false);
  }),
);

/** What ends a program at once when it has no handler for it, and how the program then ended. */
const ENDINGS: readonly {
  readonly label: string;
  readonly send: (holder: Holder) => unknown;
  readonly expected: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
}[] = IS_POSIX
  ? (["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const).map((signal) => ({
      label: {
        SIGINT: "Ctrl-C",
        SIGTERM: "a kill",
        SIGHUP: "closing the terminal",
        SIGQUIT: "a quit key",
      }[signal],
      send: (holder: Holder) => sendToGroup(holder, signal),
      expected: { code: null, signal },
    }))
  : [
      {
        label: "Ctrl-C",
        send: (holder) => useConsole(holder, "ctrl-c"),
        expected: { code: ENDED_BY_CONSOLE, signal: null },
      },
      {
        label: "Ctrl-Break",
        send: (holder) => useConsole(holder, "ctrl-break"),
        expected: { code: ENDED_BY_CONSOLE, signal: null },
      },
      {
        // So does closing the window. Windows lets no program answer either of them for long.
        label: "a kill from outside",
        send: (holder) => holder.program.kill("SIGKILL"),
        expected: { code: null, signal: "SIGKILL" },
      },
    ];

for (const { label, send, expected } of ENDINGS) {
  test(`${label} ends 7-Zip with Satchel, also when 7-Zip is silent`, TEST_TIMEOUT, () =>
    withHolder("plain", async (holder) => {
      await send(holder);
      assert.deepEqual(await holder.ended, expected, "it ended in the way that the system does it");
      await waitUntilGone(holder.toolId);
      assert.equal(isRunning(holder.toolId), false);
    }),
  );
}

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
