import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";

import type { Context } from "../../src/context.ts";
import { dismissInboxItem, type InboxItem, listInbox, readNotices } from "../../src/query/inbox.ts";
import { requestSidecar } from "../../src/query/sidecars.ts";
import { writeZip } from "../support/archives.ts";
import {
  archiveRows,
  type ImportLibrary,
  runJobs,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

type Claimed = Extract<InboxItem, { type: "sidecar-claims" }>;

async function claimed(ctx: Context): Promise<Claimed | null> {
  const found = (await listInbox(ctx)).filter((item) => item.type === "sidecar-claims");
  assert.ok(found.length <= 1, "All packs are one notice.");
  return found[0] ?? null;
}

const namesIn = async (ctx: Context) => (await claimed(ctx))?.packs.map((pack) => pack.name) ?? [];

const REVIEWED = { status: "reviewed" };

async function addPack(lib: ImportLibrary, name: string, pack: Record<string, unknown> | null) {
  await writeZip(await lib.inDownloads(`${name}.zip`), { "oak.dat": name });
  if (pack) await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, ...pack }));
}

test("AC-S22 packs whose sidecars claimed what only a person can say are one notice", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await addPack(lib, "Forest", REVIEWED);
    await addPack(lib, "Castle", { status: "analyzed" });
    await addPack(lib, "Cave", null);
    await scanAndImport(lib);
    const one = (await claimed(ctx)) ?? assert.fail();
    const [forest] = one.packs;
    assert.deepEqual(
      [one.about, one.subject, one.packs, one.canDismiss],
      ["pack", { id: forest?.id, name: "Forest", assetKind: null }, [forest], true],
    );
    assert.equal((await readNotices(ctx)).ofPack(forest?.id ?? "").at(0)?.type, "choose-license");

    // A late sidecar is trusted no more than one that was there from the start.
    await writeSidecar(lib, "Cave.zip", sidecarJson({ name: "Cave", ...REVIEWED }));
    await scanAndImport(lib);
    const both = (await claimed(ctx)) ?? assert.fail();
    assert.deepEqual(
      [both.subject, both.packs.map((pack) => pack.name), both.key],
      [null, ["Cave", "Forest"], one.key],
    );
    assert.ok(both.fingerprint > one.fingerprint);

    // The next sidecar claims nothing, so there is nothing left to trust.
    await writeSidecar(lib, "Forest.zip", sidecarJson({ name: "Forest" }));
    await scanAndImport(lib);
    const { id = "" } = (await archiveRows(ctx)).find((row) => row.path === "Forest.zip") ?? {};
    await requestSidecar(ctx, id);
    await runJobs(lib);
    assert.deepEqual(await namesIn(ctx), ["Cave"]);
  }));

test("AC-S22 a dismissed notice about claims stays away until another sidecar makes some", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await addPack(lib, "Forest", REVIEWED);
    await addPack(lib, "Cave", REVIEWED);
    await scanAndImport(lib);
    const seen = (await claimed(ctx)) ?? assert.fail();
    await dismissInboxItem(ctx, seen.key, seen.fingerprint);
    assert.equal(await claimed(ctx), null);
    await rm(await lib.inDownloads("Cave.zip.satchel.json"));
    await scanAndImport(lib);
    assert.equal(await claimed(ctx), null, "Less is left than was dismissed.");
    await addPack(lib, "Castle", REVIEWED);
    await scanAndImport(lib);
    assert.deepEqual(await namesIn(ctx), ["Castle", "Forest"], "The one without a file is gone.");
  }));

test("AC-U189 the page of a pack lists only that pack in the notice about claims", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (const name of ["Forest", "Cave"]) await addPack(lib, name, REVIEWED);
    await scanAndImport(lib);
    const whole = (await claimed(ctx)) ?? assert.fail();
    assert.equal(whole.packCount, 2);
    const { ofPack } = await readNotices(ctx);
    for (const pack of whole.packs) {
      const shown = ofPack(pack.id).find((item) => item.type === "sidecar-claims");
      assert.deepEqual(shown, { ...whole, packs: [pack] });
    }
  }));
