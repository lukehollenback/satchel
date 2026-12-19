import { type ChildProcess, fork } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { RenderRequest } from "./render.ts";
import { type Ending, isCrash } from "./render-outcome.ts";
import type { RenderMessage, RenderReply } from "./render-process.ts";

export type RenderResult = { readonly webp: Buffer } | { readonly failed: string };

/** Draws previews. It rejects when the signal is aborted and when the machine is the problem. */
export interface Renderer {
  render(request: RenderRequest, signal: AbortSignal): Promise<RenderResult>;
}

export interface RendererOptions {
  readonly timeLimitMs?: number;
  /** How much memory the process of a drawing may have, with what it needs to run at all. */
  readonly memoryLimitBytes?: number;
  /** How long a process without work is kept for the next request. */
  readonly idleMs?: number;
  /** The program that draws. Tests give others that hang or crash. */
  readonly program?: string;
}

const TIME_LIMIT_MS = 30_000;
const MEMORY_LIMIT_BYTES = 1_000_000_000;
const IDLE_MS = 30_000;
const PROGRAM = fileURLToPath(new URL("./render-process.ts", import.meta.url));
const FONTS_CONF = fileURLToPath(new URL("./fonts.conf", import.meta.url));

/**
 * What tells the text library to use the font file it is given, and to know no other font. On
 * macOS and Windows it would otherwise ignore the file and take a font of the system. Both are read
 * once, when a process starts.
 */
const FONT_ENVIRONMENT = { PANGOCAIRO_BACKEND: "fontconfig", FONTCONFIG_FILE: FONTS_CONF };

interface Worker {
  readonly child: ChildProcess;
  readonly ended: Promise<Ending>;
}

export function createRenderer(options: RendererOptions = {}): Renderer {
  const {
    timeLimitMs = TIME_LIMIT_MS,
    memoryLimitBytes = MEMORY_LIMIT_BYTES,
    idleMs = IDLE_MS,
    program = PROGRAM,
  } = options;
  const idle: { readonly worker: Worker; readonly timer: NodeJS.Timeout }[] = [];

  function start(environment: NodeJS.ProcessEnv): Worker {
    const child = fork(program, [], {
      env: { ...process.env, ...environment },
      execArgv: [],
      // Buffers are sent as they are, and not as lists of numbers.
      serialization: "advanced",
      // What libraries print can quote the file.
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const ended = new Promise<Ending>((settle, reject) => {
      child.once("exit", (code, signal) => {
        // Its last answer can still be on the way, and comes before the end of the connection.
        if (child.connected) child.once("disconnect", () => settle({ code, signal }));
        else settle({ code, signal });
      });
      // It can come more than once, and without a listener it would end Satchel.
      child.on("error", (error) => {
        // It also comes when a message or a signal cannot be sent, and then the exit follows.
        if (child.pid === undefined) reject(error);
      });
    });
    // It can end while nobody waits for it.
    ended.catch(() => {});
    return { child, ended };
  }

  /** A process that has drawn before, if there is one without work. */
  function takeIdle(): Worker | undefined {
    for (;;) {
      const next = idle.pop();
      if (!next) return undefined;
      clearTimeout(next.timer);
      const { child } = next.worker;
      if (!child.connected || child.exitCode !== null || child.signalCode !== null) continue;
      child.ref();
      child.channel?.ref();
      return next.worker;
    }
  }

  /** Keeps it for the next request, in a way that does not keep Satchel running. */
  function keepIdle(worker: Worker): void {
    const { child } = worker;
    child.unref();
    child.channel?.unref();
    const timer = setTimeout(() => {
      idle.splice(idle.indexOf(entry), 1);
      child.kill("SIGKILL");
    }, idleMs);
    timer.unref();
    const entry = { worker, timer };
    idle.push(entry);
  }

  async function draw(
    worker: Worker,
    request: RenderRequest,
    folder: string,
    signal: AbortSignal,
  ): Promise<RenderReply> {
    const { child, ended } = worker;
    let isLate = false;
    const stop = (): void => {
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      isLate = true;
      stop();
    }, timeLimitMs);
    signal.addEventListener("abort", stop, { once: true });
    let onReply: ((reply: RenderReply) => void) | undefined;
    const replied = new Promise<RenderReply>((settle) => {
      onReply = settle;
      child.once("message", settle);
    });
    try {
      if (signal.aborted) stop();
      // When it cannot be sent, the process has ended, which is told below.
      else child.send({ request, folder, memoryLimitBytes } satisfies RenderMessage, () => {});
      const first = await Promise.race([replied, ended]);
      if ("type" in first) return first;
      signal.throwIfAborted();
      if (isLate) {
        const reason = `Drawing it took longer than ${timeLimitMs / 1000} seconds.`;
        return { type: "failed", reason, isLast: true };
      }
      if (isCrash(first, process.platform)) {
        const reason = "Drawing it crashed the program that draws previews.";
        return { type: "doubtful", reason, isLast: true };
      }
      const message = `The process ended early (${first.signal ?? first.code}).`;
      return { type: "error", message, isLast: true };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (onReply) child.off("message", onReply);
    }
  }

  async function finish(reply: RenderReply, signal: AbortSignal): Promise<RenderResult> {
    if (reply.type === "done") return { webp: reply.webp };
    if (reply.type !== "error") return { failed: reply.reason };
    signal.throwIfAborted();
    throw new Error(`The preview could not be drawn. ${reply.message}`);
  }

  /** Draws, and keeps the process for the next request when it can be used again. */
  async function drawAndKeep(
    worker: Worker,
    request: RenderRequest,
    signal: AbortSignal,
  ): Promise<RenderReply> {
    const reply = await draw(worker, request, "", signal);
    if (reply.isLast) worker.child.kill("SIGKILL");
    // `killed` alone does not tell, because it stays false when the process has ended itself.
    if (reply.isLast || worker.child.killed || !worker.child.connected) await worker.ended;
    else keepIdle(worker);
    return reply;
  }

  async function renderFont(request: RenderRequest, signal: AbortSignal): Promise<RenderResult> {
    const folder = await mkdtemp(join(tmpdir(), "satchel-font-"));
    try {
      // A font stays loaded, so a process draws only one, and the next cannot get the wrong one.
      const worker = start(FONT_ENVIRONMENT);
      try {
        return await finish(await draw(worker, request, folder, signal), signal);
      } finally {
        worker.child.kill("SIGKILL");
        // Windows does not remove a file that is open.
        await worker.ended;
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  return {
    async render(request, signal) {
      signal.throwIfAborted();
      if (request.recipe === "font") return renderFont(request, signal);
      const used = takeIdle();
      let reply = used && (await drawAndKeep(used, request, signal));
      if (!reply || reply.type === "doubtful") {
        signal.throwIfAborted();
        reply = await drawAndKeep(start({}), request, signal);
      }
      return finish(reply, signal);
    },
  };
}
