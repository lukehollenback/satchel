import type { Hono } from "hono";

import { findTools } from "../../tools.ts";
import type { RouteOptions } from "../app.ts";
import { noQuerySchema, type Settings } from "../contract.ts";
import { readQuery } from "../requests.ts";

export function addSettingsRoutes(api: Hono, { config }: RouteOptions): void {
  api.get("/settings", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json({
      libraryRoot: config.libraryRoot,
      downloadsDir: config.downloadsDir,
      dataDir: config.dataDir,
      publicBaseUrl: config.publicBaseUrl,
      hasPassword: config.uiPassword !== null,
      tools: await findTools(config),
    } satisfies Settings);
  });
}
