import type { Hono } from "hono";

import { savePackEntitlement } from "../../query/entitlements.ts";
import { reviewPacks, sendPacksBack } from "../../query/reviews.ts";
import type { RouteOptions } from "../app.ts";
import {
  type ChangedPacksView,
  packsRequestSchema,
  type ReviewedPacksView,
  reviewRequestSchema,
  saveEntitlementRequestSchema,
} from "../contract.ts";
import { readBody, readEdit, readId } from "../requests.ts";

/** What a person decides about packs, apart from their licenses. */
export function addPackRoutes(api: Hono, { writing }: RouteOptions): void {
  api.put("/packs/:id/entitlement", async (c) => {
    const packId = readId(c);
    const edit = await readEdit(c, saveEntitlementRequestSchema);
    await savePackEntitlement(writing, { packId, ...edit });
    return c.body(null, 204);
  });

  api.post("/packs/reviewed", async (c) => {
    const { packs } = await readBody(c, reviewRequestSchema);
    return c.json((await reviewPacks(writing, packs)) satisfies ReviewedPacksView);
  });

  // The name of the status that their assets have again, so agents are offered them (AC-R4).
  api.post("/packs/imported", async (c) => {
    const { packIds } = await readBody(c, packsRequestSchema);
    return c.json((await sendPacksBack(writing, packIds)) satisfies ChangedPacksView);
  });
}
