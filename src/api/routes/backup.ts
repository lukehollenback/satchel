import { Readable } from "node:stream";

import type { Hono } from "hono";

import { foretellRestore, requestRestore } from "../../backup/restore.ts";
import { zipSidecars } from "../../backup/zip-sidecars.ts";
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
import { RequestFailure } from "../failures.ts";
import { readBody, readQuery } from "../requests.ts";
import { contentDisposition } from "../send-file.ts";

/** Sidecars as a backup (spec §6.5). */
export function addBackupRoutes(api: Hono, options: RouteOptions): void {
  const { config, reading, writing, onQueued } = options;

  api.get("/export/sidecars", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json((await readExport(reading)) satisfies SidecarExportView);
  });

  api.get("/export/sidecars/download", async (c) => {
    readQuery(c, noQuerySchema);
    const zip = await zipSidecars(reading, config.downloadsDir);
    if (zip === null) throw new RequestFailure(404, "not_found", "There is no sidecar yet.");
    const day = reading.now().toISOString().slice(0, 10);
    return new Response(Readable.toWeb(zip) as ReadableStream<Uint8Array>, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": contentDisposition("attachment", `satchel-sidecars-${day}.zip`),
      },
    });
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
