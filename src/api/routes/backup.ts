import type { Hono } from "hono";

import { foretellRestore, requestRestore } from "../../backup/restore.ts";
import { readExport, requestExport } from "../../query/sidecar-exports.ts";
import type { RouteOptions } from "../app.ts";
import {
  exportRequestSchema,
  type ForetoldRestores,
  foretellRestoreRequestSchema,
  noQuerySchema,
  type Restores,
  restoreRequestSchema,
  type SidecarExportView,
} from "../contract.ts";
import { readBody, readQuery } from "../requests.ts";

/** Sidecars as a backup (spec §6.5). */
export function addBackupRoutes(api: Hono, options: RouteOptions): void {
  const { config, reading, writing, onQueued } = options;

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

  api.post("/restore/foretold", async (c) => {
    const { packIds } = await readBody(c, foretellRestoreRequestSchema);
    const packs = [];
    for (const id of packIds) packs.push(await foretellRestore(writing, config, id));
    return c.json({ packs } satisfies ForetoldRestores);
  });

  api.post("/restore", async (c) => {
    const { packs } = await readBody(c, restoreRequestSchema);
    const requested = await requestRestore(writing, config, packs);
    if (requested.queued > 0) onQueued();
    return c.json(requested satisfies Restores, 202);
  });
}
