import type { Hono } from "hono";

import type { RouteOptions } from "../app.ts";
import {
  noBodySchema,
  noQuerySchema,
  type OpenedUploadView,
  openUploadRequestSchema,
  type UploadedFileView,
  uploadFileQuerySchema,
} from "../contract.ts";
import { RequestFailure } from "../failures.ts";
import { BYTES_TYPE, mediaTypeOf } from "../guard.ts";
import { readBody, readId, readQuery } from "../requests.ts";

const FILE_ROUTE = /\/uploads\/[^/]+\/files$/;

/**
 * Whether a request sends a file. The store counts the bytes of one and ends it when nothing comes,
 * so it may be larger and take longer than other requests.
 */
export function isFileOfUpload({
  method,
  path,
}: {
  readonly method: string;
  readonly path: string;
}): boolean {
  return method === "PUT" && FILE_ROUTE.test(path);
}

export function addUploadRoutes(api: Hono, { uploads }: RouteOptions): void {
  api.post("/uploads", async (c) => {
    const { files } = await readBody(c, openUploadRequestSchema);
    return c.json((await uploads.open(files)) satisfies OpenedUploadView, 201);
  });

  api.put("/uploads/:id/files", async (c) => {
    const id = readId(c);
    const { path } = readQuery(c, uploadFileQuerySchema);
    if (mediaTypeOf(c.req.header("content-type")) !== BYTES_TYPE) {
      throw new RequestFailure(415, "unsupported_type", `A file has to be sent as ${BYTES_TYPE}.`);
    }
    const length = c.req.header("content-length");
    await uploads.receive(id, path, c.req.raw.body, length === undefined ? length : Number(length));
    return c.body(null, 204);
  });

  api.get("/uploads/:id/files", async (c) => {
    const { path } = readQuery(c, uploadFileQuerySchema);
    const state = await uploads.check(readId(c), path);
    return c.json({ state } satisfies UploadedFileView);
  });

  api.post("/uploads/:id/commit", async (c) => {
    const id = readId(c);
    await readBody(c, noBodySchema);
    await uploads.commit(id);
    return c.body(null, 204);
  });

  api.delete("/uploads/:id", async (c) => {
    readQuery(c, noQuerySchema);
    const id = readId(c);
    await readBody(c, noBodySchema);
    await uploads.drop(id);
    return c.body(null, 204);
  });
}
