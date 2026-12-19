import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { EditConflictError, FieldsRefusedError, NameTakenError } from "../../src/query/errors.ts";
import { createLicense, getLicense } from "../../src/query/license-admin.ts";
import { fillFromPack } from "../../src/query/license-copies.ts";
import { LICENSE_COPY_JOB, recordVisit } from "../../src/query/license-copy-jobs.ts";
import { editLicense } from "../../src/query/license-edit.ts";
import { getPack } from "../../src/query/pack-details.ts";
import { contentOf, editDetailsShown, payloadsOf } from "../support/edits.ts";
import { openTestLibrary } from "../support/library.ts";
import {
  addPack,
  confirmShown,
  insertCopy,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
} from "../support/licenses.ts";

const PAGE = "https://example.com/license";

async function withContext(run: (ctx: Context) => Promise<void>): Promise<void> {
  const lib = await openTestLibrary();
  try {
    await run(lib.ctx);
  } finally {
    await lib.close();
  }
}

/** The licenses whose pages wait for a visit. */
async function visitsOf({ db }: Context): Promise<readonly string[]> {
  const jobs = await db
    .selectFrom("jobs")
    .select("payload")
    .where("type", "=", LICENSE_COPY_JOB)
    .where("state", "=", "queued")
    .execute();
  return jobs.map((job) => JSON.parse(job.payload ?? "").licenseId);
}

test("AC-D6 AC-D11 details and terms of a license change together, and packs stay confirmed", () =>
  withContext(async (ctx) => {
    const id = await createLicense(ctx, { name: "Example License" });
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, id);
    await confirmShown(ctx, id, [packId]);
    const { editRevision: revision } = await getLicense(ctx, id);
    const details = {
      name: "House License",
      version: "2",
      publisher: "Example Studio",
      spdxId: "LicenseRef-House",
      creditText: "Art by Example Studio.",
    };
    const terms = { modification: { value: "no" } } as const;
    const edit = { licenseId: id, revision, details, terms };
    assert.equal(await editLicense(ctx, edit, PAGES_ALLOWED), id);
    const license = await getLicense(ctx, id);
    const { name, version, publisher, spdxId, creditText } = license;
    assert.deepEqual({ name, version, publisher, spdxId, creditText }, details);
    assert.equal(license.terms.find((term) => term.key === "modification")?.value, "no");
    assert.equal((await getPack(ctx, packId)).license?.state, "confirmed");
    const [event, ...others] = await payloadsOf(ctx, "license.edited");
    assert.deepEqual(others, []);
    assert.deepEqual(event?.fields, [...Object.keys(details), "modification"]);

    const before = await contentOf(ctx);
    await editDetailsShown(ctx, id, details);
    assert.deepEqual(await contentOf(ctx), before, "The same values write nothing.");
    await assert.rejects(editLicense(ctx, edit, PAGES_ALLOWED), EditConflictError);
    assert.deepEqual(await contentOf(ctx), before);
  }));

test("AC-D7 a new copy of the text refuses no edit of a license", () =>
  withContext(async (ctx) => {
    const id = await createLicense(ctx, { name: "Example License" });
    const { editRevision: revision, revision: whole } = await getLicense(ctx, id);
    await insertCopy(ctx, id, { text: "Terms.", takenAt: "2026-01-01T00:00:00.000Z" });
    assert.notEqual((await getLicense(ctx, id)).revision, whole);
    const details = { version: "2" };
    await editLicense(ctx, { licenseId: id, revision, details }, PAGES_ALLOWED);
    assert.equal((await getLicense(ctx, id)).version, "2");
  }));

test("AC-L6 a curated license gets a local copy with the name of the edit or with its own", () =>
  withContext(async (ctx) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, mit);
    const before = await getLicense(ctx, mit);
    const named = await editDetailsShown(ctx, mit, { name: "House License", version: "2" });
    assert.notEqual(named, mit);
    const local = await getLicense(ctx, named);
    assert.deepEqual(
      [local.name, local.version, local.url, local.isCurated],
      ["House License", "2", before.url, false],
    );
    assert.equal((await getPack(ctx, packId)).license?.id, named);
    const plain = await editDetailsShown(ctx, mit, { publisher: "Example Studio" });
    assert.equal((await getLicense(ctx, plain)).name, "MIT License (local copy)");
    const { name, version, publisher } = await getLicense(ctx, mit);
    assert.deepEqual([name, version, publisher], ["MIT License", null, null]);
  }));

test("AC-D17 a name that a license has and an address that is none are refused", () =>
  withContext(async (ctx) => {
    const id = await createLicense(ctx, { name: "Example License" });
    const mit = await licenseIdOf(ctx, "mit");
    const before = await contentOf(ctx);
    for (const name of ["mit license", "MIT"]) {
      await assert.rejects(editDetailsShown(ctx, id, { name }), (error) => {
        assert.ok(error instanceof NameTakenError);
        assert.deepEqual(error.taken, { id: mit, name: "MIT License" });
        return true;
      });
    }
    await assert.rejects(editDetailsShown(ctx, id, { url: "nowhere" }), FieldsRefusedError);
    assert.deepEqual(await contentOf(ctx), before);
    // Its own name in another way of writing is free.
    await editDetailsShown(ctx, id, { name: "EXAMPLE license" });
    assert.equal((await getLicense(ctx, id)).name, "EXAMPLE license");
  }));

test("a new address asks for its page again, and forgets the visit to the old one", () =>
  withContext(async (ctx) => {
    const id = await createLicense(ctx, { name: "Example License", url: PAGE });
    const unused = await createLicense(ctx, { name: "Other License", url: PAGE });
    await propose(ctx, await addPack(ctx, "Forest"), id);
    await insertCopy(ctx, id, { text: "Terms.", takenAt: "2026-01-01T00:00:00.000Z" });
    await recordVisit(ctx, id, { url: PAGE, outcome: "refused", reason: "It says no." });
    await editDetailsShown(ctx, id, { version: "2" });
    assert.deepEqual(await visitsOf(ctx), []);
    assert.equal((await getLicense(ctx, id)).lastVisit?.outcome, "refused");
    for (const license of [id, unused]) {
      await editDetailsShown(ctx, license, { url: `${PAGE}/new` });
    }
    assert.deepEqual(await visitsOf(ctx), [id]);
    assert.equal((await getLicense(ctx, id)).lastVisit, null);

    const { editRevision: revision } = await getLicense(ctx, id);
    await ctx.db.deleteFrom("jobs").execute();
    const edit = { licenseId: id, revision, details: { url: PAGE } };
    await editLicense(ctx, edit, { licenseFetch: false });
    assert.deepEqual(await visitsOf(ctx), [], "No page may be read.");
  }));

test("AC-D6 an address that a person emptied is not filled from a pack", () =>
  withContext(async (ctx) => {
    const importer = withActor(ctx, IMPORTER);
    const packId = await addPack(ctx, "Forest");
    const found = { address: PAGE, copy: null };
    const id = await createLicense(ctx, { name: "Example License" });
    await fillFromPack(importer, packId, id, found);
    assert.equal((await getLicense(ctx, id)).url, PAGE);
    await editDetailsShown(ctx, id, { url: null });
    await fillFromPack(importer, packId, id, found);
    assert.equal((await getLicense(ctx, id)).url, null);
  }));
