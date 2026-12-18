import type { Hono } from "hono";

import { loginRequestSchema, noBodySchema, noQuerySchema, type SessionView } from "../contract.ts";
import { readBody, readQuery } from "../requests.ts";
import type { Sessions } from "../sessions.ts";

export function addSessionRoutes(api: Hono, sessions: Sessions): void {
  // Like every route but the login, it answers 401 when a person has to log in first.
  api.get("/session", (c) => {
    readQuery(c, noQuerySchema);
    return c.json({ hasPassword: sessions.hasPassword } satisfies SessionView);
  });

  api.post("/login", async (c) => {
    const { password } = await readBody(c, loginRequestSchema);
    await sessions.logIn(c, password);
    return c.body(null, 204);
  });

  api.post("/logout", async (c) => {
    await readBody(c, noBodySchema);
    sessions.logOut(c);
    return c.body(null, 204);
  });
}
