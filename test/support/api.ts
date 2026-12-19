import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { Hono } from "hono";
import type { z } from "zod";

import { createApp } from "../../src/api/app.ts";
import { errorSchema } from "../../src/api/contract.ts";
import { readBuiltPages } from "../../src/api/pages.ts";
import { type Config, loadConfig } from "../../src/config.ts";
import type { Context } from "../../src/context.ts";
import { createContext, openDatabase, openDatabaseForReading } from "../../src/db/database.ts";
import { createPreviewStore } from "../../src/previews/preview-store.ts";
import type { Renderer } from "../../src/previews/renderer.ts";
import { UploadStore } from "../../src/uploads/upload-store.ts";
import { TEST_PERSON } from "./library.ts";
import { writeTestPages } from "./pages.ts";

export const API_HOST = "localhost:8480";
/** What a browser sends with a request of Satchel's own page. */
export const OWN_PAGE = { "sec-fetch-site": "same-origin" };

export interface TestRequest {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array<ArrayBuffer>;
  /** Who is connected, as the system sees it. */
  readonly address?: string;
}

export interface TestApi {
  readonly app: Hono;
  readonly ctx: Context;
  readonly config: Config;
  /** What was reported as unexpected. A test that ends with any fails. */
  readonly errors: unknown[];
  /** The connection that only reads. It is closed before the folder is removed. */
  readonly reading: Context;
  /** How often work was queued. */
  readonly wakes: () => number;
  /** How often something arrived in `downloads/`, which has to be scanned then. */
  readonly arrivals: () => number;
  /** Sends a request as Satchel's own page does. `path` comes after `/api/v1`. */
  readonly send: (path: string, request?: TestRequest) => Promise<Response>;
  /** Reads an answer, which has to be what the contract says. */
  readonly read: <T extends z.ZodType>(path: string, schema: T) => Promise<z.output<T>>;
  readonly post: (path: string, body?: unknown, method?: string) => Promise<Response>;
}

export interface TestApiOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly now?: () => Date;
  readonly renderer?: Renderer;
}

/** The API over a library on the disk, with two connections as `serve` has them. */
export async function openTestApi(
  t: TestContext,
  { env = {}, now = () => new Date(), renderer }: TestApiOptions = {},
): Promise<TestApi> {
  const root = await mkdtemp(join(tmpdir(), "satchel-api-"));
  const config = loadConfig({
    LIBRARY_ROOT: join(root, "library"),
    DATA_DIR: join(root, "data"),
    ...env,
  });
  await mkdir(config.downloadsDir, { recursive: true });
  await mkdir(config.dataDir, { recursive: true });
  const file = join(config.dataDir, "satchel.sqlite");
  const db = await openDatabase(file);
  const readingDb = await openDatabaseForReading(file);
  assert.ok(readingDb);
  const errors: unknown[] = [];
  let arrivals = 0;
  const uploads = new UploadStore({
    config,
    newId: createContext(db, TEST_PERSON).newId,
    onArrived: () => {
      arrivals += 1;
    },
    onProblem: (error) => void errors.push(error),
  });
  t.after(async () => {
    await uploads.close();
    await readingDb.destroy();
    await db.destroy();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    assert.deepEqual(errors, [], "Nothing unexpected happened in a request.");
  });
  const ctx = { ...createContext(db, TEST_PERSON), now };
  const reading = { ...createContext(readingDb, TEST_PERSON), now };
  let wakes = 0;
  const app = createApp({
    config,
    reading,
    writing: ctx,
    signingSecret: config.signingSecret ?? "a secret of the tests, long enough",
    previews: createPreviewStore(ctx, {
      libraryRoot: config.libraryRoot,
      cacheDir: join(config.dataDir, "previews"),
      concurrency: 2,
      reading,
      ...(renderer ? { renderer } : {}),
    }),
    uploads,
    pages: await readBuiltPages(await writeTestPages(join(root, "pages"))),
    onQueued: () => {
      wakes += 1;
    },
    reportError: (_request, error) => void errors.push(error),
  });
  const send: TestApi["send"] = async (path, request = {}) => {
    const { method = "GET", headers = {}, body, address = "127.0.0.1" } = request;
    return app.request(
      `http://${API_HOST}/api/v1${path}`,
      { method, headers: { host: API_HOST, ...OWN_PAGE, ...headers }, ...(body ? { body } : {}) },
      { incoming: { socket: { remoteAddress: address } } },
    );
  };
  return {
    app,
    ctx,
    reading,
    config,
    errors,
    wakes: () => wakes,
    arrivals: () => arrivals,
    send,
    read: async (path, schema) => {
      const response = await send(path);
      const answer = await response.json();
      assert.equal(response.status, 200, JSON.stringify(answer));
      return schema.parse(answer);
    },
    post: (path, body = {}, method = "POST") =>
      send(path, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}

/** The error of an answer, which has to be one of the contract. */
export async function errorOf(response: Response) {
  return { status: response.status, ...errorSchema.parse(await response.json()).error };
}

/** Checks that a request was refused, and gives the message for a person. */
export async function assertRefused(
  response: Response,
  status: number,
  code: string,
  message?: RegExp,
): Promise<string> {
  const answer = errorSchema.parse(await response.json());
  assert.deepEqual([response.status, answer.error.code], [status, code], answer.error.message);
  assert.match(answer.error.message, /^[A-Z"].*\.$/, "It is a sentence.");
  if (message) assert.match(answer.error.message, message);
  return answer.error.message;
}
