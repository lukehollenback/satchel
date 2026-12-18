import type { Hono } from "hono";

import { dismissInboxItem, listInbox } from "../../query/inbox.ts";
import type { RouteOptions } from "../app.ts";
import { dismissRequestSchema, type Inbox, noQuerySchema } from "../contract.ts";
import { readBody, readQuery } from "../requests.ts";

export function addInboxRoutes(api: Hono, { reading, writing }: RouteOptions): void {
  api.get("/inbox", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json({ items: await listInbox(reading) } satisfies Inbox);
  });

  api.post("/inbox/dismissals", async (c) => {
    const { key, fingerprint } = await readBody(c, dismissRequestSchema);
    await dismissInboxItem(writing, key, fingerprint);
    return c.body(null, 204);
  });
}
