import assert from "node:assert/strict";
import { test } from "node:test";

import type { Context } from "../../src/context.ts";
import { applySidecar } from "../../src/sidecar/apply.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { writeZip } from "../support/archives.ts";
import { dumpLibrary } from "../support/dump.ts";
import {
  generatedPack,
  generatedSidecar,
  pick,
  seededRandom,
  wordFor,
} from "../support/generated-packs.ts";
import { mergeShown, splitShown } from "../support/grouping.ts";
import { archiveRows, scanAndImport, withImportLibrary } from "../support/importing.ts";
import { PAGES_ALLOWED } from "../support/licenses.ts";
import { writeSidecar } from "../support/sidecars.ts";

const STATES = ["unknown", "proposed", "confirmed"] as const;
const LICENSES = ["MIT License", "CC0 1.0"];

interface Effective {
  readonly license: string | null;
  readonly state: (typeof STATES)[number];
}

/** The license that applies to each file: its asset's own, or else the pack's. */
async function effectiveLicenses({ db }: Context, packId: string) {
  const rows = await db
    .selectFrom("files")
    .innerJoin("assets", "assets.id", "files.asset_id")
    .innerJoin("packs", "packs.id", "files.pack_id")
    .select([
      "files.rel_path",
      "assets.license_id as own",
      "assets.license_state as ownState",
      "packs.license_id as inherited",
      "packs.license_state as inheritedState",
    ])
    .where("files.pack_id", "=", packId)
    .execute();
  return new Map(
    rows.map((row): [string, Effective] => [
      row.rel_path,
      {
        license: row.own ?? row.inherited,
        state: ((row.own ? row.ownState : row.inheritedState) ?? "unknown") as Effective["state"],
      },
    ]),
  );
}

/** Gives a pack and some of its assets licenses in any state. */
async function assignLicenses(ctx: Context, packId: string, random: () => number): Promise<void> {
  const none = { license_id: null, license_state: "unknown" };
  await ctx.db.updateTable("packs").set(none).where("id", "=", packId).execute();
  await ctx.db.updateTable("assets").set(none).where("pack_id", "=", packId).execute();
  await ctx.db.deleteFrom("provenance").where("field", "=", "license").execute();
  // With one license everywhere, entries are grouped and only the states differ.
  const names = random() < 0.5 ? LICENSES : LICENSES.slice(0, 1);
  const licenses = await ctx.db
    .selectFrom("licenses")
    .select("id")
    .where("name", "in", names)
    .orderBy("name")
    .execute();
  const assign = async (entity: "pack" | "asset", id: string): Promise<void> => {
    const state = pick(random, STATES);
    const values = { license_id: pick(random, licenses).id, license_state: state };
    const table = entity === "pack" ? "packs" : "assets";
    await ctx.db.updateTable(table).set(values).where("id", "=", id).execute();
    // The rules must hold on the state alone, whatever is recorded about who confirmed it.
    if (state !== "confirmed" || random() < 0.5) return;
    const at = ctx.now().toISOString();
    await ctx.db
      .insertInto("provenance")
      .values({
        id: ctx.newId(),
        entity,
        entity_id: id,
        field: "license",
        source: "human",
        actor: "owner",
        set_at: at,
        created_at: at,
        created_by: "human:owner",
        updated_at: at,
        updated_by: "human:owner",
      })
      .execute();
  };
  if (random() < 0.75) await assign("pack", packId);
  const assets = await ctx.db
    .selectFrom("assets")
    .select("id")
    .where("pack_id", "=", packId)
    .orderBy("primary_file_id")
    .execute();
  for (const { id } of assets) if (random() < 0.5) await assign("asset", id);
}

test("AC-S10 AC-S11 no sidecar raises a license state or moves a file to another license", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (let n = 0; n < 80; n += 1) {
      const word = wordFor(n);
      await writeZip(await lib.inDownloads(`${word}.zip`), await generatedPack(word));
    }
    await scanAndImport(lib);
    const archives = await archiveRows(ctx);
    const counts = { matched: 0, refused: 0, lowered: 0 };
    // Later rounds start from the groups that the earlier ones left.
    for (let seed = 0; seed < archives.length * 8; seed += 1) {
      const archive = archives[seed % archives.length];
      const packId = archive?.pack_id ?? "";
      const random = seededRandom(seed);
      await assignLicenses(ctx, packId, random);
      const before = await effectiveLicenses(ctx, packId);
      const hasLicenses = random() < 0.5;
      const content = generatedSidecar(random, [...before.keys()], hasLicenses ? LICENSES : []);
      const sidecar = parseSidecar(JSON.stringify(content));
      const report = await applySidecar(ctx, archive?.id ?? "", sidecar, PAGES_ALLOWED);
      counts.matched += report.matchedEntries;
      const warned = (text: string) => report.warnings.filter((warning) => warning.includes(text));
      counts.refused += warned("different licenses").length;
      counts.lowered += warned("confirmed again").length;

      const after = await effectiveLicenses(ctx, packId);
      for (const [path, was] of before) {
        const is = after.get(path);
        const context = `Seed ${seed}, ${path}: ${JSON.stringify({ was, is, content })}`;
        assert.ok(is, context);
        if (is.state === "confirmed") assert.deepEqual(is, was, context);
        // The sidecar may name a license, but never in place of one that a person confirmed.
        if (was.state === "confirmed" || !hasLicenses) {
          assert.equal(is.license, was.license, context);
          assert.ok(STATES.indexOf(is.state) <= STATES.indexOf(was.state), context);
        }
      }
    }
    assert.ok(Math.min(...Object.values(counts)) > 20, JSON.stringify(counts));
  }));

/** Splits a random asset of the pack, or merges some. False when that was refused. */
async function decide(ctx: Context, packId: string, random: () => number): Promise<boolean> {
  const rows = await ctx.db
    .selectFrom("files")
    .select(["asset_id", "rel_path"])
    .where("pack_id", "=", packId)
    .orderBy("rel_path")
    .execute();
  const groups = [...Map.groupBy(rows, (row) => row.asset_id ?? "")];
  const [id, files] = pick(random, groups);
  if (files.length > 1 && random() < 0.5) {
    const part = files.slice(1 + Math.floor(random() * (files.length - 1)));
    await splitShown(
      ctx,
      id,
      part.map((file) => file.rel_path),
    );
    return true;
  }
  const others = [pick(random, groups)[0], pick(random, groups)[0]].filter((other) => other !== id);
  if (others.length === 0) return false;
  try {
    await mergeShown(ctx, id, [...new Set(others)]);
    return true;
  } catch (error) {
    assert.match(String(error), /different licenses/);
    return false;
  }
}

test("AC-S10 AC-S11 AC-S16 splits and merges raise no license state, and sidecars leave them", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (let n = 0; n < 40; n += 1) {
      const word = wordFor(n);
      await writeZip(await lib.inDownloads(`${word}.zip`), await generatedPack(word));
    }
    await scanAndImport(lib);
    const archives = await archiveRows(ctx);
    const counts = { decided: 0, refused: 0, lowered: 0, kept: 0, confirmed: 0 };
    const personGroups = async (packId: string) =>
      ctx.db
        .selectFrom("files")
        .innerJoin("assets", "assets.id", "files.asset_id")
        .select(["files.rel_path", "files.asset_id", "files.frame_index"])
        .where("files.pack_id", "=", packId)
        .where("assets.grouped_by", "is not", null)
        .orderBy("files.rel_path")
        .execute();
    for (let seed = 0; seed < archives.length * 8; seed += 1) {
      const archive = archives[seed % archives.length];
      const packId = archive?.pack_id ?? "";
      const random = seededRandom(5000 + seed);
      await assignLicenses(ctx, packId, random);
      for (let round = 0; round < 3; round += 1) {
        const before = await effectiveLicenses(ctx, packId);
        const isDone = await decide(ctx, packId, random);
        counts[isDone ? "decided" : "refused"] += 1;
        const after = await effectiveLicenses(ctx, packId);
        for (const [path, was] of before) {
          const is = after.get(path);
          const context = `Seed ${seed}, round ${round}, ${path}: ${JSON.stringify({ was, is })}`;
          assert.ok(is, context);
          assert.equal(is.license, was.license, context);
          assert.ok(STATES.indexOf(is.state) <= STATES.indexOf(was.state), context);
          if (is.state !== was.state) counts.lowered += 1;
          if (isDone && is.state === "confirmed") counts.confirmed += 1;
        }
      }

      const [groups, before] = [await personGroups(packId), await effectiveLicenses(ctx, packId)];
      const content = generatedSidecar(random, [...before.keys()]);
      const sidecar = parseSidecar(JSON.stringify(content));
      const { warnings } = await applySidecar(ctx, archive?.id ?? "", sidecar, PAGES_ALLOWED);
      counts.kept += warnings.filter((warning) => warning.includes("split or merged")).length;
      assert.deepEqual(await personGroups(packId), groups, `Seed ${seed}`);
      for (const [path, is] of await effectiveLicenses(ctx, packId)) {
        const was = before.get(path);
        assert.equal(is.license, was?.license, `Seed ${seed}, ${path}`);
        assert.ok(STATES.indexOf(is.state) <= STATES.indexOf(was?.state ?? "unknown"), path);
      }
    }
    assert.ok(Math.min(...Object.values(counts)) > 20, JSON.stringify(counts));
  }));

test("AC-S2 generated sidecars give the same library late as from the start", async () => {
  const load = (isLate: boolean) => {
    let dump: Awaited<ReturnType<typeof dumpLibrary>> | undefined;
    return withImportLibrary(async (lib) => {
      const cases = await Promise.all(
        Array.from({ length: 60 }, async (_, n) => {
          const files = await generatedPack(wordFor(n));
          const random = seededRandom(1000 + n);
          const sidecar = generatedSidecar(random, Object.keys(files), LICENSES);
          return { name: `${wordFor(n)}.zip`, files, sidecar };
        }),
      );
      for (const { name, files } of cases) await writeZip(await lib.inDownloads(name), files);
      if (isLate) await scanAndImport(lib);
      for (const { name, sidecar } of cases) await writeSidecar(lib, name, sidecar);
      await scanAndImport(lib);
      dump = await dumpLibrary(lib.ctx);
    }).then(() => dump);
  };
  const [fromStart, late] = await Promise.all([load(false), load(true)]);
  assert.equal(fromStart?.packs.length, 60);
  assert.deepEqual(late, fromStart);
});
