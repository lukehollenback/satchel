import type { Page } from "playwright-core";

/** The requests that changed something, with what they say. */
export function watchChanges(page: Page): readonly unknown[] {
  const changes: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") changes.push(request.postDataJSON());
    if (request.method() === "DELETE") changes.push("removed");
  });
  return changes;
}
