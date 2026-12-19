import type { Hono } from "hono";

import { readExport, requestExport } from "../../query/sidecar-exports.ts";
import type { RouteOptions } from "../app.ts";
import { exportRequestSchema, noQuerySchema, type SidecarExportView } from "../contract.ts";
import { readBody, readQuery } from "../requests.ts";

/** Sidecars as a backup (spec §6.5). */
export function addBackupRoutes(api: Hono, options: RouteOptions): void {
  const { reading, writing, onQueued } = options;

  api.get("/export/sidecars", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json((await readExport(reading)) satisfies SidecarExportView);
  });

  api.post("/export/sidecars", async (c) => {
    const { packIds } = await readBody(c, exportRequestSchema);
    await requestExport(writing, packIds);
    onQueued();
    return c.body(null, 202);
  });
}
