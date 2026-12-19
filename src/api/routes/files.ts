import { readFile } from "node:fs/promises";

import type { Hono } from "hono";

import { findFileByPath, getFile } from "../../query/pack-files.ts";
import type { RouteOptions } from "../app.ts";
import {
  capturedPreviewQuerySchema,
  noQuerySchema,
  packFilePathSchema,
  previewQuerySchema,
} from "../contract.ts";
import { RequestFailure } from "../failures.ts";
import { mediaTypeOf, PNG_TYPE } from "../guard.ts";
import { check, readId, readQuery } from "../requests.ts";
import { isKnown, PACK_CONTENT_HEADERS, sendFile } from "../send-file.ts";

export function addFileRoutes(api: Hono, { config, reading, previews }: RouteOptions): void {
  api.get("/files/:id/content", async (c) => {
    readQuery(c, noQuerySchema);
    return sendFile(c, config.libraryRoot, await getFile(reading, readId(c)));
  });

  api.get("/packs/:id/files/:path{.+}", async (c) => {
    readQuery(c, noQuerySchema);
    const path = check(packFilePathSchema, c.req.param("path"), "path");
    return sendFile(c, config.libraryRoot, await findFileByPath(reading, readId(c), path));
  });

  api.get("/assets/:id/preview", async (c) => {
    const id = readId(c);
    const { size } = readQuery(c, previewQuerySchema);
    const preview = await previews.get(id, size, c.req.raw.signal);
    if ("failed" in preview) throw new RequestFailure(404, "no_preview", preview.failed);
    const headers = {
      ...PACK_CONTENT_HEADERS,
      "Content-Type": "image/webp",
      ETag: preview.etag,
    };
    if (isKnown(c, preview.etag)) return new Response(null, { status: 304, headers });
    return new Response(await readFile(preview.path), { headers });
  });

  api.put("/assets/:id/preview", async (c) => {
    const assetId = readId(c);
    const { revision } = readQuery(c, capturedPreviewQuerySchema);
    if (mediaTypeOf(c.req.header("content-type")) !== PNG_TYPE) {
      throw new RequestFailure(415, "unsupported_type", "The preview has to be a PNG.");
    }
    await previews.putCaptured({ assetId, revision }, Buffer.from(await c.req.arrayBuffer()));
    return c.body(null, 204);
  });
}
