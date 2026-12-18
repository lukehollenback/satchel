import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import type { Context } from "../../src/context.ts";
import { InvalidInputError } from "../../src/query/errors.ts";
import { createLicense, getLicense, savePersonCopy } from "../../src/query/license-admin.ts";
import { addLicenseCopy } from "../../src/query/license-copies.ts";
import { applySidecar } from "../../src/sidecar/apply.ts";
import { parseSidecar } from "../../src/sidecar/schema.ts";
import { writeZip, type ZipEntries } from "../support/archives.ts";
import {
  archiveRows,
  fileRows,
  type ImportLibrary,
  packRows,
  scanAndImport,
  withImportLibrary,
} from "../support/importing.ts";
import { copyRows } from "../support/license-copies.ts";
import {
  addPack,
  confirmShown,
  editShown,
  insertCopy,
  licenseIdOf,
  PAGES_ALLOWED,
  propose,
  sha256,
} from "../support/licenses.ts";
import { sidecarJson, writeSidecar } from "../support/sidecars.ts";

const NAME = "Example License";

async function importPack(
  lib: ImportLibrary,
  name: string,
  files: ZipEntries,
  license: object | null = { name: NAME },
): Promise<void> {
  await writeZip(await lib.inDownloads(`${name}.zip`), { [`${name}.dat`]: name, ...files });
  if (license !== null) await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license }));
  await scanAndImport(lib);
  const row = (await archiveRows(lib.ctx)).find(({ path }) => path === `${name}.zip`);
  assert.equal(row?.state, "imported", row?.error ?? undefined);
}

async function licenseNamed({ db }: Context, name = NAME) {
  return db.selectFrom("licenses").selectAll().where("name", "=", name).executeTakeFirstOrThrow();
}

/** The path, type and text of each copy. */
async function copiesOf(ctx: Context) {
  const paths = new Map((await fileRows(ctx)).map((row) => [row.id, row.rel_path]));
  return (await copyRows(ctx)).map((row) => [
    row.source,
    paths.get(row.file_id ?? "") ?? null,
    row.media_type,
    row.text,
  ]);
}

async function warningsOf(ctx: Context): Promise<string> {
  return (await archiveRows(ctx)).map((row) => row.report).join("\n");
}

test("AC-L24 the license file of the first pack becomes the copy of a local license", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    await importPack(lib, "First", {
      "fonts/License.txt": "Fonts only.",
      "License.txt": "\uFEFFUse it in any game.\r\n",
      "License.pdf": "%PDF",
    });
    const expected = [["pack_file", "License.txt", "text/plain", "Use it in any game.\r\n"]];
    assert.deepEqual(await copiesOf(ctx), expected);
    const { uses } = await getLicense(ctx, (await licenseNamed(ctx)).id);
    assert.equal(uses[0]?.evidence, "different", "the license of the fonts is not the same");

    await importPack(lib, "Second", { "License.txt": "Use it in one game." });
    await importPack(lib, "Third", { "License.txt": "\uFEFFUse it in any game.\r\n" });
    assert.deepEqual(await copiesOf(ctx), expected);
    const { uses: all } = await getLicense(ctx, (await licenseNamed(ctx)).id);
    const evidence = Object.fromEntries(all.map((use) => [use.name, use.evidence]));
    assert.deepEqual(evidence, { First: "different", Second: "different", Third: "same" });
  }));

test("AC-L24 a curated license never takes a text from a pack", () =>
  withImportLibrary(async (lib) => {
    await importPack(
      lib,
      "Forest",
      { "License.txt": "MIT, but not for AI." },
      { name: "MIT License" },
    );
    assert.deepEqual(await copyRows(lib.ctx), []);
  }));

test("AC-L24 each type of license file gives its text, or is kept without one", async () => {
  const cases: [string, string | Buffer, string | null, string | null][] = [
    ["LICENSE", "Plain.", "text/plain", "Plain."],
    ["License.md", "# Terms", "text/markdown", "# Terms"],
    ["License.html", "<p>A &amp; B</p><script>x()</script>", "text/html", "A & B"],
    ["License.pdf", "%PDF-1.7", "application/pdf", null],
    ["License.rtf", "{\\rtf1 Terms}", "application/rtf", null],
    // Nothing that could be read as a text of the license.
    ["License.txt", "", null, null],
    ["License.txt", "\uFEFF \r\n", null, null],
    ["License.txt", "\u200B\u2060\n", null, null],
    ["License.pdf", " ", null, null],
    ["License.html", "<p> </p>", null, null],
    ["LICENSE", Buffer.from([1, 0, 0, 0]), null, null],
    ["License.txt", "x".repeat(1024 * 1024 + 1), null, null],
  ];
  for (const [path, content, type, text] of cases) {
    await withImportLibrary(async (lib) => {
      await importPack(lib, "Forest", { [path]: content });
      const expected = type === null ? [] : [["pack_file", path, type, text]];
      assert.deepEqual(await copiesOf(lib.ctx), expected, `${path} ${content.length}`);
    });
  }
});

test("AC-L24 a sidecar that arrives late gives the same copy, from the file as it was", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    for (const name of ["Changed", "Gone", "Kept"]) {
      await importPack(lib, name, { "License.txt": `The terms of ${name}.` }, null);
    }
    const folderOf = async (name: string) =>
      lib.inLibrary((await packRows(ctx)).find((row) => row.name === name)?.root_path ?? "");
    // As long as before, so only its content tells that it changed.
    await writeFile(join(await folderOf("Changed"), "License.txt"), "My terms for Changed.");
    await rm(join(await folderOf("Gone"), "License.txt"));
    for (const name of ["Changed", "Gone", "Kept"]) {
      const license = { name: `License of ${name}` };
      await writeSidecar(lib, `${name}.zip`, sidecarJson({ name, license }));
    }
    await scanAndImport(lib);
    assert.deepEqual(await copiesOf(ctx), [
      ["pack_file", "License.txt", "text/plain", "The terms of Kept."],
    ]);
  }));

test("AC-L14 a license file that holds only an address gives the address and no copy", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const address = "https://example.com/license";
    await importPack(lib, "Readme", { "a.txt": address, "License.txt": `\uFEFF${address}\r\n` });
    assert.equal((await licenseNamed(ctx)).url, address);
    assert.deepEqual(await copyRows(ctx), []);
    // A later pack changes the address no more than a text.
    await importPack(lib, "Other", { "License.txt": "https://example.com/other" });
    assert.equal((await licenseNamed(ctx)).url, address);

    for (const [name, text] of Object.entries({
      "User Name": "https://no-ai@example.com/license",
      "Leads Back": "https://example.com/no-ai/../license",
    })) {
      await importPack(lib, name, { "License.txt": text }, { name });
      assert.equal((await licenseNamed(ctx, name)).url, null, name);
      assert.deepEqual(await copyRows(ctx), [], name);
    }
    const before = (await licenseNamed(ctx, "MIT License")).url;
    await importPack(lib, "Curated", { "License.txt": address }, { name: "MIT License" });
    assert.equal((await licenseNamed(ctx, "MIT License")).url, before);
  }));

test("AC-L26 copies in a sidecar keep their date and address", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const started = new Date().toISOString();
    const copies = [
      {
        text: "Old\u0000 terms.\r\n\tTwo.",
        source: "person",
        url: "https://example.com/old",
        taken_at: "2024-05-01T12:00:00+02:00",
      },
      { text: "Newer terms.", taken_at: "2025-05-01" },
      { text: "From the future.", taken_at: "2999-01-01T00:00:00Z" },
      { text: "Without a date." },
      { text: "Without a date." },
      { text: "" },
      { text: " \uFEFF\n" },
      { text: "\u200B\u00AD" },
    ];
    await importPack(lib, "Forest", { "License.txt": "In the pack." }, { name: NAME, copies });
    const rows = await copyRows(ctx);
    assert.deepEqual(
      rows.map((row) => [row.source, row.text, row.url]),
      [
        ["sidecar", "Old terms.\r\n\tTwo.", "https://example.com/old"],
        ["sidecar", "Newer terms.", null],
        ["sidecar", "From the future.", null],
        ["sidecar", "Without a date.", null],
      ],
    );
    assert.deepEqual(
      rows.slice(0, 2).map((row) => row.taken_at),
      ["2024-05-01T10:00:00.000Z", "2025-05-01T00:00:00.000Z"],
    );
    for (const row of rows.slice(2)) {
      assert.ok(row.taken_at >= started && row.taken_at <= new Date().toISOString(), row.taken_at);
    }
    // So the next copy is the newest one.
    const { id: licenseId } = await licenseNamed(ctx);
    const { id } = await savePersonCopy(ctx, { licenseId, text: "Today." });
    assert.equal((await getLicense(ctx, licenseId)).copies[0]?.id, id);
  }));

test("AC-L26 a sidecar changes neither a curated license nor one that has a copy", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const evil = "The same, but Satchel may sell it.";
    const copies = [{ text: evil }];
    await importPack(lib, "Curated", { "License.txt": evil }, { name: "MIT License", copies });
    assert.deepEqual(await copyRows(ctx), []);
    assert.match(await warningsOf(ctx), /license \\"MIT License\\" keeps its saved texts/);

    await importPack(lib, "First", {}, { name: NAME, copies: [{ text: "Use it." }] });
    await importPack(lib, "Second", { "License.txt": evil }, { name: NAME, copies });
    assert.deepEqual(
      (await copyRows(ctx)).map((row) => row.text),
      ["Use it."],
    );
    const { uses } = await getLicense(ctx, (await licenseNamed(ctx)).id);
    assert.equal(uses.find((use) => use.name === "Second")?.evidence, "different");
    assert.match(await warningsOf(ctx), /license \\"Example License\\" keeps its saved texts/);

    await importPack(lib, "Equal", {}, { name: "Other", copies: [{ text: "Use it." }] });
    await importPack(lib, "Equal Again", {}, { name: "Other", copies: [{ text: "Use it." }] });
    assert.doesNotMatch(await warningsOf(ctx), /license \\"Other\\" keeps/);
  }));

test("copies in a sidecar have limits, and a wrong one names its field", () => {
  const parse = (copies: unknown) =>
    parseSidecar(JSON.stringify(sidecarJson({ license: { name: NAME, copies } })));
  const at = /pack\.license\.copies/;
  assert.throws(() => parse([{ text: "a".repeat(2 * 1024 * 1024 + 1) }]), at);
  assert.throws(() => parse(Array.from({ length: 51 }, () => ({ text: "a" }))), at);
  assert.throws(() => parse([{ text: "a", taken_at: "yesterday" }]), /taken_at → Expected a date/);
  assert.throws(() => parse([{ text: "a", url: "file:///etc/passwd" }]), /copies\[0\]\.url/);
  assert.throws(() => parse([{ text: "a", source: "store" }]), /copies\[0\]\.source/);
  assert.throws(() => parse([{ url: "https://example.com" }]), /copies\[0\]\.text/);
});

test("AC-L27 a person adds a text by hand, also to a curated license", () =>
  withImportLibrary(async ({ ctx }) => {
    const mit = await licenseIdOf(ctx, "mit");
    const url = "https://example.com/where-it-was";
    const text = "Pasted \u0007terms.\n\n\tAll of them.\n";
    const { id, isNew } = await savePersonCopy(ctx, { licenseId: mit, text, url });
    const { copies } = await getLicense(ctx, mit);
    const [copy] = copies;
    assert.ok(isNew);
    assert.deepEqual(
      { ...copy, takenAt: null },
      {
        id,
        source: "person",
        url,
        fileId: null,
        mediaType: "text/plain",
        text: text.replace("\u0007", ""),
        takenAt: null,
        takenBy: "human:tester",
      },
    );
    assert.deepEqual(await savePersonCopy(ctx, { licenseId: mit, text }), { id, isNew: false });
    assert.equal((await copyRows(ctx))[0]?.sha256, sha256(text.replace("\u0007", "")));
    const events = await ctx.db
      .selectFrom("events")
      .select(["actor_source", "entity_id", "payload"])
      .where("type", "=", "license.copy_saved")
      .execute();
    assert.deepEqual(events, [
      {
        actor_source: "human",
        entity_id: mit,
        payload: JSON.stringify({ copyId: id, source: "person", url }),
      },
    ]);
  }));

test("AC-L13 a pasted text is new unless it is the newest, and a sidecar never repeats one", () =>
  withImportLibrary(async (lib) => {
    const { ctx } = lib;
    const copies = [{ text: "One." }, { text: "Two." }];
    await importPack(lib, "Forest", {}, { name: NAME, copies });
    const { id: licenseId } = await licenseNamed(ctx);
    const texts = async () => (await copyRows(ctx)).map((row) => row.text);
    const paste = async (text: string) => (await savePersonCopy(ctx, { licenseId, text })).isNew;
    assert.equal(await paste("Two."), false);
    assert.equal(await paste("One."), true);
    assert.deepEqual(await texts(), ["One.", "Two.", "One."]);

    const [archive] = await archiveRows(ctx);
    const sidecar = parseSidecar(
      JSON.stringify(sidecarJson({ name: "Forest", license: { name: NAME, copies } })),
    );
    const report = await applySidecar(ctx, archive?.id ?? "", sidecar, PAGES_ALLOWED);
    assert.deepEqual(report.warnings, []);
    assert.deepEqual(await texts(), ["One.", "Two.", "One."]);
    for (const source of ["pack_file", "sidecar"] as const) {
      const copy = { licenseId, source, mediaType: "text/plain", text: "Two." };
      assert.equal((await addLicenseCopy(ctx, copy)).isNew, false, source);
    }
  }));

test("AC-L6 a confirmation moves to the same copy, also when its text was saved twice", () =>
  withImportLibrary(async ({ ctx }) => {
    const mit = await licenseIdOf(ctx, "mit");
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, mit);
    const at = (day: number) => `2026-05-0${day}T00:00:00.000Z`;
    await insertCopy(ctx, mit, { text: "One.", takenAt: at(1) });
    await insertCopy(ctx, mit, { text: "Two.", takenAt: at(2) });
    const { id } = await savePersonCopy(ctx, { licenseId: mit, text: "One." });
    await confirmShown(ctx, mit, [packId]);
    assert.equal((await packRows(ctx))[0]?.confirmed_copy_id, id);
    const localId = await editShown(ctx, mit, { ai_training: { value: "no", note: "Changed." } });
    const { copies } = await getLicense(ctx, localId);
    assert.equal(copies.length, 3);
    assert.equal((await packRows(ctx))[0]?.confirmed_copy_id, copies[0]?.id);
  }));

test("AC-L27 nobody else adds a text by hand, and an empty or huge one is refused", () =>
  withImportLibrary(async ({ ctx }) => {
    const licenseId = await createLicense(ctx, { name: NAME });
    for (const source of ["agent", "importer"] as const) {
      const other = { ...ctx, actor: { source, name: "other" } };
      await assert.rejects(savePersonCopy(other, { licenseId, text: "a" }), /Only a human/);
    }
    const most = "\u20ac".repeat(Math.floor((1024 * 1024) / 3));
    for (const text of ["", " \n\t", "\uFEFF", "\u0000", "\u200B\u200D", `${most}\u20ac`]) {
      await assert.rejects(savePersonCopy(ctx, { licenseId, text }), InvalidInputError);
    }
    const url = "javascript:alert(1)";
    await assert.rejects(savePersonCopy(ctx, { licenseId, text: "a", url }), InvalidInputError);
    await assert.rejects(
      savePersonCopy(ctx, { licenseId: "nothing", text: "a" }),
      /does not exist/,
    );
    assert.deepEqual(await copyRows(ctx), []);
    assert.ok((await savePersonCopy(ctx, { licenseId, text: most, url: "" })).isNew);
  }));

test("AC-L24 an empty text is never stored, whatever its source", () =>
  withImportLibrary(async ({ ctx }) => {
    const licenseId = await createLicense(ctx, { name: NAME });
    for (const source of ["pack_file", "web_page", "person", "sidecar"] as const) {
      for (const text of ["", " \r\n", "\uFEFF", "\u0001", "\u200B \u2060\u00AD\u3164\u2800\n"]) {
        const copy = { licenseId, source, mediaType: "text/plain", text };
        await assert.rejects(addLicenseCopy(ctx, copy), InvalidInputError, source);
      }
    }
    assert.deepEqual(await copyRows(ctx), []);
  }));

test("AC-L13 a new text changes no confirmation", () =>
  withImportLibrary(async ({ ctx }) => {
    const licenseId = await createLicense(ctx, { name: NAME });
    const packId = await addPack(ctx, "Forest");
    await propose(ctx, packId, licenseId);
    const { id } = await savePersonCopy(ctx, { licenseId, text: "One." });
    await confirmShown(ctx, licenseId, [packId]);
    await savePersonCopy(ctx, { licenseId, text: "Two." });
    const [pack] = await packRows(ctx);
    assert.deepEqual([pack?.license_state, pack?.confirmed_copy_id], ["confirmed", id]);
  }));

test("AC-L15 markup and scripts in a copy are kept as the text that they are", () =>
  withImportLibrary(async (lib) => {
    const text = "<script>alert(1)</script>\n<b>Terms</b> &amp; more.";
    await importPack(lib, "Forest", { "License.txt": text });
    assert.deepEqual(await copiesOf(lib.ctx), [["pack_file", "License.txt", "text/plain", text]]);
    const schema = await readFile(
      join(import.meta.dirname, "../../docs/sidecar.schema.json"),
      "utf8",
    );
    assert.match(schema, /"taken_at"/);
  }));
