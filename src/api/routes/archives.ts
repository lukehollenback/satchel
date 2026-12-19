import type { Hono } from "hono";

import type { Context } from "../../context.ts";
import { releaseHeldArchive } from "../../import/import-archive.ts";
import {
  countWaitingJobs,
  getLibraryVersion,
  listFailedRestores,
  listRecentImports,
  listRunningJobs,
} from "../../query/activity.ts";
import {
  type ArchiveKind,
  type ArchiveRow,
  type ArchiveState,
  listArchives,
  retryFailedArchive,
} from "../../query/archives.ts";
import { decideAtInboxItem, listInbox } from "../../query/inbox.ts";
import { listPackNames } from "../../query/packs.ts";
import { requestSidecar } from "../../query/sidecars.ts";
import type { RouteOptions } from "../app.ts";
import { type Activity, type Archives, decideRequestSchema, noQuerySchema } from "../contract.ts";
import { readBody, readId, readQuery } from "../requests.ts";

const IMPORTS_SHOWN = 50;

export function addArchiveRoutes(api: Hono, options: RouteOptions): void {
  const { reading, writing, onQueued } = options;

  api.get("/archives", async (c) => {
    readQuery(c, noQuerySchema);
    const rows = await listArchives(reading);
    const names = await listPackNames(
      reading,
      rows.flatMap((row) => row.possible_update_of ?? []),
    );
    return c.json({ items: rows.map((row) => toView(row, names)) } satisfies Archives);
  });

  const decisions: Readonly<Record<string, (ctx: Context, id: string) => Promise<void>>> = {
    import: (ctx, id) => releaseHeldArchive(ctx, id, "import"),
    ignore: (ctx, id) => releaseHeldArchive(ctx, id, "ignore"),
    retry: retryFailedArchive,
    "apply-sidecar": requestSidecar,
  };
  for (const [name, decide] of Object.entries(decisions)) {
    api.post(`/archives/:id/${name}`, async (c) => {
      const id = readId(c);
      const { item } = await readBody(c, decideRequestSchema);
      if (item) await decideAtInboxItem(writing, id, item, (tx) => decide(tx, id));
      else await decide(writing, id);
      onQueued();
      return c.body(null, 204);
    });
  }

  api.get("/activity", async (c) => {
    readQuery(c, noQuerySchema);
    // Read first, so a change in between is told again and never missed.
    const libraryVersion = await getLibraryVersion(reading);
    return c.json({
      libraryVersion,
      inbox: (await listInbox(reading)).length,
      running: await listRunningJobs(reading),
      waiting: await countWaitingJobs(reading),
      imports: await listRecentImports(reading, IMPORTS_SHOWN),
      failedRestores: await listFailedRestores(reading, IMPORTS_SHOWN),
    } satisfies Activity);
  });
}

function toView(
  row: ArchiveRow,
  packNames: ReadonlyMap<string, string>,
): Archives["items"][number] {
  const updated = row.possible_update_of;
  return {
    id: row.id,
    path: row.path,
    kind: row.kind as ArchiveKind,
    size: row.size,
    state: row.state as ArchiveState,
    error: row.error,
    firstSeenAt: row.first_seen_at,
    packId: row.pack_id,
    possibleUpdateOf: updated === null ? null : { id: updated, name: packNames.get(updated) ?? "" },
    sidecar:
      row.sidecar_path === null
        ? null
        : {
            path: row.sidecar_path,
            isPending: row.sidecar_pending === 1,
            error: row.sidecar_error,
          },
  };
}
