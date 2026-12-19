import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { getRequestListener, type HttpBindings, RequestError } from "@hono/node-server";

import { answerMalformed, createApp } from "./api/app.ts";
import type { Pages } from "./api/pages.ts";
import { isFileOfUpload } from "./api/routes/uploads.ts";
import { ensureSigningSecret } from "./api/signing-secret.ts";
import type { Config } from "./config.ts";
import type { Context } from "./context.ts";
import { createPreviewStore } from "./previews/preview-store.ts";
import { toPrintable } from "./printable.ts";
import { UploadStore } from "./uploads/upload-store.ts";
import {
  type Companion,
  type CompanionHooks,
  type WatchOptions,
  type WatchSession,
  watchCommand,
} from "./watch-command.ts";

const PREVIEW_FOLDER = "previews";
/** How long requests that are running may take to finish after a stop. */
const GRACE_MS = 5000;
/** How long a request may take to arrive, unless it is a file of an upload. */
const ARRIVAL_MS = 60_000;
/** How long the rest of a file is read after it was refused. Many gigabytes can be left of it. */
const REST_MS = 5000;
const LATE_ANSWER = "HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n";
/**
 * Node has one limit for all requests, which would be too short for a large upload. So it only
 * limits the headers, and `limitArrival` the rest. An upload that gets nothing is ended by its store.
 */
const SERVER_TIMEOUTS = { requestTimeout: 0, headersTimeout: 60_000 } as const;

export interface ServeSession extends WatchSession {
  /** The same library with a connection that only reads. */
  readonly reading: Context;
  /** What the browser gets to see. */
  readonly pages: Pages;
}

export interface ServeOptions extends Omit<WatchOptions, "companion"> {
  readonly graceMs?: number;
  /** How long a request other than a file may take to arrive. */
  readonly arrivalMs?: number;
  /** How long the rest of a file that was refused is read. */
  readonly restMs?: number;
}

/**
 * Answers the browser and imports what arrives, until it is stopped (spec §2.4). It needs the
 * library lock. Resolves to the exit code, as `watchCommand` does.
 */
export async function serveCommand(session: ServeSession, options: ServeOptions): Promise<number> {
  const { config } = session;
  const signingSecret = config.signingSecret ?? (await ensureSigningSecret(config.dataDir));
  const companion = createServerCompanion(session, signingSecret, options);
  return watchCommand(session, { ...options, companion });
}

function createServerCompanion(
  { ctx, reading, pages, config, line }: ServeSession,
  signingSecret: string,
  { graceMs = GRACE_MS, arrivalMs = ARRIVAL_MS, restMs = REST_MS }: ServeOptions,
): Companion {
  const say = (text: string): void => line(toPrintable(text));
  const reportError = (request: string, error: unknown): void => {
    say(`Request failed → ${request}`);
    for (const text of describeError(error)) say(`  ${text}`);
  };
  let hooks: CompanionHooks | null = null;
  const uploads = new UploadStore({
    config,
    newId: ctx.newId,
    onArrived: () => hooks?.scan(),
    onProblem: (error) => reportError("cleaning up an upload", error),
  });
  const app = createApp({
    config,
    reading,
    writing: ctx,
    signingSecret,
    previews: createPreviewStore(ctx, {
      libraryRoot: config.libraryRoot,
      cacheDir: join(config.dataDir, PREVIEW_FOLDER),
      concurrency: config.jobConcurrency,
      reading,
    }),
    uploads,
    pages,
    onQueued: () => hooks?.wake(),
    reportError,
  });
  /** A request can go on after its connection is closed, and then it still uses the database. */
  const answering = new Set<Promise<Response>>();
  const limits = new WeakMap<Incoming, ArrivalLimit>();
  const listener = getRequestListener(
    (request, env) => {
      const bindings = env as HttpBindings;
      const { pathname } = new URL(request.url);
      if (isFileOfUpload({ method: request.method, path: pathname })) {
        limits.get(bindings.incoming)?.allowFile();
      }
      const answer = Promise.resolve(app.fetch(request, bindings));
      answering.add(answer);
      const forget = (): void => void answering.delete(answer);
      answer.then(forget, forget);
      return answer;
    },
    {
      // It would close the connection after half a second, whatever is left (`limitArrival`).
      autoCleanupIncoming: false,
      // The app answers its own errors, so only what never reached it comes here.
      errorHandler: (error) => {
        if (error instanceof RequestError) return answerMalformed();
        reportError("before it was understood", error);
        return new Response(null, { status: 500 });
      },
    },
  );
  const server = createServer(SERVER_TIMEOUTS, (incoming, outgoing) => {
    // Before the listener, which answers a malformed request without asking anybody (AC-U58).
    limits.set(incoming, limitArrival({ incoming, outgoing }, { arrivalMs, restMs }));
    return listener(incoming, outgoing);
  });
  // Node would answer this one by itself, and let the rest of it take for ever.
  server.on("checkExpectation", (incoming, outgoing) => {
    limitArrival({ incoming, outgoing }, { arrivalMs, restMs });
    outgoing.writeHead(417).end();
  });

  return {
    async start(watching) {
      hooks = watching;
      server.listen(config.bind);
      try {
        // Rejects with the error when that comes first.
        await once(server, "listening");
      } catch (error) {
        throw describeListenError(error as NodeJS.ErrnoException, config.bind);
      }
      server.on("error", (error) => {
        watching.fail(new Error(`The server stopped: ${error.message}`, { cause: error }));
      });
      for (const text of describeAddress(server.address() as AddressInfo, config)) say(text);
    },

    async stop() {
      if (server.listening) {
        const closed = once(server, "close");
        // Ends the connections that wait for another request, too.
        server.close();
        const timer = new AbortController();
        const late = setTimeout(graceMs, undefined, { signal: timer.signal }).then(
          () => server.closeAllConnections(),
          () => {},
        );
        await closed;
        timer.abort();
        await late;
      }
      await Promise.allSettled(answering);
      await uploads.close();
    },
  };
}

type Incoming = HttpBindings["incoming"];

interface ArrivalLimit {
  /** Lets it take as long as it needs until it is answered, because it is a file of an upload. */
  readonly allowFile: () => void;
}

/**
 * Ends a request that is not there in time, as Node does it, whatever is waiting for the rest. What
 * is left of a body once it was answered is read, and nothing of it is kept. A connection that is
 * closed with unread data in it is reset, and then the answer can be lost on its way (AC-U119).
 */
function limitArrival(
  { incoming, outgoing }: HttpBindings,
  { arrivalMs, restMs }: Readonly<Record<"arrivalMs" | "restMs", number>>,
): ArrivalLimit {
  const end = (): void => {
    if (incoming.complete) return;
    const { socket } = incoming;
    // It can be answered already, when the answer did not need the rest.
    if (!outgoing.headersSent) socket.write(LATE_ANSWER);
    socket.destroySoon();
  };
  // A request whose body was refused early may never say that it closed, and nothing waits for it.
  const endAfter = (ms: number) => globalThis.setTimeout(end, ms).unref();
  let timer = endAfter(arrivalMs);
  let isFile = false;
  incoming.once("close", () => clearTimeout(timer));
  outgoing.once("finish", () => {
    if (incoming.readableEnded || incoming.destroyed) return;
    // Nobody reads the stream that these fill.
    incoming.removeAllListeners("data");
    incoming.resume();
    if (isFile) timer = endAfter(restMs);
  });
  return {
    allowFile: () => {
      clearTimeout(timer);
      isFile = true;
    },
  };
}

/** Says where the server is, and who can use it. */
export function describeAddress(
  { address, port }: Pick<AddressInfo, "address" | "port">,
  { uiPassword }: Pick<Config, "uiPassword">,
): readonly string[] {
  const isEverywhere = address === "0.0.0.0" || address === "::";
  const host = isEverywhere ? "localhost" : address.includes(":") ? `[${address}]` : address;
  const lines = [`Satchel is at http://${host}:${port}`];
  if (uiPassword === null && address !== "::1" && !address.startsWith("127.")) {
    lines.push(
      "Everybody who can reach this computer over the network can use and change this library. Set UI_PASSWORD to ask for a password.",
    );
  }
  return lines;
}

const LISTEN_ERRORS: Readonly<Record<string, string>> = {
  EADDRINUSE: "another program uses it already",
  EADDRNOTAVAIL: "this computer does not have this address",
  EACCES: "the system does not allow it",
  ENOTFOUND: "nobody knows this name",
};

function describeListenError(cause: NodeJS.ErrnoException, { host, port }: Config["bind"]): Error {
  const reason = LISTEN_ERRORS[cause.code ?? ""] ?? cause.message;
  const address = `${host.includes(":") ? `[${host}]` : host}:${port}`;
  return new Error(`Cannot listen at ${address}, because ${reason}. Set BIND to another address.`, {
    cause,
  });
}

/** An error with where it happened, and all that caused it. */
function describeError(error: unknown): readonly string[] {
  if (!(error instanceof Error)) return [String(error)];
  const own = (error.stack ?? String(error)).split("\n");
  return error.cause === undefined ? own : [...own, "Caused by:", ...describeError(error.cause)];
}
