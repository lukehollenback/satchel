import type { Hono } from "hono";

import { savePackEntitlement } from "../../query/entitlements.ts";
import type { RouteOptions } from "../app.ts";
import { saveEntitlementRequestSchema } from "../contract.ts";
import { readBody, readId } from "../requests.ts";

/** What a person decides about packs, apart from their licenses. */
export function addPackRoutes(api: Hono, { writing }: RouteOptions): void {
  api.put("/packs/:id/entitlement", async (c) => {
    const packId = readId(c);
    const edit = await readBody(c, saveEntitlementRequestSchema);
    await savePackEntitlement(writing, { packId, ...edit });
    return c.body(null, 204);
  });
}
