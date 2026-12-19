import type { Hono } from "hono";

import {
  createPolicy,
  deletePolicy,
  editPolicy,
  foretellPolicy,
  getPolicy,
  listPolicies,
  makeDefaultPolicy,
} from "../../query/policies.ts";
import type { RouteOptions } from "../app.ts";
import {
  type Created,
  createPolicyRequestSchema,
  deletePolicyQuerySchema,
  editPolicyRequestSchema,
  foretellPolicyRequestSchema,
  noBodySchema,
  noQuerySchema,
  type Policies,
  type PolicyDetailsView,
  type PolicyEffectView,
} from "../contract.ts";
import { readBody, readEdit, readId, readQuery } from "../requests.ts";

export function addPolicyRoutes(api: Hono, { reading, writing }: RouteOptions): void {
  api.get("/policies", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json({ items: await listPolicies(reading) } satisfies Policies);
  });

  api.get("/policies/:id", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json((await getPolicy(reading, readId(c))) satisfies PolicyDetailsView);
  });

  api.post("/policies", async (c) => {
    const id = await createPolicy(writing, await readEdit(c, createPolicyRequestSchema));
    return c.json({ id } satisfies Created, 201);
  });

  // It changes nothing.
  api.post("/policies/foretold", async (c) => {
    const conditions = await readBody(c, foretellPolicyRequestSchema);
    return c.json((await foretellPolicy(reading, conditions)) satisfies PolicyEffectView);
  });

  api.put("/policies/:id", async (c) => {
    const id = readId(c);
    await editPolicy(writing, { id, ...(await readEdit(c, editPolicyRequestSchema)) });
    return c.body(null, 204);
  });

  api.delete("/policies/:id", async (c) => {
    const id = readId(c);
    const { revision } = readQuery(c, deletePolicyQuerySchema);
    await deletePolicy(writing, id, revision);
    return c.body(null, 204);
  });

  api.post("/policies/:id/default", async (c) => {
    const id = readId(c);
    await readBody(c, noBodySchema);
    await makeDefaultPolicy(writing, id);
    return c.body(null, 204);
  });
}
