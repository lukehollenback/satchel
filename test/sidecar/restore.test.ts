import assert from "node:assert/strict";
import { test } from "node:test";

import { type Context, IMPORTER, withActor } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import { writeFields } from "../../src/query/fields.ts";
import { findByFormerName } from "../../src/query/former-names.ts";
import { getLicense } from "../../src/query/license-admin.ts";
import { readPackRecord } from "../../src/query/pack-record.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { restoreSidecar } from "../../src/sidecar/restore.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { writeZip } from "../support/archives.ts";
import { editAssetShown, editDetailsShown, editPackShown } from "../support/edits.ts";
import { mergeShown } from "../support/grouping.ts";
import {
  archiveRows,
  type ImportLibrary,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { confirmShown, licenseIdOf, propose } from "../support/licenses.ts";
import { makePng } from "../support/media.ts";
import { sidecarJson } from "../support/sidecars.ts";

type Json = Record<string, unknown>;

interface Pack {
  readonly ctx: Context;
  readonly id: string;
  readonly restore: (sidecar: Json) => Promise<void>;
  /** The assets by their files, with each file only named by its first letter. */
  readonly groups: () => Promise<readonly string[]>;
  readonly assetOf: (path: string) => ReturnType<typeof findAsset>;
}

async function findAsset(ctx: Context, packId: string, path: string) {
  const { assets } = await readPackRecord(ctx, packId);
  return (
    assets.find((asset) => asset.files.some((file) => file.path === path)) ?? assert.fail(path)
  );
}

/** A pack of five files that the rules leave alone, and an animation of three frames. */
async function withPack(run: (pack: Pack, lib: ImportLibrary) => Promise<void>): Promise<void> {
  await withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const image = await makePng(8, 8);
    await writeZip(await lib.inDownloads("pack.zip"), {
      ...Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => [`${name}.dat`, name])),
      ...Object.fromEntries([0, 1, 2].map((frame) => [`walk_0${frame}.png`, image])),
    });
    await scanAndImport(lib);
    const [archive] = await archiveRows(ctx);
    const id = archive?.pack_id ?? assert.fail();
    await run(
      {
        ctx,
        id,
        restore: async (sidecar) => {
          const parsed = parseSidecar(JSON.stringify(sidecar));
          await inTransaction(ctx, (tx) => restoreSidecar(tx, archive?.id ?? "", parsed));
        },
        groups: async () =>
          (await readPackRecord(ctx, id)).assets.map((asset) =>
            asset.files.map((file) => file.path.replace(/\..*/, "")).join("+"),
          ),
        assetOf: (path) => findAsset(ctx, id, path),
      },
      lib,
    );
  });
}

const WALK = "walk_00+walk_01+walk_02";

test("AC-S3 an entry gets exactly its files, also from an asset that a person merged", () =>
  withPack(async ({ ctx, restore, groups, assetOf }) => {
    const [a, b, c] = [await assetOf("a.dat"), await assetOf("b.dat"), await assetOf("c.dat")];
    await mergeShown(ctx, a.id, [b.id, c.id]);
    await writeFields(ctx, "asset", a.id, { description: "Three in one." });
    await restore(sidecarJson({}, [{ files: ["b.dat", "d.dat"], name: "Pair" }]));
    assert.deepEqual(await groups(), ["a+c", "b+d", "e", WALK]);
    // What the sidecar does not mention keeps its asset, with all that a person decided.
    const rest = await assetOf("a.dat");
    assert.deepEqual(
      [rest.id, rest.values.description, rest.isGroupedByPerson],
      [a.id, "Three in one.", true],
    );
    assert.equal((await assetOf("d.dat")).values.name, "Pair");
  }));

test("AC-S3 a main file that a person chose is nobody's choice once it is in another asset", () =>
  withPack(async ({ ctx, restore, assetOf }) => {
    const [a, b, c] = [await assetOf("a.dat"), await assetOf("b.dat"), await assetOf("c.dat")];
    await mergeShown(ctx, a.id, [b.id, c.id]);
    const chosen = b.files[0]?.id ?? assert.fail();
    await editAssetShown(ctx, a.id, { primaryFileId: chosen });
    const read = async () => {
      const { primaryPath, provenance } = await assetOf("a.dat");
      return [primaryPath, provenance.get("primary_file")?.source];
    };
    await restore(sidecarJson({}, [{ files: ["d.dat", "e.dat"] }]));
    assert.deepEqual(await read(), ["b.dat", "human"]);
    await restore(sidecarJson({}, [{ files: ["b.dat", "d.dat"] }]));
    assert.deepEqual(await read(), ["a.dat", undefined]);
  }));

test("AC-S3 an entry with one file describes the group of the rules, unless it stands alone", () =>
  withPack(async ({ restore, groups, assetOf }) => {
    await restore(sidecarJson({}, [{ files: ["walk_01.png"], name: "Walking" }]));
    assert.deepEqual(await groups(), ["a", "b", "c", "d", "e", WALK]);
    assert.equal((await assetOf("walk_00.png")).values.name, "Walking");
    await restore(sidecarJson({}, [{ files: ["walk_01.png"], name: "One", standalone: true }]));
    assert.deepEqual(await groups(), ["a", "b", "c", "d", "e", "walk_00+walk_02", "walk_01"]);
    assert.equal((await assetOf("walk_00.png")).values.name, "Walking");
  }));

test("AC-S3 files under different licenses are only put together by a sidecar that says which", () =>
  withPack(async ({ ctx, id, restore, groups, assetOf }) => {
    const mit = await licenseIdOf(ctx, "mit");
    await propose(ctx, id, mit, [(await assetOf("a.dat")).values.name ?? ""]);
    const entry = { files: ["a.dat", "b.dat"] };
    await restore(sidecarJson({}, [entry]));
    assert.deepEqual((await groups()).slice(0, 2), ["a", "b"]);
    await restore(sidecarJson({}, [{ ...entry, license: { name: "MIT License" } }]));
    assert.deepEqual((await groups()).slice(0, 2), ["a+b", "c"]);
  }));

test("AC-S11 a group that the sidecar says no more about has the weakest of its parts", () =>
  withPack(async ({ ctx, id, restore, assetOf }) => {
    const mit = await licenseIdOf(ctx, "mit");
    const names = [];
    for (const path of ["a.dat", "b.dat"]) names.push((await assetOf(path)).values.name ?? "");
    await propose(ctx, id, mit, names.slice(0, 1));
    await confirmShown(ctx, mit, [id]);
    await propose(ctx, id, mit, names.slice(1));
    await ctx.db
      .updateTable("assets")
      .set({ status: "reviewed" })
      .where("name", "=", names[0] ?? "")
      .execute();
    await restore(sidecarJson({}, [{ files: ["a.dat", "b.dat"] }]));
    const { license, values } = await assetOf("a.dat");
    assert.deepEqual([license?.id, license?.state, values.status], [mit, "proposed", "imported"]);
  }));

test("AC-S21 a confirmation that the sidecar does not mention goes away with its terms too", () =>
  withPack(async ({ ctx, id, restore, assetOf }) => {
    const license = { name: "House License", terms: { modification: { value: "yes" } } };
    await restore(sidecarJson({ license }, [{ files: ["b.dat"], license }]));
    await confirmShown(ctx, await licenseIdOf(ctx, "house-license"), [id]);
    const other = { ...license, terms: { modification: { value: "no" } } };
    await restore(sidecarJson({}, [{ files: ["a.dat"], license: other }]));
    const { license: own } = await readPackRecord(ctx, id);
    assert.deepEqual([own?.state, own?.confirmedCopyId], ["proposed", null]);
    assert.equal((await assetOf("b.dat")).license?.state, "proposed");
  }));

test("AC-S24 what a sidecar leaves out stays, and only a complete one empties it", () =>
  withPack(async ({ ctx, id, restore }) => {
    const agent = withActor(ctx, { source: "agent", name: "indexer" });
    const write = async (): Promise<void> => {
      await writeFields(ctx, "pack", id, { description: "By a person." });
      await editPackShown(ctx, id, { vendor: "Vendor" });
      await replaceTags(ctx, "pack", [{ id, tags: ["own"], source: "human", confidence: null }]);
      await writeFields(agent, "pack", id, { version: "2" });
    };
    const read = async () => {
      const { values, tags, provenance } = await readPackRecord(ctx, id);
      const { description, vendor, version } = values;
      const writers = ["description", "vendor", "version"].map(
        (field) => provenance.get(field)?.source ?? null,
      );
      return [description, vendor, version, tags.length, ...writers];
    };
    await write();
    await restore(sidecarJson({ vendor: "Other" }));
    assert.deepEqual(await read(), ["By a person.", "Other", "2", 1, "human", "importer", "agent"]);

    // One that names the field empties it, and it stays the decision of a person.
    const emptied = {
      origins: [{ source: "human", actor: "owner", set_at: "2026-01-02" }],
    };
    await restore(sidecarJson({ field_provenance: { description: 0, tags: 0 } }, [], emptied));
    assert.deepEqual(await read(), [null, "Other", "2", 0, "human", "importer", "agent"]);

    await write();
    await restore(sidecarJson({}, [], { complete: true }));
    assert.deepEqual(await read(), [null, null, null, 0, null, null, null]);
  }));

test("AC-S3 a status on the pack is one on each of its assets that is not ignored", () =>
  withPack(async ({ restore, assetOf }) => {
    await restore(
      sidecarJson({ status: "reviewed" }, [{ files: ["a.dat"], status: "ignored" }], {
        provenance: { source: "human", actor: "owner" },
      }),
    );
    const [a, b] = [await assetOf("a.dat"), await assetOf("b.dat")];
    assert.deepEqual([a.values.status, b.values.status], ["ignored", "reviewed"]);
    assert.equal(b.provenance.get("status")?.source, "human");
  }));

test("AC-U186 a file that was lost while its asset was ignored is news when a restore shows it", () =>
  withPack(async ({ ctx, restore, assetOf }) => {
    const { id } = await assetOf("a.dat");
    const old = "2026-01-01T00:00:00.000Z";
    await ctx.db.updateTable("files").set({ missing: 1, gone_at: old }).execute();
    await ctx.db.updateTable("assets").set({ status: "ignored" }).where("id", "=", id).execute();
    await restore(sidecarJson({}, [{ files: ["a.dat"], status: "analyzed" }]));
    const files = await ctx.db.selectFrom("files").select(["rel_path", "gone_at"]).execute();
    const renewed = files.filter((file) => file.gone_at !== old).map((file) => file.rel_path);
    assert.deepEqual(renewed, ["a.dat"]);
  }));

test("AC-S34 a license found by its slug keeps the name that a person gave it", () =>
  withPack(async ({ ctx, restore }) => {
    const license = { name: "House License", slug: "house-license" };
    await restore(sidecarJson({ license }));
    const id = await licenseIdOf(ctx, "house-license");
    await editDetailsShown(ctx, id, { name: "House Rules" });
    const importer = withActor(ctx, IMPORTER);
    const formerId = (name: string) => findByFormerName(importer, "license", name);
    await restore(sidecarJson({ license }));
    assert.equal((await getLicense(ctx, id)).name, "House Rules");
    assert.equal(await formerId("House License"), id);

    // A name that nobody took away is as good as any other detail.
    await restore(sidecarJson({ license: { ...license, name: "House Terms" } }));
    assert.equal((await getLicense(ctx, id)).name, "House Terms");
    assert.deepEqual([await formerId("House Rules"), await formerId("House License")], [id, id]);
  }));

test("AC-S34 a local copy of a curated license gets no name that another license had", () =>
  withPack(async ({ ctx, id, restore }) => {
    const license = { name: "MIT License", terms: { modification: { value: "no" } } };
    await restore(sidecarJson({ license }));
    const own = await licenseIdOf(ctx, "mit-license-local-copy");
    await editDetailsShown(ctx, own, { name: "Our MIT" });
    const other = { ...license, terms: { modification: { value: "unknown" } } };
    await restore(sidecarJson({ license: other }));
    const { license: choice, licenses } = await readPackRecord(ctx, id);
    assert.equal(licenses.get(choice?.id ?? "")?.name, "MIT License (local copy 2)");
    const importer = withActor(ctx, IMPORTER);
    assert.equal(await findByFormerName(importer, "license", "MIT License (local copy)"), own);
  }));

test("a date that is still to come, or that no sidecar can hold, is the time of the restore", () =>
  withPack(async ({ ctx, id, restore }) => {
    const dates = ["2999-01-01", "9999-12-31T23:59:59-12:00", "0000-01-01T00:00:00+12:00"];
    for (const date of dates) {
      const provenance = { source: "agent", actor: "x", set_at: date, accepted: true };
      const read = async () =>
        (await readPackRecord(ctx, id)).provenance.get("name") ?? assert.fail(date);
      await restore(sidecarJson({}, [], { provenance: { ...provenance, accepted_at: date } }));
      const first = await read();
      const now = ctx.now().toISOString();
      assert.ok(first.setAt <= now && (first.acceptedAt ?? now) < now.concat("~"), date);
      assert.match(first.setAt, /^2/);
      await restore(sidecarJson({}, [], { provenance: { ...provenance, accepted_at: date } }));
      assert.deepEqual(await read(), first, "The same sidecar changes nothing.");
    }
  }));

test("AC-S24 a pack that has no license because a person took it away stays so", () =>
  withPack(async ({ ctx, id, restore }) => {
    const origins = [{ source: "human", actor: "owner", set_at: "2026-01-02" }];
    await restore(sidecarJson({ license: { name: "MIT License" } }));
    await restore(sidecarJson({ field_provenance: { license: 0 } }, [], { origins }));
    const { license, provenance } = await readPackRecord(ctx, id);
    assert.deepEqual([license, provenance.get("license")?.source], [null, "human"]);
  }));

test("AC-S4 nobody but a person restores a sidecar", () =>
  withPack(async ({ ctx }) => {
    const [archive] = await archiveRows(ctx);
    for (const source of ["agent", "importer"] as const) {
      const actor = withActor(ctx, { source, name: "x" });
      const sidecar = parseSidecar(JSON.stringify(sidecarJson()));
      await assert.rejects(
        inTransaction(actor, (tx) => restoreSidecar(tx, archive?.id ?? "", sidecar)),
        /Only a human can restore/,
      );
    }
  }));
