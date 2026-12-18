import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { isNotFound } from "../library-files.ts";

const FILE_NAME = "signing-secret";
const SECRET = /^[0-9a-f]{64}$/;

/**
 * The secret that Satchel made for itself, made now if there is none (spec §2.2). Only its own
 * user can read it. The caller holds the library lock, so no other process makes one meanwhile.
 */
export async function ensureSigningSecret(dataDir: string): Promise<string> {
  const path = join(dataDir, FILE_NAME);
  try {
    const secret = (await readFile(path, "utf8")).trim();
    if (SECRET.test(secret)) return secret;
  } catch (error) {
    if (!isNotFound(error)) throw error;
    const secret = randomBytes(32).toString("hex");
    await writeFile(path, `${secret}\n`, { flag: "wx", mode: 0o600, flush: true });
    return secret;
  }
  throw new Error(
    `The file "${path}" does not hold a signing secret. Delete it, and Satchel makes a new one at the next start. Everybody then has to log in again.`,
  );
}
