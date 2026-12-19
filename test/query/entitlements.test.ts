import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { type EntitlementInput, savePackEntitlement } from "../../src/query/entitlements.ts";
import { createLicense } from "../../src/query/license-admin.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { requestSidecar } from "../../src/query/sidecars.ts";
import { writeZip } from "../support/archives.ts";
import { editPackShown } from "../support/edits.ts";
import {
  archiveRows,
  type ImportLibrary,
  packRows,
  runJobs,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { openTestLibrary } from "../support/library.ts";
import { addPack, licenseIdOf, propose } from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

async function withLibrary(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

/** Saves right after the page was opened. */
async function saveNow(
  ctx: Context,
  packId: string,
  entitlement: EntitlementInput | null,
): Promise<void> {
  const shown = (await getPack(ctx, packId)).entitlement;
  await savePackEntitlement(ctx, { packId, revision: shown?.revision ?? null, entitlement });
}

async function shownFor(ctx: Context, packId: string) {
  const { entitlement } = await getPack(ctx, packId);
  if (entitlement === null) return null;
  const { revision: _, licenseId, licenseName, ...values } = entitlement;
  assert.ok(licenseId && licenseName);
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null));
}

const countRows = async ({ db }: Context) => ({
  entitlements: (await db.selectFrom("entitlements").select("id").execute()).length,
  events: (
    await db.selectFrom("events").select("id").where("type", "=", "entitlement.changed").execute()
  ).length,
});

test("AC-L37 a person adds, changes and removes what was bought", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees");
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
    await saveNow(ctx, packId, { store: "Example Store", orderRef: "A-1", seats: 2, notes: "" });
    assert.deepEqual(await shownFor(ctx, packId), {
      store: "Example Store",
      orderRef: "A-1",
      seats: 2,
    });
    await saveNow(ctx, packId, { store: "Example Store", receipt: "r.pdf" });
    assert.deepEqual(await shownFor(ctx, packId), { store: "Example Store", receipt: "r.pdf" });
    const saved = await countRows(ctx);
    assert.deepEqual(saved, { entitlements: 1, events: 2 });
    await saveNow(ctx, packId, { store: "Example Store", receipt: "r.pdf" });
    assert.deepEqual(await countRows(ctx), saved, "The same again is no change.");

    await saveNow(ctx, packId, null);
    assert.equal(await shownFor(ctx, packId), null);
    const removed = await countRows(ctx);
    assert.deepEqual(removed, { entitlements: 0, events: 3 });
    await saveNow(ctx, packId, { store: "", notes: null });
    assert.deepEqual(await countRows(ctx), removed, "One without a word is none.");

    const events = await ctx.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "entitlement.changed")
      .execute();
    for (const event of events) {
      assert.deepEqual(
        [event.type, event.entity, event.entity_id, event.actor],
        ["entitlement.changed", "pack", packId, "tester"],
      );
    }
  }));

test("AC-L37 a purchase names the license that was bought, until a person says otherwise", () =>
  withLibrary(async (ctx) => {
    const [bought, next, other] = [
      await createLicense(ctx, { name: "Bought", terms: {} }),
      await createLicense(ctx, { name: "Next", terms: {} }),
      await createLicense(ctx, { name: "Other", terms: {} }),
    ];
    const packId = await addPack(ctx, "Trees");
    const show = async () => (await getPack(ctx, packId)).entitlement ?? assert.fail();
    const named = async () => {
      const { licenseId, licenseName, store } = await show();
      return [licenseId, licenseName, store];
    };
    await propose(ctx, packId, bought);
    await saveNow(ctx, packId, { store: "First" });
    assert.deepEqual(await named(), [bought, "Bought", "First"]);

    await editPackShown(ctx, packId, { licenseId: next });
    assert.deepEqual(await named(), [bought, "Bought", "First"]);
    await saveNow(ctx, packId, { store: "Second" });
    assert.deepEqual(await named(), [bought, "Bought", "Second"], "An edit does not move it.");
    await saveNow(ctx, packId, { store: "Second", licenseId: bought });
    assert.deepEqual(await named(), [bought, "Bought", "Second"]);

    const before = await countRows(ctx);
    await assert.rejects(saveNow(ctx, packId, { store: "Third", licenseId: other }), {
      name: "EditConflictError",
      message:
        "The pack has another license by now, so nothing was saved. Look at the purchase again.",
    });
    assert.deepEqual(await countRows(ctx), before);
    const { revision } = await show();
    await saveNow(ctx, packId, { store: "Second", licenseId: next });
    assert.deepEqual(await named(), [next, "Next", "Second"], "The person said so.");
    const entitlement = { store: "Second" };
    await assert.rejects(savePackEntitlement(ctx, { packId, revision, entitlement }), {
      name: "EditConflictError",
    });

    await saveNow(ctx, packId, null);
    await editPackShown(ctx, packId, { licenseId: other });
    await saveNow(ctx, packId, { store: "New" });
    assert.deepEqual(await named(), [other, "Other", "New"], "A new one is for what it has.");
  }));

test("AC-L37 a purchase is refused without a license, and when it is another one by now", () =>
  withLibrary(async (ctx) => {
    const packId = await addPack(ctx, "Trees");
    await assert.rejects(saveNow(ctx, packId, { store: "Example Store" }), {
      name: "InvalidInputError",
      message:
        "The pack has no license, so nothing was saved about its purchase. Choose its license first.",
    });
    await propose(ctx, packId, await licenseIdOf(ctx, "mit"));
    await saveNow(ctx, packId, { store: "First" });
    const { revision = assert.fail() } = (await getPack(ctx, packId)).entitlement ?? {};
    await saveNow(ctx, packId, { store: "Second" });
    for (const entitlement of [{ store: "Third" }, null]) {
      for (const old of [revision, null]) {
        await assert.rejects(savePackEntitlement(ctx, { packId, revision: old, entitlement }), {
          name: "EditConflictError",
          message:
            "The purchase changed since the page was opened, so nothing was saved. Look at it again.",
        });
      }
    }
    assert.deepEqual(await shownFor(ctx, packId), { store: "Second" });
    const unknown = { packId: "gone", revision: null, entitlement: null };
    await assert.rejects(savePackEntitlement(ctx, unknown), { name: "NotFoundError" });
    for (const actor of [IMPORTER, { source: "agent", name: "indexer" } as const]) {
      const other = withActor(ctx, actor);
      await assert.rejects(saveNow(other, packId, null), /Only a human can/);
    }
  }));

/** A pack that a sidecar gave a license and a purchase. */
function withBoughtPack(run: (lib: ImportLibrary, packId: string) => Promise<void>) {
  return withImportLibrary(async (lib) => {
    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak" });
    await sayBought(lib, "First");
    const [pack] = await packRows(lib.ctx);
    await run(lib, pack?.id ?? assert.fail());
  });
}

async function sayBought(lib: ImportLibrary, store: string): Promise<void> {
  const license = {
    name: "Example License",
    url: "https://example.com/license",
    state: "proposed",
  };
  await writeSidecar(lib, "pack.zip", sidecarJson({ license, entitlement: { store } }));
  await scanAndImport(lib);
  // A changed sidecar waits until a person asks for it.
  const [archive = assert.fail()] = await archiveRows(lib.ctx);
  if (archive.sidecar_pending === 0) return;
  await requestSidecar(lib.ctx, archive.id);
  await runJobs(lib);
  const [applied] = await archiveRows(lib.ctx);
  assert.deepEqual([applied?.sidecar_pending, applied?.sidecar_error], [0, null]);
}

test("AC-L37 a later sidecar changes only a purchase that no person decided about", () =>
  withBoughtPack(async (lib, packId) => {
    const { ctx } = lib;
    assert.deepEqual(await shownFor(ctx, packId), { store: "First" });
    await sayBought(lib, "Second");
    assert.deepEqual(await shownFor(ctx, packId), { store: "Second" });
    await saveNow(ctx, packId, { store: "Mine" });
    await sayBought(lib, "Third");
    assert.deepEqual(await shownFor(ctx, packId), { store: "Mine" });
  }));

test("AC-L37 a purchase that a person kept as it is belongs to the person", () =>
  withBoughtPack(async (lib, packId) => {
    await saveNow(lib.ctx, packId, { store: "First" });
    await sayBought(lib, "Second");
    assert.deepEqual(await shownFor(lib.ctx, packId), { store: "First" });
  }));

test("AC-L37 a purchase that a person removed is not brought back by a sidecar", () =>
  withBoughtPack(async (lib, packId) => {
    await saveNow(lib.ctx, packId, null);
    await sayBought(lib, "Second");
    assert.equal(await shownFor(lib.ctx, packId), null);
    assert.equal((await countRows(lib.ctx)).entitlements, 0);
  }));
