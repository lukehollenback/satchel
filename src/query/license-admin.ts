import { createHash } from "node:crypto";

import { sql } from "kysely";

import { assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { DatabaseSchema } from "../db/schema.ts";
import {
  LICENSE_TERMS,
  type LicenseTermKey,
  type LicenseTermValue,
} from "../rules/license-terms.ts";
import { naturalSortKey } from "../rules/search-words.ts";
import { inChunks } from "./chunks.ts";
import { recordProvenance } from "./fields.ts";
import { type LicenseCopyView, listLicenseCopies, listNewestCopyIds } from "./license-copies.ts";
import { compareEvidence, type LicenseEvidence } from "./license-evidence.ts";
import {
  findLicenseByName,
  insertLicense,
  type LicenseState,
  setPackLicense,
  type TermStatements,
} from "./licenses.ts";
import { refreshLicenseStates } from "./search-index.ts";

const MAX_PACKS_NAMED = 3;

/** The library no longer is as the person saw it, or a name is taken. Nothing was changed. */
export class LicenseConflictError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LicenseConflictError";
  }
}

export interface LicenseTermView {
  readonly key: LicenseTermKey;
  readonly label: string;
  readonly question: string;
  readonly value: LicenseTermValue;
  readonly note: string | null;
  readonly sourceText: string | null;
}

export interface LicenseSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly url: string | null;
  readonly isCurated: boolean;
  /** Packs that have it, also when only some of their assets do. */
  readonly packs: { readonly confirmed: number; readonly proposed: number };
  readonly hasCopy: boolean;
  /**
   * Changes with everything that a page shows about the license itself, and with nothing else: its
   * name, address, terms and newest copy. A confirmation names the one that the person saw.
   */
  readonly revision: string;
  /** All ten, in the order of the spec. */
  readonly terms: readonly LicenseTermView[];
}

/** A pack that has a license, as its own or on some of its assets (spec §7). */
export interface LicenseUse {
  readonly packId: string;
  readonly name: string;
  /** `confirmed` only when the license is confirmed everywhere in the pack. */
  readonly state: Exclude<LicenseState, "unknown">;
  /** False when only single assets have it, and the pack has another license or none. */
  readonly isPackLicense: boolean;
  readonly evidence: LicenseEvidence;
  /** Assets that have the license themselves. */
  readonly assetOverrides: number;
}

export interface LicenseDetails extends LicenseSummary {
  readonly uses: readonly LicenseUse[];
  readonly copies: readonly LicenseCopyView[];
}

/** Every license in the catalog, by name. */
export async function listLicenses(ctx: Context): Promise<readonly LicenseSummary[]> {
  const licenses = await ctx.db.selectFrom("licenses").selectAll().execute();
  const terms = Map.groupBy(await listTerms(ctx), (row) => row.license_id);
  const uses = Map.groupBy(await listUses(ctx), (use) => use.licenseId);
  const copyIds = await listNewestCopyIds(ctx);
  return sortByName(
    licenses.map((license) => {
      const { id } = license;
      return toSummary(license, terms.get(id) ?? [], uses.get(id) ?? [], copyIds.get(id) ?? null);
    }),
  );
}

/** One license with the packs that have it, by name, and its saved copies, the newest first. */
export async function getLicense(ctx: Context, id: string): Promise<LicenseDetails> {
  const license = await getLicenseRow(ctx, id);
  const uses = await listUses(ctx, id);
  const copies = await listLicenseCopies(ctx, id);
  const packIds = uses.map((use) => use.packId);
  const evidence = await compareEvidence(ctx, id, packIds);
  return {
    ...toSummary(license, await listTerms(ctx, id), uses, copies[0]?.id ?? null),
    uses: sortByName(uses).map(({ licenseId, ...use }) => ({
      ...use,
      evidence: evidence.get(use.packId) ?? "none",
    })),
    copies,
  };
}

/** What a person says about terms. A note that is left out stays, and an empty one removes it. */
export type LicenseTermChanges = Readonly<
  Partial<
    Record<
      LicenseTermKey,
      { readonly value: LicenseTermValue; readonly note?: string | null | undefined }
    >
  >
>;

export interface LicenseInput {
  readonly name: string;
  readonly url?: string | null | undefined;
  readonly terms?: LicenseTermChanges | undefined;
}

/** Adds a local license to the catalog, and returns its id. */
export async function createLicense(
  ctx: Context,
  { name, url, terms = {} }: LicenseInput,
): Promise<string> {
  assertHuman(ctx, "create a license");
  return inTransaction(ctx, async (tx) => {
    const existing = await findLicenseByName(tx, name);
    if (existing) {
      throw new LicenseConflictError(
        `The name "${name}" already means the license "${existing.name}". Choose another name.`,
      );
    }
    const id = await insertLicense(tx, { name, url }, terms);
    await tx.events.record(tx, {
      type: "license.created",
      entity: "license",
      entityId: id,
      payload: { name },
    });
    return id;
  });
}

/**
 * Changes terms of a license, and returns the id of the license that now has them. That is a new
 * local copy when the license is curated, and everything that had the curated one moves to it
 * (AC-L6). Confirmations stay, because only a person can come here (spec §7).
 */
export async function editLicenseTerms(
  ctx: Context,
  id: string,
  terms: LicenseTermChanges,
): Promise<string> {
  assertHuman(ctx, "edit the terms of a license");
  return inTransaction(ctx, async (tx) => {
    const license = await getLicenseRow(tx, id);
    const changes = toTermViews(await listTerms(tx, id)).flatMap((term) => {
      const { key, value, note, sourceText } = term;
      const given = terms[key];
      if (!given) return [];
      const to = {
        value: given.value,
        note: given.note === undefined ? note : given.note || null,
        // The quote supported the old value, and beside another one it could contradict it.
        sourceText: given.value === value ? sourceText : null,
      };
      if (to.value === value && to.note === note) return [];
      return [{ key, from: { value, note, sourceText }, to }];
    });
    if (changes.length === 0) return id;

    const holderId = license.is_curated ? await moveToLocalCopy(tx, license) : id;
    for (const { key, to } of changes) {
      await tx.db
        .updateTable("license_terms")
        .set({
          value: to.value,
          note: to.note,
          source_text: to.sourceText,
          ...touchStamp(tx),
        })
        .where("license_id", "=", holderId)
        .where("term_key", "=", key)
        .execute();
    }
    await tx.events.record(tx, {
      type: "license.edited",
      entity: "license",
      entityId: holderId,
      payload: {
        copiedFrom: holderId === id ? null : id,
        terms: Object.fromEntries(changes.map(({ key, from, to }) => [key, { from, to }])),
      },
    });
    return holderId;
  });
}

/**
 * Gives packs another license, which a person then has to confirm. That holds for a pack that had
 * the same one confirmed too. Assets with a license of their own keep it.
 */
export async function assignLicense(
  ctx: Context,
  packIds: readonly string[],
  licenseId: string,
): Promise<void> {
  assertHuman(ctx, "assign a license");
  await inTransaction(ctx, async (tx) => {
    await getLicenseRow(tx, licenseId);
    const changed: string[] = [];
    for (const pack of await listPackLicenses(tx, [...new Set(packIds)])) {
      const { id, licenseId: previousLicenseId, state: previousState } = pack;
      if (previousLicenseId === licenseId && previousState === "proposed" && pack.isByHuman) {
        continue;
      }
      await setPackLicense(tx, id, licenseId, "proposed");
      await tx.events.record(tx, {
        type: "license.assigned",
        entity: "pack",
        entityId: id,
        payload: { licenseId, previousLicenseId, previousState },
      });
      changed.push(id);
    }
    await recordProvenance(tx, "pack", changed, ["license"]);
    await refreshLicenseStates(tx, changed);
  });
}

/** What a person confirms, as the page showed it to them. */
export interface LicenseConfirmation {
  readonly licenseId: string;
  readonly revision: string;
  readonly packs: readonly Pick<LicenseUse, "packId" | "isPackLicense">[];
}

/**
 * Confirms a license for these packs and no others, with the assets in them that have it
 * themselves. It is refused as a whole when the license changed, or when one of the packs has it in
 * another way, because the person saw something else then. Returns how many packs changed.
 */
export async function confirmLicense(
  ctx: Context,
  { licenseId, revision, packs: shown }: LicenseConfirmation,
): Promise<{ readonly confirmed: number }> {
  assertHuman(ctx, "confirm a license");
  return inTransaction(ctx, async (tx) => {
    const license = await getLicenseRow(tx, licenseId);
    const copyId = (await listNewestCopyIds(tx, licenseId)).get(licenseId) ?? null;
    if (revisionOf(license, toTermViews(await listTerms(tx, licenseId)), copyId) !== revision) {
      throw new LicenseConflictError(
        `The license "${license.name}" changed since the page was opened, so nothing was confirmed. Look at it again.`,
      );
    }
    const uses = new Map((await listUses(tx, licenseId)).map((use) => [use.packId, use]));
    await assertAsShown(tx, license.name, shown, uses);
    const ids = [...new Set(shown.map((pack) => pack.packId))];
    const packs = await confirmRows(tx, "pack", licenseId, ids, copyId);
    const assets = await confirmRows(tx, "asset", licenseId, ids, copyId);
    const changed = new Set([...packs, ...assets]);
    const confirmed = ids.filter((id) => changed.has(id));
    for (const id of confirmed) {
      const use = uses.get(id);
      await tx.events.record(tx, {
        type: "license.confirmed",
        entity: "pack",
        entityId: id,
        payload: {
          licenseId,
          copyId,
          isPackLicense: use?.isPackLicense,
          assetOverrides: use?.assetOverrides,
        },
      });
    }
    await refreshLicenseStates(tx, confirmed);
    return { confirmed: confirmed.length };
  });
}

/** Refuses packs that have the license in another way than the person saw, or not at all. */
async function assertAsShown(
  ctx: Context,
  licenseName: string,
  shown: LicenseConfirmation["packs"],
  uses: ReadonlyMap<string, UseRow>,
): Promise<void> {
  const changed = shown.filter(
    ({ packId, isPackLicense }) => uses.get(packId)?.isPackLicense !== isPackLicense,
  );
  if (changed.length === 0) return;
  const packIds = [...new Set(changed.map((pack) => pack.packId))];
  const names = (await listPackLicenses(ctx, packIds)).map((pack) => `"${pack.name}"`);
  const more = names.length > MAX_PACKS_NAMED ? ` and ${names.length - MAX_PACKS_NAMED} more` : "";
  throw new LicenseConflictError(
    `These packs no longer have the license "${licenseName}" as the page showed it: ${names.slice(0, MAX_PACKS_NAMED).join(", ")}${more}. So nothing was confirmed.`,
  );
}

/**
 * Confirms the license on the packs, or on the assets in them that have it themselves, and gives
 * the packs in which something changed. What a person already confirmed with the newest copy stays
 * as it is.
 */
async function confirmRows(
  ctx: Context,
  entity: "pack" | "asset",
  licenseId: string,
  packIds: readonly string[],
  copyId: string | null,
): Promise<readonly string[]> {
  const table = sql.table(entity === "pack" ? "packs" : "assets");
  const packId = sql.ref(entity === "pack" ? "id" : "pack_id");
  const { updated_at, updated_by } = touchStamp(ctx);
  const changed: { id: string; packId: string }[] = [];
  for (const chunk of inChunks(packIds)) {
    const { rows } = await sql<{ id: string; packId: string }>`
      UPDATE ${table}
      SET license_state = 'confirmed', confirmed_copy_id = ${copyId},
        updated_at = ${updated_at}, updated_by = ${updated_by}
      WHERE ${packId} IN (${sql.join(chunk)}) AND license_id = ${licenseId} AND (
        license_state IS NOT 'confirmed' OR confirmed_copy_id IS NOT ${copyId}
        OR NOT EXISTS (
          SELECT 1 FROM provenance
          WHERE entity = ${entity} AND entity_id = ${table}.id
            AND field = 'license' AND source = 'human'
        )
      )
      RETURNING id, ${packId} AS "packId"
    `.execute(ctx.db);
    changed.push(...rows);
  }
  // A person stands behind it now, so no later grouping may name who proposed it (AC-S11).
  await recordProvenance(
    ctx,
    entity,
    changed.map((row) => row.id),
    ["license"],
  );
  return changed.map((row) => row.packId);
}

type LicenseRecord = Awaited<ReturnType<typeof getLicenseRow>>;

async function getLicenseRow(ctx: Context, id: string) {
  const row = await ctx.db
    .selectFrom("licenses")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row) throw new Error(`The license "${id}" does not exist.`);
  return row;
}

interface PackLicense {
  readonly id: string;
  readonly name: string;
  readonly licenseId: string | null;
  readonly state: string;
  readonly isByHuman: boolean;
}

/** The license of each of these packs, in the same order. All of them must exist. */
async function listPackLicenses(
  ctx: Context,
  ids: readonly string[],
): Promise<readonly PackLicense[]> {
  const found = new Map<string, PackLicense>();
  for (const chunk of inChunks(ids)) {
    const rows = await ctx.db
      .selectFrom("packs")
      .leftJoin("provenance", (join) =>
        join
          .onRef("provenance.entity_id", "=", "packs.id")
          .on("provenance.entity", "=", "pack")
          .on("provenance.field", "=", "license"),
      )
      .select([
        "packs.id",
        "packs.name",
        "packs.license_id as licenseId",
        "packs.license_state as state",
        "provenance.source",
      ])
      .where("packs.id", "in", chunk)
      .execute();
    for (const { source, ...row } of rows) {
      found.set(row.id, { ...row, isByHuman: source === "human" });
    }
  }
  return ids.map((id) => {
    const pack = found.get(id);
    if (!pack) throw new Error(`The pack "${id}" does not exist.`);
    return pack;
  });
}

interface UseRow extends Omit<LicenseUse, "evidence"> {
  readonly licenseId: string;
}

/** Which packs have which license, or have this one. */
async function listUses(ctx: Context, licenseId?: string): Promise<readonly UseRow[]> {
  const isWanted = licenseId === undefined ? sql`IS NOT NULL` : sql`= ${licenseId}`;
  const { rows } = await sql<{
    licenseId: string;
    packId: string;
    name: string;
    isPackLicense: number;
    isConfirmed: number;
    assetOverrides: number;
  }>`
    SELECT uses.license_id AS "licenseId", packs.id AS "packId", packs.name,
      max(is_pack_license) AS "isPackLicense", min(is_confirmed) AS "isConfirmed",
      sum(overrides) AS "assetOverrides"
    FROM (
      SELECT license_id, id AS pack_id, 1 AS is_pack_license,
        license_state IS 'confirmed' AS is_confirmed, 0 AS overrides
      FROM packs WHERE license_id ${isWanted}
      UNION ALL
      SELECT license_id, pack_id, 0, min(license_state IS 'confirmed'), count(*)
      FROM assets WHERE license_id ${isWanted} GROUP BY license_id, pack_id
    ) AS uses
    JOIN packs ON packs.id = uses.pack_id
    GROUP BY uses.license_id, packs.id
  `.execute(ctx.db);
  return rows.map(({ isPackLicense, isConfirmed, ...use }) => ({
    ...use,
    isPackLicense: isPackLicense === 1,
    state: isConfirmed === 1 ? "confirmed" : "proposed",
  }));
}

type TermRow = Pick<
  DatabaseSchema["license_terms"],
  "license_id" | "term_key" | "value" | "note" | "source_text"
>;

function listTerms(ctx: Context, licenseId?: string): Promise<TermRow[]> {
  return ctx.db
    .selectFrom("license_terms")
    .select(["license_id", "term_key", "value", "note", "source_text"])
    .$if(licenseId !== undefined, (query) => query.where("license_id", "=", licenseId ?? ""))
    .execute();
}

function toTermViews(rows: readonly TermRow[]): readonly LicenseTermView[] {
  const byKey = new Map(rows.map((row) => [row.term_key, row]));
  return LICENSE_TERMS.map(({ key, label, question }) => {
    const row = byKey.get(key);
    if (!row) throw new Error(`The term "${key}" is missing from a license.`);
    const value = row.value as LicenseTermValue;
    return { key, label, question, value, note: row.note, sourceText: row.source_text };
  });
}

function toSummary(
  { id, slug, name, url, is_curated }: LicenseRecord,
  terms: readonly TermRow[],
  uses: readonly UseRow[],
  newestCopyId: string | null,
): LicenseSummary {
  const confirmed = uses.filter((use) => use.state === "confirmed").length;
  const views = toTermViews(terms);
  return {
    id,
    slug,
    name,
    url,
    isCurated: is_curated === 1,
    packs: { confirmed, proposed: uses.length - confirmed },
    hasCopy: newestCopyId !== null,
    revision: revisionOf({ name, url }, views, newestCopyId),
    terms: views,
  };
}

function revisionOf(
  { name, url }: Pick<LicenseRecord, "name" | "url">,
  terms: readonly LicenseTermView[],
  newestCopyId: string | null,
): string {
  const statements = terms.map(({ key, value, note, sourceText }) => [
    key,
    value,
    note,
    sourceText,
  ]);
  return createHash("sha256")
    .update(JSON.stringify([name, url, statements, newestCopyId]))
    .digest("hex");
}

function sortByName<T extends { readonly name: string }>(items: readonly T[]): readonly T[] {
  return items
    .map((item) => ({ item, key: naturalSortKey(item.name) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ item }) => item);
}

/** Makes a local license with all that the curated one has, and moves its packs there. */
async function moveToLocalCopy(ctx: Context, license: LicenseRecord): Promise<string> {
  const terms: TermStatements = Object.fromEntries(
    toTermViews(await listTerms(ctx, license.id)).map(({ key, ...term }) => [key, term]),
  );
  const name = await findFreeCopyName(ctx, license.name);
  const localId = await insertLicense(ctx, { ...license, name, slug: null }, terms);
  await duplicateCopies(ctx, license.id, localId);

  const stamp = touchStamp(ctx);
  for (const table of ["packs", "assets"] as const) {
    // A confirmation goes on to point at the text that the person saw.
    await sql`
      UPDATE ${sql.table(table)}
      SET license_id = ${localId}, updated_at = ${stamp.updated_at},
        updated_by = ${stamp.updated_by},
        confirmed_copy_id = (
          SELECT moved.id FROM license_copies AS seen
          JOIN license_copies AS moved ON moved.sha256 = seen.sha256
          WHERE seen.id = confirmed_copy_id AND moved.license_id = ${localId}
        )
      WHERE license_id = ${license.id}
    `.execute(ctx.db);
  }
  await ctx.db
    .updateTable("entitlements")
    .set({ license_id: localId, ...stamp })
    .where("license_id", "=", license.id)
    .execute();
  return localId;
}

async function findFreeCopyName(ctx: Context, name: string): Promise<string> {
  for (let number = 1; ; number += 1) {
    const candidate = `${name} (local copy${number === 1 ? "" : ` ${number}`})`;
    if (!(await findLicenseByName(ctx, candidate))) return candidate;
  }
}

async function duplicateCopies(ctx: Context, fromId: string, toId: string): Promise<void> {
  const copies = await ctx.db
    .selectFrom("license_copies")
    .selectAll()
    .where("license_id", "=", fromId)
    .orderBy("id")
    .execute();
  for (const copy of copies) {
    await ctx.db
      .insertInto("license_copies")
      .values({ ...copy, id: ctx.newId(), license_id: toId, ...auditStamp(ctx) })
      .execute();
  }
}
