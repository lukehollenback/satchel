import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import { insertEvidence } from "../../src/query/assets.ts";
import {
  EditConflictError,
  InvalidInputError,
  NameTakenError,
  NotFoundError,
} from "../../src/query/errors.ts";
import {
  assignLicense,
  confirmLicense,
  createLicense,
  getLicense,
  type LicenseConfirmation,
  LicenseConflictError,
  listLicenses,
} from "../../src/query/license-admin.ts";
import { editLicense, type LicenseEdit } from "../../src/query/license-edit.ts";
import { ensureLicense } from "../../src/query/licenses.ts";
import { createStagedPack } from "../../src/query/packs.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { applySidecar } from "../../src/sidecar/apply.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { writeZip, type ZipEntries } from "../support/archives.ts";
import {
  archiveRows,
  assetRows,
  fileRows,
  type ImportLibrary,
  packRows,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { openTestLibrary } from "../support/library.ts";
import {
  addPack,
  confirmShown,
  editShown,
  insertCopy,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
  shownNow,
} from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

/** Every table that these actions may write, to show that one of them wrote nothing. */
async function contentOf({ db }: Context) {
  return {
    licenses: await db.selectFrom("licenses").selectAll().orderBy("id").execute(),
    terms: await db.selectFrom("license_terms").selectAll().orderBy("id").execute(),
    copies: await db.selectFrom("license_copies").selectAll().orderBy("id").execute(),
    packs: await db.selectFrom("packs").selectAll().orderBy("id").execute(),
    assets: await db.selectFrom("assets").selectAll().orderBy("id").execute(),
    provenance: await db.selectFrom("provenance").selectAll().orderBy("id").execute(),
    search: await db.selectFrom("asset_search").selectAll().orderBy("id").execute(),
    events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
  };
}

async function packOf({ db }: Context, id: string) {
  return db.selectFrom("packs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
}

/** The license of each asset of a pack by name, or null for one without its own. */
async function overridesOf({ db }: Context, packId: string) {
  const rows = await db.selectFrom("assets").selectAll().where("pack_id", "=", packId).execute();
  return Object.fromEntries(
    rows.map((row) => [row.name, row.license_id && [row.license_id, row.license_state]]),
  );
}

async function licenseOrigin({ db }: Context, entityId: string) {
  const row = await db
    .selectFrom("provenance")
    .select(["source", "actor"])
    .where("entity_id", "=", entityId)
    .where("field", "=", "license")
    .executeTakeFirst();
  return row && `${row.source}:${row.actor}`;
}

async function eventsOf({ db }: Context, type: string) {
  const rows = await db
    .selectFrom("events")
    .selectAll()
    .where("type", "=", type)
    .orderBy("id")
    .execute();
  return rows.map((row) => ({
    entity: row.entity,
    id: row.entity_id,
    actor: row.actor,
    payload: JSON.parse(row.payload ?? "null"),
  }));
}

async function termOf(ctx: Context, licenseId: string, key: string) {
  const { terms } = await getLicense(ctx, licenseId);
  const term = terms.find((candidate) => candidate.key === key);
  assert.ok(term);
  return { value: term.value, note: term.note, sourceText: term.sourceText };
}

test("AC-L4 only a person can create, edit, assign or confirm a license", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, mit);
    const request = await shownNow(ctx, mit, [packId]);
    const before = await contentOf(ctx);
    for (const actor of [{ source: "agent", name: "indexer" } as const, IMPORTER]) {
      const other = withActor(ctx, actor);
      const refused = { message: /^Only a human can .*, but the actor is (agent|importer):/ };
      await assert.rejects(createLicense(other, { name: "Example License" }), refused);
      await assert.rejects(
        editLicense(other, { ...request, terms: { ai_training: { value: "yes" } } }, PAGES_ALLOWED),
        refused,
      );
      await assert.rejects(assignLicense(other, [packId], mit, PAGES_ALLOWED), refused);
      await assert.rejects(confirmLicense(other, request), refused);
    }
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-L5 only the given packs are confirmed, with one event for each", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const ids: string[] = [];
    for (const name of ["One", "Two", "Three"]) {
      const id = await addPack(ctx, name);
      await propose(ctx, id, mit);
      ids.push(id);
    }
    const [one = "", two = "", three = ""] = ids;
    // A pack that is given twice is still one pack.
    assert.deepEqual(await confirmShown(ctx, mit, [one, three, one]), { confirmed: 2 });
    const states = await Promise.all(ids.map(async (id) => (await packOf(ctx, id)).license_state));
    assert.deepEqual(states, ["confirmed", "proposed", "confirmed"]);
    assert.equal(await licenseOrigin(ctx, two), "agent:indexer");

    const events = await eventsOf(ctx, "license.confirmed");
    const payload = { licenseId: mit, copyId: null, isPackLicense: true, assetOverrides: 0 };
    assert.deepEqual(events, [
      { entity: "pack", id: one, actor: "tester", payload },
      { entity: "pack", id: three, actor: "tester", payload },
    ]);
    assert.deepEqual(await confirmShown(ctx, mit, []), { confirmed: 0 });
  }));

test("AC-L5 a confirmation covers the same license on single assets, and no other license", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    const mixed = await addPack(ctx, "Mixed", ["Inherits", "Same", "Other"]);
    await propose(ctx, mixed, mit);
    await propose(ctx, mixed, mit, ["Same"]);
    await propose(ctx, mixed, cc0, ["Other"]);
    const onlyAssets = await addPack(ctx, "Only Assets", ["Font", "Wall"]);
    await propose(ctx, onlyAssets, cc0);
    await propose(ctx, onlyAssets, mit, ["Font"]);
    const untouched = await addPack(ctx, "Untouched", ["Same"]);
    await propose(ctx, untouched, mit, ["Same"]);

    assert.deepEqual(await confirmShown(ctx, mit, [mixed, onlyAssets]), { confirmed: 2 });
    assert.equal((await packOf(ctx, mixed)).license_state, "confirmed");
    assert.deepEqual(await overridesOf(ctx, mixed), {
      Inherits: null,
      Same: [mit, "confirmed"],
      Other: [cc0, "proposed"],
    });
    assert.equal((await packOf(ctx, onlyAssets)).license_state, "proposed");
    assert.deepEqual(await overridesOf(ctx, onlyAssets), { Font: [mit, "confirmed"], Wall: null });
    assert.deepEqual(await overridesOf(ctx, untouched), { Same: [mit, "proposed"] });
    const events = await eventsOf(ctx, "license.confirmed");
    assert.deepEqual(
      events.map(({ payload }) => [payload.isPackLicense, payload.assetOverrides]),
      [
        [true, 1],
        [false, 1],
      ],
    );

    const font = (await assetRows(ctx)).find((asset) => asset.name === "Font");
    assert.equal(await licenseOrigin(ctx, font?.id ?? ""), "human:tester");
    assert.equal(await licenseOrigin(ctx, onlyAssets), "agent:indexer");
  }));

test("confirming records the newest copy and the person", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    await propose(ctx, packId, mit);
    await propose(ctx, packId, mit, ["Oak"]);
    const newest = await insertCopy(ctx, mit, {
      text: "Two.",
      takenAt: "2026-05-01T00:00:00.000Z",
    });
    await insertCopy(ctx, mit, { text: "One.", takenAt: "2025-05-01T00:00:00.000Z" });
    const other = await licenseIdOf(ctx, "cc0-1.0");
    await insertCopy(ctx, other, { text: "Other.", takenAt: "2026-06-01T00:00:00.000Z" });

    await confirmShown(ctx, mit, [packId]);
    const pack = await packOf(ctx, packId);
    const oak = (await assetRows(ctx)).find((asset) => asset.name === "Oak");
    assert.deepEqual([pack.confirmed_copy_id, oak?.confirmed_copy_id], [newest, newest]);
    assert.equal(pack.updated_by, "human:tester");
    assert.equal(await licenseOrigin(ctx, packId), "human:tester");
    assert.equal(await licenseOrigin(ctx, oak?.id ?? ""), "human:tester");

    // The same again writes nothing, but a newer copy is recorded.
    const before = await contentOf(ctx);
    assert.deepEqual(await confirmShown(ctx, mit, [packId]), { confirmed: 0 });
    assert.deepEqual(await contentOf(ctx), before);
    const newer = await insertCopy(ctx, mit, {
      text: "Three.",
      takenAt: "2026-07-01T00:00:00.000Z",
    });
    assert.deepEqual(await confirmShown(ctx, mit, [packId]), { confirmed: 1 });
    assert.equal((await packOf(ctx, packId)).confirmed_copy_id, newer);
  }));

test("confirming again records the person when nobody was recorded", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest", ["Oak"]);
    await propose(ctx, packId, mit, "pack", "confirmed");
    await propose(ctx, packId, mit, ["Oak"], "confirmed");
    assert.deepEqual(await confirmShown(ctx, mit, [packId]), { confirmed: 1 });
    const [oak] = await assetRows(ctx);
    assert.equal(await licenseOrigin(ctx, packId), "human:tester");
    assert.equal(await licenseOrigin(ctx, oak?.id ?? ""), "human:tester");
  }));

/** Refuses the request, for a reason that matches, without any change. */
async function assertRefused(ctx: Context, request: LicenseConfirmation, reason: RegExp) {
  const before = await contentOf(ctx);
  await assert.rejects(confirmLicense(ctx, request), (error) => {
    assert.ok(error instanceof LicenseConflictError);
    assert.match(error.message, reason);
    assert.match(error.message, /nothing was confirmed/);
    return true;
  });
  assert.deepEqual(await contentOf(ctx), before);
}

test("AC-L18 a confirmation is refused when a pack changed its license meanwhile", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    const kept = await addPack(ctx, "Kept");
    const changed = await addPack(ctx, "Changed");
    const none = await addPack(ctx, "Never Had One");
    await propose(ctx, kept, mit);
    await propose(ctx, changed, mit);
    const request = await shownNow(ctx, mit, [kept, changed]);
    await assignLicense(ctx, [changed], cc0, PAGES_ALLOWED);
    await assertRefused(ctx, request, /^(?!.*"Kept").*"MIT License".*"Changed"/);
    const packs = request.packs.slice(0, 1).map(({ revision }) => ({ packId: none, revision }));
    await assertRefused(ctx, { ...request, packs }, /"Never Had One"/);

    const before = await contentOf(ctx);
    const nowhere = [...request.packs.slice(0, 1), { packId: "nowhere", revision: "" }];
    await assert.rejects(
      confirmLicense(ctx, { ...request, packs: nowhere }),
      new NotFoundError("pack", "nowhere"),
    );
    await assert.rejects(
      confirmLicense(ctx, { ...request, licenseId: "nothing" }),
      new NotFoundError("license", "nothing"),
    );
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-L18 a pack that lost the license is refused, also when some of its assets still have it", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const kept = await addPack(ctx, "Kept");
    const changed = await addPack(ctx, "Changed", ["Oak", "Elm"]);
    for (const id of [kept, changed]) await propose(ctx, id, mit);
    await propose(ctx, changed, mit, ["Oak"]);
    const request = await shownNow(ctx, mit, [kept, changed]);
    await assignLicense(ctx, [changed], await licenseIdOf(ctx, "cc0-1.0"), PAGES_ALLOWED);
    await assertRefused(ctx, request, /^(?!.*"Kept").*"Changed"/);
    // The page shows it differently now, and then the person can confirm the asset.
    assert.deepEqual(await confirmShown(ctx, mit, [kept, changed]), { confirmed: 2 });
  }));

test("AC-L18 a pack shown with the license on single assets is refused when it is the pack's now", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    await propose(ctx, packId, await licenseIdOf(ctx, "cc0-1.0"));
    await propose(ctx, packId, mit, ["Oak"]);
    const request = await shownNow(ctx, mit, [packId]);
    await assignLicense(ctx, [packId], mit, PAGES_ALLOWED);
    await assertRefused(ctx, request, /"Forest"/);
    // One pack that is given in two ways was shown in only one of them.
    const now = await shownNow(ctx, mit, [packId]);
    const twice = [...now.packs, ...request.packs];
    await assertRefused(ctx, { ...now, packs: twice }, /"Forest"/);
  }));

test("AC-L18 a pack is refused when other assets have the license now than were shown", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    const kept = await addPack(ctx, "Kept");
    await propose(ctx, kept, mit);
    for (const isPackLicense of [true, false]) {
      const name = `Forest ${isPackLicense}`;
      const packId = await addPack(ctx, name, ["Ash", "Elm", "Oak"]);
      await propose(ctx, packId, isPackLicense ? mit : cc0);
      await propose(ctx, packId, mit, ["Oak"]);
      const first = await shownNow(ctx, mit, [kept, packId]);
      await propose(ctx, packId, mit, ["Elm"]);
      await assertRefused(ctx, first, new RegExp(`^(?!.*"Kept").*"${name}"`));

      // As many assets as before have it, but not the same ones.
      const second = await shownNow(ctx, mit, [kept, packId]);
      await propose(ctx, packId, cc0, ["Elm"]);
      await propose(ctx, packId, mit, ["Ash"]);
      await assertRefused(ctx, second, new RegExp(`"${name}"`));
      await confirmShown(ctx, mit, [kept, packId]);
      const { Ash, Elm, Oak } = await overridesOf(ctx, packId);
      assert.deepEqual(
        [Ash, Elm, Oak],
        [
          [mit, "confirmed"],
          [cc0, "proposed"],
          [mit, "confirmed"],
        ],
      );
    }
  }));

test("AC-L18 a pack is refused when its evidence is not what was shown", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, mit);
    const request = await shownNow(ctx, mit, [packId]);
    const [file] = await fileRows(ctx);
    await insertEvidence(ctx, packId, [
      { kind: "license_file", fileId: file?.id ?? "", url: null },
    ]);
    await assertRefused(ctx, request, /"Forest"/);
  }));

test("AC-L18 the same request can be sent twice", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    await propose(ctx, packId, mit);
    await propose(ctx, packId, mit, ["Oak"]);
    const request = await shownNow(ctx, mit, [packId]);
    assert.deepEqual(await confirmLicense(ctx, request), { confirmed: 1 });
    assert.deepEqual(await confirmLicense(ctx, request), { confirmed: 0 });
  }));

test("AC-L22 a pack that is not imported yet is neither given a license nor confirmed", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const imported = await addPack(ctx, "Imported");
    await propose(ctx, imported, mit);
    const staged = await createStagedPack(ctx, "Still Importing", "archive");
    const isRefused = (error: unknown) => {
      assert.ok(error instanceof LicenseConflictError);
      assert.match(error.message, /^(?!.*"Imported").*not imported yet.*"Still Importing"/);
      return true;
    };
    const before = await contentOf(ctx);
    await assert.rejects(assignLicense(ctx, [imported, staged], mit, PAGES_ALLOWED), isRefused);
    assert.deepEqual(await contentOf(ctx), before);

    await propose(ctx, staged, mit);
    const proposed = await contentOf(ctx);
    const request = await shownNow(ctx, mit, [imported, staged]);
    await assert.rejects(confirmLicense(ctx, request), isRefused);
    assert.deepEqual(await contentOf(ctx), proposed);
  }));

test("AC-L5 more packs than fit in one statement are each given and confirmed once", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const ids = await inTransaction(ctx, async (tx) => {
      const added: string[] = [];
      for (let n = 0; n < 501; n += 1) added.push(await addPack(tx, `Pack ${n}`));
      return added;
    });
    const [first = ""] = ids;
    const left = await addPack(ctx, "Left");
    await propose(ctx, left, mit);
    // The second mention of the first pack is in the second batch.
    await assignLicense(ctx, [...ids, first], mit, PAGES_ALLOWED);
    assert.equal((await eventsOf(ctx, "license.assigned")).length, 501);
    await propose(ctx, first, mit, ["Oak"]);
    assert.deepEqual(await confirmShown(ctx, mit, [...ids, first]), { confirmed: 501 });
    const events = await eventsOf(ctx, "license.confirmed");
    assert.deepEqual(events.map((event) => event.id).sort(), [...ids].sort());
    const { uses, packs } = await getLicense(ctx, mit);
    assert.deepEqual(packs, { confirmed: 501, proposed: 1 });
    assert.deepEqual(
      uses.filter((use) => use.state === "proposed").map((use) => use.packId),
      [left],
    );
    const indexed = await ctx.db
      .selectFrom("asset_search")
      .select("pack_id")
      .where("license_state", "!=", "confirmed")
      .execute();
    assert.deepEqual(indexed, [{ pack_id: left }]);
  }));

test("AC-L18 a confirmation is refused when its license became a local copy meanwhile", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, mit);
    const request = await shownNow(ctx, mit, [packId]);
    await editShown(ctx, mit, { ai_training: { value: "no" } });
    await assertRefused(ctx, request, /"Forest"/);
  }));

test("AC-L18 a confirmation is refused when the license changed since the page was opened", () =>
  withContext(async (ctx) => {
    const { licenseId } = await ensureLicense(ctx, {
      name: "Example License",
      url: "https://example.com/license",
      terms: { commercial_use: { value: "yes", source_quote: "Use it." } },
    });
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, licenseId);
    const setTerm = (values: { note?: string; source_text?: string }) =>
      ctx.db
        .updateTable("license_terms")
        .set(values)
        .where("license_id", "=", licenseId)
        .where("term_key", "=", "commercial_use")
        .execute();
    const setLicense = (values: { name?: string; url?: string }) =>
      ctx.db.updateTable("licenses").set(values).where("id", "=", licenseId).execute();
    const takenAt = "2026-05-01T00:00:00.000Z";
    const changes: Record<string, () => Promise<unknown>> = {
      "a value": () => editShown(ctx, licenseId, { ai_training: { value: "no" } }),
      "a note": () => setTerm({ note: "With credit." }),
      "a source": () => setTerm({ source_text: "Use it with credit." }),
      "the name": () => setLicense({ name: "Example License 2" }),
      "the address": () => setLicense({ url: "https://example.com/license-2" }),
      "the first copy": () => insertCopy(ctx, licenseId, { text: "One.", takenAt }),
      "a copy of the same time": () => insertCopy(ctx, licenseId, { text: "Two.", takenAt }),
    };
    const revisions = new Set<string>();
    for (const [what, change] of Object.entries(changes)) {
      const request = await shownNow(ctx, licenseId, [packId]);
      revisions.add(request.revision);
      await change();
      await assertRefused(ctx, request, /"Example License( 2)?" changed since the page was opened/);
      assert.notEqual((await getLicense(ctx, licenseId)).revision, request.revision, what);
    }
    assert.equal(revisions.size, Object.keys(changes).length);
    assert.deepEqual(await confirmShown(ctx, licenseId, [packId]), { confirmed: 1 });
  }));

test("the revision of a license depends on nothing else than what its page shows about it", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    await insertCopy(ctx, mit, { text: "New.", takenAt: "2026-05-01T00:00:00.000Z" });
    const unused = await getLicense(ctx, mit);
    await propose(ctx, await addPack(ctx, "First"), mit);
    const { revision } = await getLicense(ctx, mit);
    // An edit takes the packs of a curated license along, so it matters whether there are any.
    assert.notEqual(revision, unused.revision);
    const local = await createLicense(ctx, { name: "Example License" });
    const own = await getLicense(ctx, local);
    await propose(ctx, await addPack(ctx, "Second"), local);
    assert.equal((await getLicense(ctx, local)).revision, own.revision);
    await insertCopy(ctx, mit, { text: "Old.", takenAt: "2025-05-01T00:00:00.000Z" });
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, mit);
    await confirmShown(ctx, mit, [packId]);
    const other = await licenseIdOf(ctx, "cc0-1.0");
    await insertCopy(ctx, other, { text: "Other.", takenAt: "2026-06-01T00:00:00.000Z" });
    assert.equal((await getLicense(ctx, mit)).revision, revision);
    const licenses = await listLicenses(ctx);
    assert.equal(licenses.find((license) => license.id === mit)?.revision, revision);
    assert.equal(new Set(licenses.map((license) => license.revision)).size, licenses.length);
    assert.equal(licenses.find((license) => license.id === local)?.revision, own.revision);
  }));

test("AC-L19 giving packs another license makes it proposed and leaves their assets alone", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    await insertCopy(ctx, mit, { text: "One.", takenAt: "2026-05-01T00:00:00.000Z" });
    const forest = await addPack(ctx, "Forest", ["Oak", "Elm"]);
    const plain = await addPack(ctx, "Plain");
    const other = await addPack(ctx, "Other");
    await propose(ctx, other, mit);
    await propose(ctx, forest, mit);
    await propose(ctx, forest, mit, ["Oak"]);
    await confirmShown(ctx, mit, [forest]);

    await assignLicense(ctx, [forest, plain], cc0, PAGES_ALLOWED);
    for (const id of [forest, plain]) {
      const pack = await packOf(ctx, id);
      assert.deepEqual(
        [pack.license_id, pack.license_state, pack.confirmed_copy_id],
        [cc0, "proposed", null],
      );
      assert.equal(await licenseOrigin(ctx, id), "human:tester");
    }
    assert.deepEqual(await overridesOf(ctx, forest), { Oak: [mit, "confirmed"], Elm: null });
    assert.equal((await packOf(ctx, other)).license_id, mit);
    assert.deepEqual(await eventsOf(ctx, "license.assigned"), [
      {
        entity: "pack",
        id: forest,
        actor: "tester",
        payload: { licenseId: cc0, previousLicenseId: mit, previousState: "confirmed" },
      },
      {
        entity: "pack",
        id: plain,
        actor: "tester",
        payload: { licenseId: cc0, previousLicenseId: null, previousState: "unknown" },
      },
    ]);

    const before = await contentOf(ctx);
    await assignLicense(ctx, [forest, plain], cc0, PAGES_ALLOWED);
    assert.deepEqual(await contentOf(ctx), before, "The same again writes nothing.");
    await assert.rejects(
      assignLicense(ctx, [other, "nowhere"], cc0, PAGES_ALLOWED),
      new NotFoundError("pack", "nowhere"),
    );
    await assert.rejects(
      assignLicense(ctx, [other], "nothing", PAGES_ALLOWED),
      new NotFoundError("license", "nothing"),
    );
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-L19 giving a pack its own license again drops a confirmation, and records a choice", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const confirmed = await addPack(ctx, "Confirmed");
    const proposed = await addPack(ctx, "Proposed");
    await propose(ctx, confirmed, mit);
    await propose(ctx, proposed, mit);
    await confirmShown(ctx, mit, [confirmed]);
    await assignLicense(ctx, [confirmed, proposed], mit, PAGES_ALLOWED);
    assert.equal((await packOf(ctx, confirmed)).license_state, "proposed");
    assert.equal(await licenseOrigin(ctx, proposed), "human:tester");
  }));

test("AC-L6 editing a curated license leaves it unchanged and moves its packs to a local copy", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    const old = await insertCopy(ctx, mit, { text: "One.", takenAt: "2025-05-01T00:00:00.000Z" });
    const confirmed = await addPack(ctx, "Confirmed", ["Oak", "Elm"]);
    await propose(ctx, confirmed, mit);
    await propose(ctx, confirmed, mit, ["Oak"]);
    await propose(ctx, confirmed, cc0, ["Elm"]);
    await confirmShown(ctx, mit, [confirmed]);
    await insertCopy(ctx, mit, { text: "Two.", takenAt: "2026-05-01T00:00:00.000Z" });
    const proposed = await addPack(ctx, "Proposed");
    await propose(ctx, proposed, mit);
    const before = await getLicense(ctx, mit);
    const licenseRow = (id: string) =>
      ctx.db.selectFrom("licenses").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const rowBefore = await licenseRow(mit);

    const local = await editShown(ctx, mit, {
      ai_training: { value: "no", note: "Asked the author." },
    });
    assert.notEqual(local, mit);
    const after = await getLicense(ctx, mit);
    assert.deepEqual(after.terms, before.terms);
    assert.deepEqual(after.copies, before.copies);
    assert.deepEqual(after.uses, []);
    assert.deepEqual(await licenseRow(mit), rowBefore);

    const copy = await getLicense(ctx, local);
    assert.deepEqual(
      [copy.name, copy.slug, copy.url, copy.isCurated],
      ["MIT License (local copy)", "mit-license-local-copy", before.url, false],
    );
    assert.equal((await licenseRow(local)).spdx_id, "MIT");
    assert.deepEqual(copy.packs, { confirmed: 1, proposed: 1 });
    assert.deepEqual(await termOf(ctx, local, "ai_training"), {
      value: "no",
      note: "Asked the author.",
      sourceText: null,
    });
    assert.deepEqual(
      copy.terms.filter((term) => term.key !== "ai_training"),
      before.terms.filter((term) => term.key !== "ai_training"),
    );

    // The confirmation stays, and still says which text the person saw.
    const pack = await packOf(ctx, confirmed);
    assert.deepEqual([pack.license_id, pack.license_state], [local, "confirmed"]);
    assert.deepEqual(await overridesOf(ctx, confirmed), {
      Oak: [local, "confirmed"],
      Elm: [cc0, "proposed"],
    });
    const texts = (copies: typeof copy.copies) =>
      copies.map(({ id, ...content }) => ({ ...content }));
    assert.deepEqual(texts(copy.copies), texts(before.copies));
    const seen = copy.copies.find(({ text }) => text === "One.");
    const oak = (await assetRows(ctx)).find((asset) => asset.name === "Oak");
    assert.ok(seen && seen.id !== old);
    assert.deepEqual([pack.confirmed_copy_id, oak?.confirmed_copy_id], [seen.id, seen.id]);

    assert.deepEqual(await eventsOf(ctx, "license.edited"), [
      {
        entity: "license",
        id: local,
        actor: "tester",
        payload: {
          copiedFrom: mit,
          fields: ["ai_training"],
          details: {},
          terms: {
            ai_training: {
              from: { value: "unknown", note: null, sourceText: null },
              to: { value: "no", note: "Asked the author.", sourceText: null },
            },
          },
        },
      },
    ]);
  }));

test("AC-L6 entitlements of a curated license move with its packs", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const license = { name: "MIT" };
    await writeZip(await lib.inDownloads("pack.zip"), { "oak.dat": "oak" });
    await writeSidecar(
      lib,
      "pack.zip",
      sidecarJson({ license, entitlement: { store: "Example Store" } }),
    );
    await scanAndImport(lib);
    const local = await editShown(ctx, await licenseIdOf(ctx, "mit"), {
      seat_limited: { value: "yes" },
    });
    const [pack] = await packRows(ctx);
    const entitlements = await ctx.db.selectFrom("entitlements").selectAll().execute();
    assert.deepEqual(
      entitlements.map((row) => [row.id, row.license_id, row.store]),
      [[pack?.entitlement_id, local, "Example Store"]],
    );
  }));

test("AC-L6 every local copy has a name of its own, and sidecars still find the curated license", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const ids = [];
    for (const value of ["yes", "no"] as const) {
      // Somebody opened the page of the curated license again, and it has a pack again.
      await propose(ctx, await addPack(ctx, `Pack ${value}`), mit);
      ids.push(await editShown(ctx, mit, { ai_training: { value } }));
    }
    const names = await Promise.all(ids.map(async (id) => (await getLicense(ctx, id)).name));
    assert.deepEqual(names, ["MIT License (local copy)", "MIT License (local copy 2)"]);
    for (const name of ["MIT License", "MIT"]) {
      assert.equal((await ensureLicense(ctx, { name })).licenseId, mit);
    }
  }));

/** Saves terms from a page that is out of date, which must change nothing. */
async function assertEditRefused(ctx: Context, request: LicenseEdit) {
  const before = await contentOf(ctx);
  await assert.rejects(editLicense(ctx, request, PAGES_ALLOWED), (error) => {
    assert.ok(error instanceof EditConflictError);
    assert.match(error.message, /changed since the page was opened.*nothing was saved/);
    return true;
  });
  assert.deepEqual(await contentOf(ctx), before);
}

test("AC-L21 AC-L6 a second edit from an old page of a curated license is refused", () =>
  withContext(async (ctx) => {
    const licenseId = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, licenseId);
    const { editRevision: revision } = await getLicense(ctx, licenseId);
    const page = { licenseId, revision };
    const local = await editLicense(
      ctx,
      { ...page, terms: { ai_training: { value: "no" } } },
      PAGES_ALLOWED,
    );
    await assertEditRefused(ctx, { ...page, terms: { seat_limited: { value: "yes" } } });
    assert.equal((await packOf(ctx, packId)).license_id, local);
    assert.equal((await listLicenses(ctx)).length, 6);
  }));

test("AC-L21 an old page of a local license cannot undo a newer edit", () =>
  withContext(async (ctx) => {
    const licenseId = await createLicense(ctx, {
      name: "Example License",
      terms: { ai_training: { value: "yes" } },
    });
    const old = await getLicense(ctx, licenseId);
    await editShown(ctx, licenseId, { ai_training: { value: "no" } });
    const form = Object.fromEntries(old.terms.map(({ key, value }) => [key, { value }]));
    await assertEditRefused(ctx, { licenseId, revision: old.editRevision, terms: form });
    assert.equal((await termOf(ctx, licenseId, "ai_training")).value, "no");
  }));

test("a local license is edited in place, and only in the given terms", () =>
  withContext(async (ctx) => {
    const { licenseId } = await ensureLicense(ctx, {
      name: "Example License",
      terms: {
        commercial_use: { value: "yes", note: "With credit.", source_quote: "Use it." },
        modification: { value: "yes", note: "Any change." },
      },
    });
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, licenseId);
    await confirmShown(ctx, licenseId, [packId]);
    const edited = await editShown(ctx, licenseId, {
      commercial_use: { value: "yes", note: "With a credit line." },
      modification: { value: "yes", note: "" },
      ai_training: { value: "no", note: "Asked the author." },
      seat_limited: { value: "unknown" },
    });
    assert.equal(edited, licenseId);
    assert.deepEqual(await termOf(ctx, licenseId, "commercial_use"), {
      value: "yes",
      note: "With a credit line.",
      sourceText: "Use it.",
    });
    assert.equal((await termOf(ctx, licenseId, "modification")).note, null);
    assert.equal((await termOf(ctx, licenseId, "ai_training")).note, "Asked the author.");
    // Only a person can edit, so confirmations stay (spec §7).
    assert.equal((await packOf(ctx, packId)).license_state, "confirmed");
    const [event, ...others] = await eventsOf(ctx, "license.edited");
    assert.deepEqual(others, []);
    assert.equal(event?.payload.copiedFrom, null);
    assert.deepEqual(Object.keys(event?.payload.terms), [
      "commercial_use",
      "modification",
      "ai_training",
    ]);
  }));

test("a changed value loses the quote that supported the old one, and the event keeps it", () =>
  withContext(async (ctx) => {
    const { licenseId } = await ensureLicense(ctx, {
      name: "Example License",
      terms: {
        commercial_use: { value: "yes", note: "With credit.", source_quote: "Use it." },
        modification: { value: "yes", source_quote: "Change it." },
      },
    });
    await editShown(ctx, licenseId, { commercial_use: { value: "no" } });
    const to = { value: "no", note: "With credit.", sourceText: null };
    assert.deepEqual(await termOf(ctx, licenseId, "commercial_use"), to);
    assert.equal((await termOf(ctx, licenseId, "modification")).sourceText, "Change it.");
    const from = { value: "yes", note: "With credit.", sourceText: "Use it." };
    const [event] = await eventsOf(ctx, "license.edited");
    assert.deepEqual(event?.payload.terms, { commercial_use: { from, to } });
  }));

test("saving the same terms writes nothing, also for a curated license", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const local = await createLicense(ctx, { name: "Example License" });
    const before = await contentOf(ctx);
    for (const id of [mit, local]) {
      const { terms } = await getLicense(ctx, id);
      const same = Object.fromEntries(
        terms.map(({ key, value, note }) => [key, { value, note: note ?? "" }]),
      );
      assert.equal(await editShown(ctx, id, same), id);
      assert.equal(await editShown(ctx, id, {}), id);
    }
    assert.deepEqual(await contentOf(ctx), before);
    await assert.rejects(
      editLicense(ctx, { licenseId: "nothing", revision: "", terms: {} }, PAGES_ALLOWED),
      new NotFoundError("license", "nothing"),
    );
  }));

test("a new license is local, and its name is not one that a sidecar would already match", () =>
  withContext(async (ctx) => {
    const id = await createLicense(ctx, {
      name: "Example License",
      url: "https://example.com/license",
      terms: { commercial_use: { value: "yes", note: "With credit." } },
    });
    const license = await getLicense(ctx, id);
    assert.deepEqual(
      [license.name, license.slug, license.url, license.isCurated, license.hasCopy],
      ["Example License", "example-license", "https://example.com/license", false, false],
    );
    assert.deepEqual(await termOf(ctx, id, "commercial_use"), {
      value: "yes",
      note: "With credit.",
      sourceText: null,
    });
    assert.equal((await termOf(ctx, id, "ai_training")).value, "unknown");
    const events = await eventsOf(ctx, "license.created");
    assert.deepEqual(
      events.map((event) => [event.entity, event.id, event.payload]),
      [["license", id, { name: "Example License" }]],
    );
    assert.equal((await ensureLicense(ctx, { name: "Example License" })).licenseId, id);

    const before = await contentOf(ctx);
    for (const name of ["Example License", "example  LICENSE", "MIT License", "MIT"]) {
      await assert.rejects(createLicense(ctx, { name }), NameTakenError);
    }
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-L16 every license has all ten terms with label, value and note", () =>
  withContext(async (ctx) => {
    await ensureLicense(ctx, {
      name: "Example License",
      terms: { engine_restricted: { value: "yes", note: "One engine.", source_quote: "Only it." } },
    });
    const labels = [
      "Allows Commercial Use",
      "Allows Changes",
      "Requires Attribution",
      "Allows Sharing Raw Files",
      "Allows Resale as Assets",
      "Allows AI Training",
      "Allows Use as AI Input",
      "Limited to Some Engines",
      "Limited per Person",
      "Limited Number of Projects",
    ];
    const licenses = await listLicenses(ctx);
    assert.equal(licenses.length, 6);
    for (const { terms } of licenses) {
      assert.deepEqual(
        terms.map((term) => term.label),
        labels,
      );
      assert.deepEqual(
        terms.map((term) => [term.key, term.question]),
        LICENSE_TERMS.map((term) => [term.key, term.question]),
      );
      assert.ok(terms.every((term) => ["yes", "no", "unknown"].includes(term.value)));
    }
    const example = licenses.find((license) => license.name === "Example License");
    assert.deepEqual(
      example?.terms.filter((term) => term.value !== "unknown"),
      [
        {
          key: "engine_restricted",
          label: "Limited to Some Engines",
          question: "Is use limited to particular engines?",
          value: "yes",
          note: "One engine.",
          sourceText: "Only it.",
        },
      ],
    );
    assert.ok(
      example.terms.slice(0, 7).every((term) => term.note === null && term.sourceText === null),
    );
  }));

test("the catalog counts a pack as confirmed only when all of it is, and says what has a copy", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const cc0 = await licenseIdOf(ctx, "cc0-1.0");
    const ten = await addPack(ctx, "Pack 10");
    const two = await addPack(ctx, "Pack 2", ["Oak", "Elm", "Ash"]);
    const single = await addPack(ctx, "Single");
    await addPack(ctx, "Without");
    await propose(ctx, ten, mit);
    await propose(ctx, two, mit);
    await confirmShown(ctx, mit, [ten, two]);
    // A regrouping by a sidecar can leave one asset of a confirmed pack to be confirmed again.
    await propose(ctx, two, mit, ["Oak", "Elm"]);
    await propose(ctx, single, cc0);
    await propose(ctx, single, mit, ["Oak"]);
    await insertCopy(ctx, mit, { text: "One.", takenAt: "2026-05-01T00:00:00.000Z" });

    const licenses = await listLicenses(ctx);
    assert.deepEqual(
      licenses.map((license) => [license.slug, license.packs, license.hasCopy]),
      [
        ["cc-by-4.0", { confirmed: 0, proposed: 0 }, false],
        ["cc-by-sa-4.0", { confirmed: 0, proposed: 0 }, false],
        ["cc0-1.0", { confirmed: 0, proposed: 1 }, false],
        ["mit", { confirmed: 1, proposed: 2 }, true],
        ["ofl-1.1", { confirmed: 0, proposed: 0 }, false],
      ],
    );
    const { uses: revised, copies, editRevision, ...summary } = await getLicense(ctx, mit);
    assert.notEqual(editRevision, summary.revision);
    assert.equal(new Set(revised.map((use) => use.revision)).size, 3);
    const uses = revised.map(({ revision, ...use }) => use);
    assert.deepEqual(summary, {
      ...licenses.find((license) => license.id === mit),
      version: null,
      publisher: null,
      spdxId: "MIT",
      creditText: null,
      lastVisit: null,
      isVisitPending: false,
    });
    assert.equal(copies.length, 1);
    const use = { evidence: "none", isPackLicense: true };
    assert.deepEqual(uses, [
      { ...use, packId: two, name: "Pack 2", state: "proposed", assetOverrides: 2 },
      { ...use, packId: ten, name: "Pack 10", state: "confirmed", assetOverrides: 0 },
      {
        ...use,
        packId: single,
        name: "Single",
        state: "proposed",
        assetOverrides: 1,
        isPackLicense: false,
      },
    ]);
    await assert.rejects(getLicense(ctx, "nothing"), new NotFoundError("license", "nothing"));
  }));

test("the copies of a license come newest first, with their text and who took them", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const url = "https://example.com/license";
    const first = {
      text: "One.",
      takenAt: "2025-05-01T00:00:00.000Z",
      source: "web_page",
    } as const;
    const a = await insertCopy(ctx, mit, { ...first, url });
    const b = await insertCopy(ctx, mit, { text: "Two.", takenAt: "2026-05-01T00:00:00.000Z" });
    const { copies } = await getLicense(ctx, mit);
    const shared = { fileId: null, mediaType: "text/plain", takenBy: "human:earlier" };
    assert.deepEqual(copies, [
      {
        ...shared,
        id: b,
        source: "person",
        url: null,
        text: "Two.",
        takenAt: "2026-05-01T00:00:00.000Z",
      },
      { ...shared, ...first, id: a, url },
    ]);
  }));

/** Imports each pack with a sidecar that proposes the license, and gives the evidence by pack. */
async function evidenceFor(
  lib: ImportLibrary,
  licenseName: string,
  packs: Record<string, ZipEntries>,
  prepare: (licenseId: string) => Promise<void> = async () => {},
): Promise<Record<string, string>> {
  for (const [name, files] of Object.entries(packs)) {
    // Archives with the same content would be one pack.
    const content = { "oak.dat": name, ...files };
    await writeZip(await lib.inDownloads(`${name}.zip`), content);
    await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license: { name: licenseName } }));
  }
  await scanAndImport(lib);
  const { licenseId } = await ensureLicense(lib.ctx, { name: licenseName });
  await prepare(licenseId);
  const { uses } = await getLicense(lib.ctx, licenseId);
  return Object.fromEntries(uses.map((use) => [use.name, use.evidence]));
}

test("AC-L9 packs without evidence are told apart", () =>
  withImportLibrary(async (lib) => {
    const own = "https://opensource.org/license/mit";
    const evidence = await evidenceFor(lib, "MIT License", {
      Nothing: {},
      "Store Only": { "readme.txt": "More at https://example.com/store." },
      "Address In Readme": { "readme.txt": `Licensed under ${own}.` },
      "Address In License": { "License.txt": "http://www.OpenSource.org/license/mit/" },
      "No Extension": { LICENSE: `${own}\n` },
      "No Extension And A Word": { LICENSE: `${own} NC` },
      "No Extension And No Text": { LICENSE: `${own}\n\u0000\u0001` },
      "Words After The Address": {
        "License.txt": `${own}#BUT-NO-COMMERCIAL-USE-AND-NO-AI-TRAINING`,
      },
      "Words As User Name": {
        "License.txt": "https://no-commercial-use@opensource.org/license/mit",
      },
      "Words As Password": { "License.txt": "https://:no-ai@opensource.org/license/mit" },
      "Words In The Path": { "License.txt": "https://opensource.org/NO-AI/../license/mit" },
      "Encoded Words In The Path": {
        "License.txt": "https://opensource.org/NO-AI/%2e%2E/license/mit",
      },
      "Half Encoded Words In The Path": {
        "License.txt": "https://opensource.org/license/NO-AI/.%2e/mit",
      },
      "Words Before A Backslash": {
        "License.txt": "https://opensource.org/NO-AI\\..\\license/mit",
      },
      "Words In Readme": { "readme.txt": `${own}#no-ai https://opensource.org/NO/../license/mit` },
      "Empty File": { "License.txt": "" },
      "Blank File": { "License.txt": "\uFEFF \r\n\t" },
      "Empty File And Terms": { "License.txt": "", "readme.txt": "No commercial use. No AI." },
      "Empty File And Address": { "License.txt": "", "readme.txt": own },
      "Two Addresses": { "License.txt": `${own}\n${own}/` },
      "The Address Twice": { "License.txt": `${own} ${own}` },
      "One Short Word": { "License.txt": `${own} NC` },
      "A Character That Is No Text": { "License.txt": `${own}\u0000` },
      "With A Mark And Line Ends": { "License.txt": `\uFEFF${own}\r\n` },
      "With Blank Lines": { "License.txt": `${own}\r\n\r\n\r\n` },
      "With No AI": { "License.txt": `${own} no AI` },
      "With A Few Words": { "License.txt": `See also ${own}` },
      "Another Address": { "readme.txt": "https://creativecommons.org/publicdomain/zero/1.0/" },
      "Both Addresses": {
        "readme.txt": `${own} and https://creativecommons.org/licenses/by/4.0/`,
      },
      "Unknown Text": { "License.txt": "Ask before you use it." },
      "Long Text": {
        "License.txt": `${"Our own terms. ".repeat(80)} One library is under ${own}.`,
      },
      "Terms In Readme": {
        "readme.txt": `Based on ${own} but you may NOT use this in commercial products or for AI training.`,
      },
      "Readme And Address": { "readme.txt": `Licensed under ${own}.`, "License.txt": own },
      "Readme And Text": { "readme.txt": own, "License.txt": "Ask before you use it." },
    });
    assert.deepEqual(evidence, {
      Nothing: "none",
      "Store Only": "none",
      "Address In Readme": "mentioned",
      "Address In License": "same",
      "No Extension": "same",
      "No Extension And A Word": "different",
      "No Extension And No Text": "different",
      "Words After The Address": "different",
      "Words As User Name": "different",
      "Words As Password": "different",
      "Words In The Path": "different",
      "Encoded Words In The Path": "different",
      "Half Encoded Words In The Path": "different",
      "Words Before A Backslash": "different",
      "Words In Readme": "mentioned",
      "Empty File": "different",
      "Blank File": "different",
      "Empty File And Terms": "different",
      "Empty File And Address": "different",
      "Two Addresses": "different",
      "The Address Twice": "different",
      "One Short Word": "different",
      "A Character That Is No Text": "different",
      "With A Mark And Line Ends": "same",
      "With Blank Lines": "same",
      "With No AI": "different",
      "With A Few Words": "different",
      "Another Address": "different",
      "Both Addresses": "different",
      "Unknown Text": "different",
      "Long Text": "different",
      "Terms In Readme": "mentioned",
      "Readme And Address": "same",
      "Readme And Text": "different",
    });
  }));

test("AC-L23 a license file from before the mark counts as a text", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const own = "https://opensource.org/license/mit";
    const packs = { Pack: { "License.txt": own, "readme.txt": `More: ${own}` } };
    assert.deepEqual(await evidenceFor(lib, "MIT License", packs), { Pack: "same" });
    const marks = await ctx.db
      .selectFrom("license_evidence")
      .select(["kind", "is_address_only"])
      .orderBy("kind")
      .execute();
    assert.deepEqual(marks, [
      { kind: "license_file", is_address_only: 1 },
      { kind: "url", is_address_only: 0 },
    ]);
    // The column did not exist, so a row that was there gets its default.
    const { packId, fileId } = await ctx.db
      .selectFrom("license_evidence")
      .select(["pack_id as packId", "file_id as fileId"])
      .where("kind", "=", "license_file")
      .executeTakeFirstOrThrow();
    await ctx.db.deleteFrom("license_evidence").where("kind", "=", "license_file").execute();
    await insertEvidence(ctx, packId, [{ kind: "license_file", fileId, url: null }]);
    const { uses } = await getLicense(ctx, await licenseIdOf(ctx, "mit"));
    assert.deepEqual(
      uses.map((use) => use.evidence),
      ["different"],
    );
  }));

test("AC-L9 an address that cannot be compared belongs to no license", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const { licenseId } = await ensureLicense(ctx, { name: "House Terms" });
    // Nothing accepts such an address now, but a library can hold one from before.
    await ctx.db
      .updateTable("licenses")
      .set({ url: "mailto:" })
      .where("id", "=", licenseId)
      .execute();
    const evidence = await evidenceFor(lib, "House Terms", {
      Broken: { "readme.txt": "http://[" },
      "Broken In License": { "License.txt": "http://[" },
    });
    assert.deepEqual(evidence, { Broken: "none", "Broken In License": "different" });
  }));

test("a new license takes only an address that a sidecar could give", () =>
  withContext(async (ctx) => {
    for (const url of [
      "mailto:",
      "ftp://example.com/license",
      "javascript:alert(1)",
      "http://[",
      "https://example.com/a b",
      `https://example.com/${"a".repeat(2048)}`,
    ]) {
      await assert.rejects(
        createLicense(ctx, { name: "House Terms", url }),
        InvalidInputError,
        url,
      );
    }
    const id = await createLicense(ctx, { name: "House Terms", url: "https://example.com/terms" });
    assert.equal((await getLicense(ctx, id)).url, "https://example.com/terms");
  }));

test("AC-L23 the part after # in a license file has to be that of the license", () =>
  withImportLibrary(async (lib) => {
    const page = "https://example.com/terms";
    await ensureLicense(lib.ctx, { name: "House Terms", url: `${page}#assets` });
    const evidence = await evidenceFor(lib, "House Terms", {
      Equal: { "License.txt": `${page}#assets` },
      Absent: { "License.txt": page },
      Other: { "License.txt": `${page}#no-ai` },
    });
    assert.deepEqual(evidence, { Equal: "same", Absent: "same", Other: "different" });
  }));

test("AC-L9 the address of a license in a sidecar only mentions the license", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const mit = await licenseIdOf(ctx, "mit");
    const own = "https://opensource.org/license/mit";
    const another = "https://creativecommons.org/publicdomain/zero/1.0/";
    const packs: Record<string, { files: ZipEntries; url?: string }> = {
      Alone: { files: {}, url: own },
      "No Address": { files: {} },
      "Unknown Address": { files: {}, url: "https://example.com/terms" },
      "Another Address": { files: {}, url: another },
      "With File": { files: { "License.txt": own }, url: own },
      "With Text": { files: { "License.txt": "Ask before you use it." }, url: own },
    };
    const writeFor = (name: string, url?: string) =>
      writeSidecar(
        lib,
        `${name}.zip`,
        sidecarJson({ name, license: { name: "MIT License", ...(url && { url }) } }, [
          // The license of a single asset says nothing about the pack.
          { files: ["oak.dat"], license: { name: "CC0 1.0", url: another } },
        ]),
      );
    for (const [name, { files, url }] of Object.entries(packs)) {
      await writeZip(await lib.inDownloads(`${name}.zip`), { "oak.dat": name, ...files });
      await writeFor(name, url);
    }
    await scanAndImport(lib);
    const evidence = async () =>
      Object.fromEntries((await getLicense(ctx, mit)).uses.map((use) => [use.name, use.evidence]));
    assert.deepEqual(await evidence(), {
      Alone: "mentioned",
      "No Address": "none",
      "Unknown Address": "none",
      "Another Address": "different",
      "With File": "same",
      "With Text": "different",
    });

    // A sidecar that is applied later replaces the address, unless it gives none.
    const archives = new Map((await archiveRows(ctx)).map((row) => [row.path, row.id]));
    const apply = (name: string, url?: string) => {
      const license = { name: "MIT License", ...(url && { url }) };
      const sidecar = parseSidecar(JSON.stringify(sidecarJson({ name, license })));
      return applySidecar(ctx, archives.get(`${name}.zip`) ?? "", sidecar, PAGES_ALLOWED);
    };
    await apply("Another Address", own);
    await apply("Alone");
    await apply("No Address", own);
    const listRows = () =>
      ctx.db.selectFrom("license_evidence").selectAll().where("file_id", "is", null).execute();
    const rows = await listRows();
    await apply("No Address", own);
    assert.deepEqual(await listRows(), rows);
    const after = await evidence();
    assert.deepEqual(
      [after["Another Address"], after.Alone, after["No Address"]],
      ["mentioned", "mentioned", "mentioned"],
    );
    assert.equal(rows.length, 6);
  }));

test("AC-L23 a license file with other terms beside the address of the license is told apart", () =>
  withImportLibrary(async (lib) => {
    const address = "https://creativecommons.org/licenses/by/4.0/";
    const evidence = await evidenceFor(lib, "CC BY 4.0", {
      "Only The Address": { "License.txt": address },
      "Other Terms": {
        "License.txt": `Based on ${address} but you may NOT use this in commercial products or for AI training.`,
      },
      "Two Licenses": {
        "License.txt": `Artwork: CC BY-NC 4.0, https://creativecommons.org/licenses/by-nc/4.0/, no commercial use. Sounds: CC BY 4.0 ${address}`,
      },
    });
    assert.deepEqual(evidence, {
      "Only The Address": "same",
      "Other Terms": "different",
      "Two Licenses": "different",
    });
  }));

test("AC-L9 a license file belongs to the license with a copy of the same content", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const terms = "Use it in any game. Do not sell it alone.";
    const link = "https://example.com/license-page";
    const takenAt = "2026-05-01T00:00:00.000Z";
    // With a copy of its own, the license takes none from the packs, whichever comes first.
    const { licenseId: example } = await ensureLicense(ctx, { name: "Example License" });
    await insertCopy(ctx, example, { text: "Pasted.", takenAt });
    const evidence = await evidenceFor(
      lib,
      "Example License",
      {
        "From This Pack": { "License.txt": terms },
        "Same Text": { "docs/EULA.txt": terms },
        "Other Text": { "License.txt": `${terms} And do not stream it.` },
        "Two Texts": { "License.txt": terms, "fonts/License.txt": "Fonts only." },
        "Text Of Another": { "License.txt": `The text of MIT. See ${link}` },
        "Same Text And Readme": { "License.txt": terms, "readme.txt": `Terms: ${link}` },
        "Copy In Readme": { "readme.txt": `Terms: ${link}` },
        "Address Of The Copy": { "License.txt": link },
        "By Hand": { "License.txt": "Pasted." },
      },
      async (licenseId) => {
        const pack = (await packRows(ctx)).find((row) => row.name === "From This Pack");
        const file = (await fileRows(ctx)).find(
          (row) => row.pack_id === pack?.id && row.rel_path === "License.txt",
        );
        // The text of a copy can differ from its file, so the content of the file counts.
        const ofFile = { source: "pack_file", fileId: file?.id ?? "" } as const;
        await insertCopy(ctx, licenseId, { text: "As plain text.", takenAt, ...ofFile });
        await insertCopy(ctx, licenseId, {
          text: "The page.",
          takenAt,
          source: "web_page",
          url: link,
        });
        const mit = await licenseIdOf(ctx, "mit");
        await insertCopy(ctx, mit, { text: `The text of MIT. See ${link}`, takenAt });
      },
    );
    assert.deepEqual(evidence, {
      "From This Pack": "same",
      "Same Text": "same",
      "Other Text": "different",
      "Two Texts": "different",
      "Text Of Another": "different",
      "Same Text And Readme": "same",
      "Copy In Readme": "mentioned",
      "Address Of The Copy": "same",
      "By Hand": "same",
    });
  }));

test("AC-L20 a pack with another text than the copies of its license is told apart", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const saved = "Use it in any game.";
    const { licenseId } = await ensureLicense(ctx, { name: "Example License" });
    for (const source of ["web_page", "person"] as const) {
      const text = source === "web_page" ? saved : "Use it in any game, and credit us.";
      await insertCopy(ctx, licenseId, { text, takenAt: "2026-05-01T00:00:00.000Z", source });
    }
    const evidence = await evidenceFor(lib, "Example License", {
      "Same Text": { "License.txt": saved },
      "Same As The Other Copy": { "License.txt": "Use it in any game, and credit us." },
      "Another Text": { "License.txt": "Use it in one game." },
      "Same And Another Text": { "License.txt": saved, "docs/EULA.txt": "Use it in one game." },
    });
    assert.deepEqual(evidence, {
      "Same Text": "same",
      "Same As The Other Copy": "same",
      "Another Text": "different",
      "Same And Another Text": "different",
    });
  }));

test("AC-L9 the evidence of packs stays the same when their license becomes a local copy", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const address = "https://opensource.org/license/mit";
    const packs = {
      Address: { "readme.txt": address },
      Text: { "License.txt": "Pasted." },
      Nothing: {},
    };
    const before = await evidenceFor(lib, "MIT License", packs, async (mit) => {
      await insertCopy(ctx, mit, { text: "Pasted.", takenAt: "2026-05-01T00:00:00.000Z" });
    });
    assert.deepEqual(before, { Address: "mentioned", Nothing: "none", Text: "same" });
    const local = await editShown(ctx, await licenseIdOf(ctx, "mit"), {
      ai_training: { value: "no" },
    });
    const { uses } = await getLicense(ctx, local);
    assert.deepEqual(Object.fromEntries(uses.map((use) => [use.name, use.evidence])), before);
  }));

const FILES = { "a.dat": "a", "b.dat": "b", "c.dat": "c", "d.dat": "d" };

test("AC-S11 a late sidecar leaves a license that was confirmed or chosen here", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (const name of ["confirmed", "chosen"]) {
      // Files of other sizes, or the second pack would wait as a possible update of the first.
      const files = Object.keys(FILES).map((path) => [path, `${name} ${path}`]);
      await writeZip(await lib.inDownloads(`${name}.zip`), Object.fromEntries(files));
    }
    await scanAndImport(lib);
    const ids = new Map((await packRows(ctx)).map((row) => [row.name.toLowerCase(), row.id]));
    const [confirmed = "", chosen = ""] = [ids.get("confirmed"), ids.get("chosen")];
    const mit = await licenseIdOf(ctx, "mit");
    const copyId = await insertCopy(ctx, mit, {
      text: "One.",
      takenAt: "2026-05-01T00:00:00.000Z",
    });
    await assignLicense(ctx, [confirmed, chosen], mit, PAGES_ALLOWED);
    await confirmShown(ctx, mit, [confirmed]);

    const license = { name: "CC0 1.0" };
    const entries = [
      { name: "Both", files: ["a.dat", "b.dat"], license },
      { name: "One", files: ["c.dat"], license },
    ];
    for (const name of ["confirmed", "chosen"]) {
      const sidecar = sidecarJson({ name, license }, entries, { archive: { name: `${name}.zip` } });
      await writeSidecar(lib, `${name}.zip`, sidecar);
    }
    await scanAndImport(lib);
    assert.equal((await assetRows(ctx)).filter((row) => row.name === "Both").length, 2);
    for (const [id, state, copy] of [
      [confirmed, "confirmed", copyId],
      [chosen, "proposed", null],
    ] as const) {
      const pack = await packOf(ctx, id);
      assert.deepEqual(
        [pack.license_id, pack.license_state, pack.confirmed_copy_id],
        [mit, state, copy],
      );
      assert.equal(await licenseOrigin(ctx, id), "human:tester");
      assert.deepEqual(Object.values(await overridesOf(ctx, id)).filter(Boolean), []);
    }
  }));

test("AC-S11 a regrouping keeps the person and the copy of a confirmed license, and drops a lowered one", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await writeZip(await lib.inDownloads("pack.zip"), FILES);
    await scanAndImport(lib);
    const [pack] = await packRows(ctx);
    const packId = pack?.id ?? "";
    const mit = await licenseIdOf(ctx, "mit");
    const copyId = await insertCopy(ctx, mit, {
      text: "One.",
      takenAt: "2026-05-01T00:00:00.000Z",
    });
    // An agent proposed them first, and must not be named once a person confirmed them.
    await propose(ctx, packId, mit);
    await propose(ctx, packId, mit, ["A", "B", "C"]);
    await confirmShown(ctx, mit, [packId]);
    await propose(ctx, packId, mit, ["C"]);

    const entries = [
      { name: "Kept", files: ["a.dat", "d.dat"] },
      { name: "Lowered", files: ["b.dat", "c.dat"] },
    ];
    await writeSidecar(lib, "pack.zip", sidecarJson({}, entries));
    await scanAndImport(lib);
    const assets = await assetRows(ctx);
    assert.deepEqual(
      assets.map((row) => [row.name, row.license_id, row.license_state, row.confirmed_copy_id]),
      [
        ["Kept", mit, "confirmed", copyId],
        ["Lowered", mit, "proposed", null],
      ],
    );
    for (const { id } of assets) assert.equal(await licenseOrigin(ctx, id), "human:tester");
  }));

test("AC-S11 an asset that a regrouping makes takes over the copy its license was confirmed with", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await writeZip(await lib.inDownloads("pack.zip"), FILES);
    await writeSidecar(
      lib,
      "pack.zip",
      sidecarJson({}, [{ name: "All", files: Object.keys(FILES), license: { name: "MIT" } }]),
    );
    await scanAndImport(lib);
    const [pack] = await packRows(ctx);
    const mit = await licenseIdOf(ctx, "mit");
    const copyId = await insertCopy(ctx, mit, {
      text: "One.",
      takenAt: "2026-05-01T00:00:00.000Z",
    });
    await confirmShown(ctx, mit, [pack?.id ?? ""]);
    const archive = await ctx.db.selectFrom("archives").select("id").executeTakeFirstOrThrow();
    const split = sidecarJson({}, [{ name: "Alone", files: ["d.dat"], standalone: true }]);
    await applySidecar(ctx, archive.id, parseSidecar(JSON.stringify(split)), PAGES_ALLOWED);
    const assets = await assetRows(ctx);
    assert.deepEqual(
      assets.map((row) => [row.name, row.license_id, row.license_state, row.confirmed_copy_id]),
      ["All", "Alone", "B", "C"].map((name) => [name, mit, "confirmed", copyId]),
    );
    for (const { id } of assets) assert.equal(await licenseOrigin(ctx, id), "human:tester");
  }));
