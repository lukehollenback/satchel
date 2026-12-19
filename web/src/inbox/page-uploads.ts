import type { SessionView, UploadedFileView } from "../../../src/api/contract.ts";
import { readJson, sendJson } from "../api.ts";
import { sendFile } from "./send-file.ts";
import { createUploads } from "./uploads.ts";

/** Opening an upload only looks at names, so without an answer by then there is none. */
const ANSWER_MS = 60_000;
const DROP_MS = 10_000;
/** What was dropped waits for it, and the server checks the limits again. */
const LIMITS_MS = 10_000;

/** The uploads of this page of the browser. They go on while other pages of Satchel are shown. */
export const uploads = createUploads(
  {
    limits: async (signal) =>
      (await readJson<SessionView>("/session", undefined, signal, LIMITS_MS)).uploadLimits,
    open: (files) => sendJson("POST", "/uploads", { files }, { limitMs: ANSWER_MS }),
    send: (id, { path, data }, options) =>
      sendFile(`/uploads/${id}/files?${new URLSearchParams({ path })}`, data, options),
    check: (id, path, signal) =>
      readJson<UploadedFileView>(`/uploads/${id}/files`, new URLSearchParams({ path }), signal),
    commit: (id, signal) => sendJson("POST", `/uploads/${id}/commit`, {}, { signal }),
    // It is sent when the page closes, too. Logging out waits for it, so it may not take long.
    drop: (id) => sendJson("DELETE", `/uploads/${id}`, {}, { keepalive: true, limitMs: DROP_MS }),
  },
  {
    now: () => Date.now(),
    wait: (ms, work) => {
      const timer = setTimeout(work, ms);
      return () => clearTimeout(timer);
    },
  },
);

/** Lets the browser ask in its own words whether to leave. */
const ask = (event: Event): void => event.preventDefault();

uploads.subscribe(() => {
  // Only while it is needed, because some browsers load a page with such a listener anew on back.
  if (uploads.hasUnfinished()) addEventListener("beforeunload", ask);
  else removeEventListener("beforeunload", ask);
});

// Comes after the person agreed to leave (AC-U83).
addEventListener("pagehide", () => void uploads.cancelAll());
