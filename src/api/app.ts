import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import type { Config } from "../config.ts";
import type { Context } from "../context.ts";
import type { PreviewStore } from "../previews/preview-store.ts";
import type { UploadStore } from "../uploads/upload-store.ts";
import { type ApiError, MAX_BODY_BYTES } from "./contract.ts";
import { RequestFailure, toFailure } from "./failures.ts";
import { createGuard } from "./guard.ts";
import { addPageRoutes, PAGE_HEADERS, type Pages } from "./pages.ts";
import { addArchiveRoutes } from "./routes/archives.ts";
import { addBackupRoutes } from "./routes/backup.ts";
import { addEditRoutes } from "./routes/edits.ts";
import { addFileRoutes } from "./routes/files.ts";
import { addInboxRoutes } from "./routes/inbox.ts";
import { addLibraryRoutes } from "./routes/library.ts";
import { addLicenseRoutes } from "./routes/licenses.ts";
import { addPackRoutes } from "./routes/packs.ts";
import { addPolicyRoutes } from "./routes/policies.ts";
import { addSessionRoutes } from "./routes/session.ts";
import { addSettingsRoutes } from "./routes/settings.ts";
import { addUploadRoutes, isFileOfUpload } from "./routes/uploads.ts";
import { Sessions } from "./sessions.ts";

const API = "/api/v1";
/** No other site may show an answer, and no browser may take it for another type than it says. */
const ANSWER_HEADERS = {
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

export interface ApiOptions {
  readonly config: Config;
  /** For requests that only read. It has a connection of its own, so no import holds them up. */
  readonly reading: Context;
  /** For requests that change something. Its actor is the person at the page. */
  readonly writing: Context;
  readonly signingSecret: string;
  readonly previews: PreviewStore;
  readonly uploads: UploadStore;
  /** The built pages for the browser. */
  readonly pages: Pages;
  /** Called after work was queued. */
  readonly onQueued: () => void;
  /** Told of every error that nobody expected, because the answer does not say what it was. */
  readonly reportError: (request: string, error: unknown) => void;
}

/** What each group of routes needs. */
export type RouteOptions = Omit<ApiOptions, "reportError" | "signingSecret" | "pages">;

/** Everything that the server answers (spec §2.4 and §11). The contract says in which form. */
export function createApp(options: ApiOptions): Hono {
  const { config, writing, reportError } = options;
  const sessions = new Sessions({
    password: config.uiPassword,
    signingSecret: options.signingSecret,
    publicBaseUrl: config.publicBaseUrl,
    now: writing.now,
  });
  const app = new Hono();

  app.use(async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(ANSWER_HEADERS)) c.res.headers.set(name, value);
    for (const [name, value] of Object.entries(PAGE_HEADERS)) {
      // A file out of a pack has a policy of its own, which forbids more.
      if (!c.res.headers.has(name)) c.res.headers.set(name, value);
    }
    if (!c.res.headers.has("Cache-Control")) c.res.headers.set("Cache-Control", "no-store");
  });
  app.use(createGuard(config.publicBaseUrl, API));
  app.use(`${API}/*`, async (c, next) => {
    if (c.req.path !== `${API}/login`) await sessions.assertLoggedIn(c);
    await next();
  });
  const limitBody = bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: () => {
      throw new RequestFailure(413, "too_large", "The request has more than 2 MiB.");
    },
  });
  app.use((c, next) => (isFileOfUpload(c.req) ? next() : limitBody(c, next)));

  const api = app.basePath(API);
  addSessionRoutes(api, sessions, config);
  addLibraryRoutes(api, options);
  addEditRoutes(api, options);
  addFileRoutes(api, options);
  addLicenseRoutes(api, options);
  addPolicyRoutes(api, options);
  addPackRoutes(api, options);
  addInboxRoutes(api, options);
  addArchiveRoutes(api, options);
  addSettingsRoutes(api, options);
  addBackupRoutes(api, options);
  addUploadRoutes(api, options);
  addPageRoutes(app, options.pages);

  app.notFound(() => {
    throw new RequestFailure(404, "not_found", "There is nothing at this address.");
  });
  app.onError((error, c) => {
    const failure = toFailure(error);
    if (failure) {
      if (failure.status === 500) reportError(`${c.req.method} ${c.req.path}`, error);
      const { status, code, message, details, headers } = failure;
      const answer = { code, message, ...details };
      return c.json({ error: answer } satisfies ApiError, status, headers);
    }
    // Nobody waits for this answer any more, and what stopped was asked to.
    if (!c.req.raw.signal.aborted) reportError(`${c.req.method} ${c.req.path}`, error);
    const message = "Something went wrong in Satchel. Its log says more.";
    return c.json({ error: { code: "internal", message } } satisfies ApiError, 500);
  });
  return app;
}

/** Answers what is not enough of a request for the app, as one with a `Host` that is no host. */
export function answerMalformed(): Response {
  const message = "The address or the host of the request is not valid.";
  return Response.json({ error: { code: "bad_request", message } } satisfies ApiError, {
    status: 400,
    headers: { ...ANSWER_HEADERS, ...PAGE_HEADERS, "Cache-Control": "no-store" },
  });
}
