import assert from "node:assert/strict";
import { test } from "node:test";

import { type ForetoldRestore, requestRestore } from "../../src/backup/restore.ts";
import { PageRefusedError } from "../../src/licenses/read-page.ts";
import { getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
import { LICENSE_COPY_JOB, recordVisit } from "../../src/query/license-copy-jobs.ts";
import { readPackRecord } from "../../src/query/pack-record.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { exportAll, foretell, restoreShown, shown, withSent } from "../support/backups.ts";
import { editDetailsShown, editPackShown } from "../support/edits.ts";
import { runJobs } from "../support/importing.ts";
import { confirmShown, editShown, licenseIdOf, propose } from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

// What a person is shown before a restore, so that no confirmation and no change is a surprise.

const HOUSE = { name: "House License", terms: { commercial_use: { value: "yes" } } };

const told = ({ changes }: Pick<ForetoldRestore, "changes">) =>
  changes.map(({ subject, field, from, to }) => [subject.about, field, from, to]);

const isAboutTerms = ([, field = ""]: readonly (string | null)[]): boolean =>
  LICENSE_TERMS.some(({ key }) => field === key || field?.startsWith(`${key}.`));

const ALL_YES = Object.fromEntries(LICENSE_TERMS.map(({ key }) => [key, { value: "yes" }]));

test("AC-S31 every term of a license that would become confirmed is shown", () => {
  const terms = {
    ...ALL_YES,
    attribution_required: { value: "no" },
    ai_training: { value: "yes", note: "All allowed.", source_quote: "Do what you want." },
  };
  const license = { slug: "mit", name: "MIT License", state: "confirmed", terms };
  const sidecar = sidecarJson({ license });
  const files = (name: string) => ({ [`${name}.dat`]: name });
  return withSent(
    { forest: { files: files("a"), sidecar }, castle: { files: files("b"), sidecar } },
    async (lib, [forest = "", castle = ""]) => {
      const { ctx } = lib;
      const mit = await getLicense(ctx, await licenseIdOf(ctx, "mit"));
      const first = await foretell(lib, forest);
      const differing = mit.terms.filter(({ key, value }) => {
        const given = terms[key as keyof typeof terms] as { value: string };
        return value !== given.value;
      });
      assert.ok(differing.length > 0);
      for (const { key, value } of differing) {
        const to = key === "attribution_required" ? "no" : "yes";
        assert.ok(
          told(first).some((row) => row.join() === ["pack", key, value, to].join()),
          key,
        );
      }
      const notes = told(first).filter(([, field]) => field?.startsWith("ai_training."));
      assert.deepEqual(
        notes.map(([, field, , to]) => [field, to]),
        [
          ["ai_training.note", "All allowed."],
          ["ai_training.source_quote", "Do what you want."],
        ],
      );
      await restoreShown(lib, first);
      // The same local copy is used again, which no change of a license tells.
      const second = await foretell(lib, castle);
      assert.deepEqual(told(second).filter(isAboutTerms), told(first).filter(isAboutTerms));
      for (const { confirmed } of [first, second]) {
        assert.deepEqual(
          confirmed.map((shown) => shown.name),
          ["MIT License (local copy)"],
        );
        assert.deepEqual(
          confirmed[0]?.terms.map(({ key, value, note, sourceText }) => [
            key,
            value,
            note,
            sourceText,
          ]),
          LICENSE_TERMS.map(({ key }) => {
            const { value, note = null, source_quote = null } = terms[key as "ai_training"];
            return [key, value, note, source_quote];
          }),
        );
      }
      await restoreShown(lib, second);
      const { license: own } = await readPackRecord(ctx, castle);
      assert.equal(own?.state, "confirmed");
    },
  );
});

test("AC-S31 terms of a license are told against not stated, and once for all assets", () => {
  const files = Object.fromEntries(["a", "b", "c"].map((name) => [`${name}.dat`, name]));
  const assets = ["a", "b", "c"].map((name) => ({ files: [`${name}.dat`] }));
  return withSent({ forest: { files } }, async (lib, [id = ""]) => {
    const { ctx } = lib;
    const license = { ...HOUSE, state: "confirmed" };
    await writeSidecar(
      lib,
      "forest.zip",
      sidecarJson(
        {},
        assets.map((asset) => ({ ...asset, license })),
      ),
    );
    const foretold = await foretell(lib, id);
    const terms = foretold.changes.filter(({ field }) => field === "commercial_use");
    assert.deepEqual(
      terms.map(({ subject, from, to }) => [subject.about, subject.count, from, to]),
      [["asset", 3, "unknown", "yes"]],
    );
    assert.deepEqual(
      foretold.confirmed.map(({ id, name, terms }) => [id, name, terms.length]),
      [[null, "House License", LICENSE_TERMS.length]],
    );
    await restoreShown(lib, foretold);
    assert.deepEqual((await foretell(lib, id)).confirmed, [], "Nothing becomes confirmed again.");
    await confirmShown(ctx, await licenseIdOf(ctx, "house-license"), [id]);
  });
});

test("AC-S20 a license that a pack would lose counts with the terms that were shown", () =>
  withSent(
    { forest: { files: { "a.dat": "a" }, sidecar: sidecarJson({ license: HOUSE }) } },
    async (lib, [id = ""]) => {
      const { ctx, config } = lib;
      await propose(ctx, id, await licenseIdOf(ctx, "house-license"));
      await exportAll(lib);
      const cc0 = await licenseIdOf(ctx, "cc0-1.0");
      const local = await editShown(ctx, cc0, { ai_training: { value: "no" } });
      await editPackShown(ctx, id, { licenseId: local });
      const request = shown(await foretell(lib, id));
      await editShown(ctx, local, { commercial_use: { value: "no" } });
      assert.equal((await requestRestore(ctx, config, [request])).queued, 0);
    },
  ));

test("AC-S35 the two texts of a change are never the same", () => {
  const letters = [..."abcdefghijklmnop"];
  const tags = letters.map((letter) => `tag ${letter}`);
  const files = Object.fromEntries(letters.map((letter) => [`${letter}.dat`, letter]));
  const all = Object.keys(files);
  const sidecar = sidecarJson(
    { tags },
    [
      {
        files: all,
        name: "Walk",
        frames: all.map((_, index) => index),
        forms: all.map(() => "small"),
      },
    ],
    { complete: true },
  );
  return withSent({ forest: { files, sidecar } }, async (lib, [id = ""]) => {
    const { ctx } = lib;
    await restoreShown(lib, await foretell(lib, id));
    await editPackShown(ctx, id, { tags: [...tags.slice(0, -2), "zebra"] });
    await ctx.db
      .updateTable("files")
      .set({ frame_index: 99, form: "large" })
      .where("rel_path", "=", all.at(-1) ?? "")
      .execute();
    await ctx.db
      .updateTable("pack_tags")
      .set({ source: "agent", confidence: 0.5 })
      .where("id", "in", (eb) =>
        eb.selectFrom("pack_tags").select("id").orderBy("id", "desc").limit(1),
      )
      .execute();
    const foretold = await foretell(lib, id);
    const { changes } = foretold;
    for (const change of changes) assert.notEqual(change.from, change.to, change.field);
    const texts = new Map(changes.map(({ field, from, to }) => [field, [from, to]]));
    assert.deepEqual(texts.get("tags"), ["zebra", "tag o, tag p"]);
    const last = all.at(-1);
    assert.deepEqual(texts.get("frames"), [`${last} (99)`, `${last} (15)`]);
    assert.deepEqual(texts.get("forms"), [`${last} (large)`, `${last} (small)`]);
    await restoreShown(lib, foretold);
    assert.deepEqual((await foretell(lib, id)).changes, []);
  });
});

test("AC-S35 sources of tags and long lists of files are told by what differs", () => {
  const names = [..."abcdefghijklmno"].map((letter) => `tag ${letter}`);
  const files = Object.fromEntries(names.map((name) => [`${name}.dat`, name]));
  const human = { source: "human", actor: "owner" };
  const sidecar = sidecarJson(
    { tags: names, tag_sources: [{ tag: "tag o", source: "agent", confidence: 0.5 }] },
    [{ files: Object.keys(files).slice(0, 14), name: "Group" }],
    { provenance: human, origins: [human], complete: true },
  );
  return withSent({ forest: { files, sidecar } }, async (lib, [id = ""]) => {
    await restoreShown(lib, await foretell(lib, id));
    const set = (confidence: number) =>
      lib.ctx.db.updateTable("pack_tags").set({ confidence }).where("source", "=", "agent");
    await set(0.25).execute();
    const row = told(await foretell(lib, id)).find(([, field]) => field === "tag_sources");
    assert.deepEqual(row?.slice(2), ["tag o (agent, 0.25)", "tag o (agent, 0.5)"]);
    // Another tag that goes does not hide it.
    const { tags } = await readPackRecord(lib.ctx, id);
    const all = tags.map((tag) => tag.name);
    await editPackShown(lib.ctx, id, { tags: [...all, "zebra"] });
    const both = told(await foretell(lib, id)).filter(([, field]) => field?.startsWith("tag"));
    assert.deepEqual(both, [
      ["pack", "tags", "zebra", null],
      ["pack", "tag_sources", "tag o (agent, 0.25)", "tag o (agent, 0.5)"],
    ]);
    await restoreShown(lib, await foretell(lib, id));

    await writeMoved(lib, sidecar, Object.keys(files));
    const moved = told(await foretell(lib, id)).filter(([, field]) => field === "files");
    assert.deepEqual(moved, [
      ["asset", "files", null, "tag o.dat"],
      ["asset", "files", "tag o.dat", null],
    ]);
  });
});

/** The same sidecar, with every file in its only entry. */
async function writeMoved(
  lib: Parameters<typeof foretell>[0],
  sidecar: Record<string, unknown>,
  files: readonly string[],
): Promise<void> {
  await writeSidecar(lib, "forest.zip", { ...sidecar, assets: [{ files, name: "Group" }] });
}

test("AC-S36 a sidecar without a state keeps a confirmation while the terms stay", () =>
  withSent(
    {
      forest: {
        files: { "a.dat": "a", "b.dat": "b" },
        sidecar: sidecarJson({ license: HOUSE }, [{ files: ["b.dat"], license: HOUSE }]),
      },
    },
    async (lib, [id = ""]) => {
      const { ctx } = lib;
      const house = await licenseIdOf(ctx, "house-license");
      await confirmShown(ctx, house, [id]);
      const foretold = await foretell(lib, id);
      assert.deepEqual([foretold.personal, foretold.confirmed], [0, []]);
      const before = await readPackRecord(ctx, id);
      await restoreShown(lib, foretold);
      const after = await readPackRecord(ctx, id);
      const own = ({ license, provenance }: typeof before | (typeof before.assets)[number]) => [
        license,
        provenance.get("license"),
      ];
      assert.equal(after.license?.state, "confirmed");
      assert.deepEqual(own(after), own(before));
      assert.deepEqual(after.assets.map(own), before.assets.map(own));

      await editShown(ctx, house, { commercial_use: { value: "no" } });
      await confirmShown(ctx, house, [id]);
      await restoreShown(lib, await foretell(lib, id));
      const { license, assets } = await readPackRecord(ctx, id);
      assert.equal(license?.state, "proposed");
      assert.deepEqual(
        assets.map((asset) => asset.license?.state),
        [undefined, "proposed"],
      );
    },
  ));

const OTHERS = {
  forest: { files: { "a.dat": "a" }, sidecar: sidecarJson({ license: HOUSE }) },
  castle: { files: { "b.dat": "b" } },
  cave: { files: { "c.dat": "c" }, sidecar: sidecarJson({ license: HOUSE }) },
};

test("AC-S20 other packs that got or lost a license since a change of it was shown count", () =>
  withSent(OTHERS, async (lib, [forest = "", castle = "", cave = ""]) => {
    const { ctx, config } = lib;
    const house = await licenseIdOf(ctx, "house-license");
    await editShown(ctx, house, { commercial_use: { value: "no" } });
    const foretold = await foretell(lib, forest);
    assert.equal(foretold.otherPacks, 1);
    const isTaken = async (): Promise<boolean> =>
      (await requestRestore(ctx, config, [shown(foretold)])).queued === 1;
    await propose(ctx, castle, house);
    assert.equal(await isTaken(), false, "One more pack has it.");
    await editPackShown(ctx, castle, { licenseId: null });
    await confirmShown(ctx, house, [cave]);
    assert.equal(await isTaken(), false, "One has it confirmed.");
    await propose(ctx, cave, house);
    assert.equal(await isTaken(), true);
  }));

test("AC-S20 a copy that a license got since a change of its copies was shown counts", () => {
  const license = { ...HOUSE, copies: [{ text: "Old text." }] };
  const sidecar = sidecarJson({ license });
  return withSent({ ...OTHERS, forest: { ...OTHERS.forest, sidecar } }, async (lib, [id = ""]) => {
    const { ctx, config } = lib;
    const house = await licenseIdOf(ctx, "house-license");
    await ctx.db.deleteFrom("license_copies").execute();
    const request = shown(await foretell(lib, id));
    await savePersonCopy(ctx, { licenseId: house, text: "A newer text of a person." });
    assert.equal((await requestRestore(ctx, config, [request])).queued, 0);
  });
});

test("AC-S19 a copy that gets another source is told, also beside a new one", () => {
  const copies = [
    { text: "One", source: "person", taken_by: "human:boss", taken_at: "2020-01-01" },
    { text: "Two" },
  ];
  const sent = {
    forest: {
      files: { "a.dat": "a" },
      sidecar: sidecarJson({ license: { ...HOUSE, copies: [{ text: "One" }] } }),
    },
    castle: { files: { "b.dat": "b" } },
  };
  return withSent(sent, async (lib, [, castle = ""]) => {
    await writeSidecar(lib, "castle.zip", sidecarJson({ license: { ...HOUSE, copies } }));
    const { changes } = await foretell(lib, castle);
    const found = changes.filter(({ field }) => field === "copies");
    assert.deepEqual(
      found.map(({ isRecord }) => isRecord),
      [false, true],
    );
    assert.deepEqual([found[0]?.from, found[0]?.to], ["1", "2"]);
    assert.match(found[1]?.from ?? "", /^sidecar, importer:/);
    assert.equal(found[1]?.to, "person, human:boss, 2020-01-01T00:00:00.000Z, text/plain");
  });
});

test("AC-L27 a restore that gives a license another address visits that", () => {
  const license = { ...HOUSE, url: "https://example.com/new" };
  const sent = { forest: { files: { "a.dat": "a" }, sidecar: sidecarJson({ license }) } };
  return withSent(sent, async (lib, [id = ""]) => {
    const { ctx } = lib;
    const url = "https://example.com/old";
    const house = await editDetailsShown(ctx, await licenseIdOf(ctx, "house-license"), { url });
    await ctx.db.deleteFrom("jobs").where("type", "=", LICENSE_COPY_JOB).execute();
    await recordVisit(ctx, house, { url, outcome: "refused", reason: "No." });
    const answer = await requestRestore(ctx, lib.config, [shown(await foretell(lib, id))]);
    assert.equal(answer.queued, 1);
    const visited: string[] = [];
    const config = { ...lib.config, licenseFetch: true };
    await runJobs({ ctx, config }, async (page) => {
      visited.push(page);
      throw new PageRefusedError("Not now.");
    });
    assert.deepEqual(visited, ["https://example.com/new"]);
  });
});
