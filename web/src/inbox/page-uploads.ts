import { sendJson } from "../api.ts";
import { sendFile } from "./send-file.ts";
import { createUploads } from "./uploads.ts";

/** The uploads of this page of the browser. They go on while other pages of Satchel are shown. */
export const uploads = createUploads({
  open: (files) => sendJson("POST", "/uploads", { files }),
  send: (id, { path, data }, options) =>
    sendFile(`/uploads/${id}/files?${new URLSearchParams({ path })}`, data, options),
  commit: (id) => sendJson("POST", `/uploads/${id}/commit`, {}),
  // It is sent when the page closes, too.
  drop: (id) => sendJson("DELETE", `/uploads/${id}`, {}, { keepalive: true }),
});

/** Lets the browser ask in its own words whether to leave. */
const ask = (event: Event): void => event.preventDefault();

uploads.subscribe(() => {
  // Only while it is needed, because some browsers load a page with such a listener anew on back.
  if (uploads.hasUnfinished()) addEventListener("beforeunload", ask);
  else removeEventListener("beforeunload", ask);
});

// Comes after the person agreed to leave (AC-U83).
addEventListener("pagehide", () => void uploads.cancelAll());
