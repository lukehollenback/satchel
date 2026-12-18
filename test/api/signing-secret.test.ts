import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";

import { ensureSigningSecret } from "../../src/api/signing-secret.ts";

async function openFolder(t: TestContext): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "satchel-secret-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test("a secret is made once, kept, and only its owner can read it", async (t) => {
  const [folder, other] = [await openFolder(t), await openFolder(t)];
  const secret = await ensureSigningSecret(folder);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(await ensureSigningSecret(folder), secret);
  assert.notEqual(await ensureSigningSecret(other), secret);
  if (process.platform === "win32") return;
  assert.equal((await stat(join(folder, "signing-secret"))).mode & 0o777, 0o600);
});

test("a damaged secret is neither used nor replaced", async (t) => {
  const folder = await openFolder(t);
  for (const content of ["", "abc", "0".repeat(63)]) {
    await writeFile(join(folder, "signing-secret"), content);
    await assert.rejects(ensureSigningSecret(folder), /signing-secret.*Delete it/);
    assert.equal(await readFile(join(folder, "signing-secret"), "utf8"), content);
  }
});
