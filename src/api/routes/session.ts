import type { Hono } from "hono";

import type { Config } from "../../config.ts";
import {
  loginRequestSchema,
  MAX_BODY_BYTES,
  MAX_UPLOAD_FILES,
  noBodySchema,
  noQuerySchema,
  type SessionView,
} from "../contract.ts";
import { readBody, readQuery } from "../requests.ts";
import type { Sessions } from "../sessions.ts";

export function addSessionRoutes(
  api: Hono,
  sessions: Sessions,
  { extractMaxBytes }: Pick<Config, "extractMaxBytes">,
): void {
  // Like every route but the login, it answers 401 when a person has to log in first.
  api.get("/session", (c) => {
    readQuery(c, noQuerySchema);
    const uploadLimits = {
      bytes: extractMaxBytes,
      files: MAX_UPLOAD_FILES,
      listBytes: MAX_BODY_BYTES,
    };
    return c.json({ hasPassword: sessions.hasPassword, uploadLimits } satisfies SessionView);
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
