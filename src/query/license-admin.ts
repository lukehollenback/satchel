import { type Selectable, sql } from "kysely";

import { assertHuman, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { DatabaseSchema, LicensesTable } from "../db/schema.ts";
import {
  LICENSE_TERMS,
  type LicenseTermKey,
  type LicenseTermValue,
} from "../rules/license-terms.ts";
import { sortNaturally } from "../rules/search-words.ts";
import { isWebAddress } from "../rules/web-address.ts";
import { inChunks } from "./chunks.ts";
import { InvalidInputError, NotFoundError } from "./errors.ts";
import { recordProvenance } from "./fields.ts";
import {
  addLicenseCopy,
  type LicenseCopyView,
  listLicenseCopies,
  listNewestCopyIds,
} from "./license-copies.ts";
import {
  enqueueNewLicenseCopies,
  enqueueRequestedCopy,
  getVisitState,
  isLicenseUsed,
  type PageReading,
  type VisitState,
} from "./license-copy-jobs.ts";
import { moveToLocalCopy } from "./license-local-copy.ts";
import { describeUses, type LicenseUse, listUses, type StoredUse } from "./license-uses.ts";
import { findLicenseByName, insertLicense, setPackLicense } from "./licenses.ts";
import { revisionOf } from "./revision.ts";
import { refreshLicenseStates } from "./search-index.ts";

const MAX_PACKS_NAMED = 3;
/** Far more than any license text. A page that is pasted whole can be large. */
const MAX_PASTED_BYTES = 1024 * 1024;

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
   * Changes with what a page shows about the license itself: its name, address, terms and newest
   * copy, and whether a curated one has any packs, because an edit takes those along. Edits and
   * confirmations name the one that the person saw.
   */
  readonly revision: string;
  /** All ten, in the order of the spec. */
  readonly terms: readonly LicenseTermView[];
}

export interface LicenseDetails extends LicenseSummary, VisitState {
  readonly uses: readonly LicenseUse[];
  readonly copies: readonly LicenseCopyView[];
}

/** Every license in the catalog, by name. */
export async function listLicenses(ctx: Context): Promise<readonly LicenseSummary[]> {
  const licenses = await ctx.db.selectFrom("licenses").selectAll().execute();
  const terms = Map.groupBy(await listTerms(ctx), (row) => row.license_id);
  const uses = Map.groupBy(await listUses(ctx), (use) => use.licenseId);
  const copyIds = await listNewestCopyIds(ctx);
  return sortNaturally(
    licenses.map((license) => {
      const { id } = license;
      return toSummary(license, terms.get(id) ?? [], uses.get(id) ?? [], copyIds.get(id) ?? null);
    }),
    (license) => license.name,
  );
}

/** One license with the packs that have it, by name, and its saved copies, the newest first. */
export async function getLicense(ctx: Context, id: string): Promise<LicenseDetails> {
  const copies = await listLicenseCopies(ctx, id);
  // The revision has to be about the copies that are returned, so they are not read again.
  const { summary, uses } = await readLicense(ctx, id, copies[0]?.id ?? null);
  return {
    ...summary,
    uses: sortNaturally(await describeUses(ctx, id, uses), (use) => use.name),
    copies,
    ...(await getVisitState(ctx, id)),
  };
}

interface LicenseReading {
  readonly license: Selectable<LicensesTable>;
  readonly summary: LicenseSummary;
  readonly uses: readonly StoredUse[];
}

async function readLicense(
  ctx: Context,
  id: string,
  newestCopyId: string | null,
): Promise<LicenseReading> {
  const license = await getLicenseRow(ctx, id);
  const uses = await listUses(ctx, id);
  const summary = toSummary(license, await listTerms(ctx, id), uses, newestCopyId);
  return { license, summary, uses };
}

/** Refuses a change when the person saw another revision. `outcome` says what did not happen. */
function assertRevision({ name, revision }: LicenseSummary, shown: string, outcome: string): void {
  if (revision === shown) return;
  throw new LicenseConflictError(
    `The license "${name}" changed since the page was opened, so ${outcome}. Look at it again.`,
  );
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

/** Changes to the terms of a license, as a person saw it. */
export interface LicenseEdit {
  readonly licenseId: string;
  readonly revision: string;
  readonly terms: LicenseTermChanges;
}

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
  assertWebAddress(url);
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

/** Refuses what no sidecar could give either. None and an empty one mean that there is none. */
function assertWebAddress(url: string | null | undefined): void {
  if (!url || isWebAddress(url)) return;
  throw new InvalidInputError(
    "The address has to start with http:// or https:// and be at most 2,048 characters long.",
  );
}

/**
 * Changes terms of a license, and returns the id of the license that now has them. That is a new
 * local copy when the license is curated, and everything that had the curated one moves to it
 * (AC-L6). Confirmations stay, because only a person can come here (spec §7). An edit from a page
 * that is out of date is refused, so that it cannot undo a newer one (AC-L21).
 */
export async function editLicenseTerms(
  ctx: Context,
  { licenseId: id, revision, terms }: LicenseEdit,
  reading: PageReading,
): Promise<string> {
  assertHuman(ctx, "edit the terms of a license");
  return inTransaction(ctx, async (tx) => {
    const copyId = (await listNewestCopyIds(tx, id)).get(id) ?? null;
    const { license, summary } = await readLicense(tx, id, copyId);
    assertRevision(summary, revision, "nothing was saved");
    const changes = summary.terms.flatMap((term) => {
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

    const holderId = summary.isCurated
      ? await moveToLocalCopy(
          tx,
          license,
          Object.fromEntries(summary.terms.map(({ key, ...term }) => [key, term])),
        )
      : id;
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
    // A visit that waits for the curated license finds no pack there any more.
    if (holderId !== id) await enqueueNewLicenseCopies(tx, { licenseId: holderId }, reading);
    return holderId;
  });
}

/**
 * Gives packs another license, which a person then has to confirm. That holds for a pack that had
 * the same one confirmed too. Assets with a license of their own keep it. When the page of the
 * license was never read and may be, a visit is queued, so the caller must wake the runner
 * afterwards. With the license that the person saw, or null for none, it is refused as a whole when
 * a pack has another one by now (AC-U61).
 */
export async function assignLicense(
  ctx: Context,
  packIds: readonly string[],
  licenseId: string,
  reading: PageReading,
  seenLicenseId?: string | null,
): Promise<void> {
  assertHuman(ctx, "assign a license");
  await inTransaction(ctx, async (tx) => {
    await getLicenseRow(tx, licenseId);
    const changed: string[] = [];
    const packs = await listPackLicenses(tx, [...new Set(packIds)]);
    assertImported(packs);
    const others = packs.filter((pack) => pack.licenseId !== seenLicenseId);
    if (seenLicenseId !== undefined && others.length > 0) {
      throw new LicenseConflictError(
        `These packs have another license than the page showed: ${namePacks(others)}. So nothing was changed.`,
      );
    }
    for (const pack of packs) {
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
    if (changed.length > 0) await enqueueNewLicenseCopies(tx, { licenseId }, reading);
  });
}

/** A text that a person adds by hand, with the address that it came from. */
export interface PersonCopy {
  readonly licenseId: string;
  readonly text: string;
  readonly url?: string | null | undefined;
}

/** Saves a text that a person pasted or uploaded, for any license (AC-L27). */
export async function savePersonCopy(
  ctx: Context,
  { licenseId, text, url }: PersonCopy,
): Promise<{ readonly id: string; readonly isNew: boolean }> {
  assertHuman(ctx, "add the text of a license");
  assertWebAddress(url);
  if (Buffer.byteLength(text) > MAX_PASTED_BYTES) {
    throw new InvalidInputError("The license text is larger than 1 MiB.");
  }
  return inTransaction(ctx, async (tx) => {
    await getLicenseRow(tx, licenseId);
    const mediaType = "text/plain";
    return addLicenseCopy(tx, { licenseId, source: "person", url, mediaType, text });
  });
}

/**
 * Asks for the page of a license again, whatever is known about it ("Check for Changes"). The caller
 * must wake the runner afterwards. A text that changed becomes a new copy beside the others. When no
 * page may be read it is refused, because the request would otherwise wait without a word.
 */
export async function requestLicenseCopy(
  ctx: Context,
  licenseId: string,
  { licenseFetch }: PageReading,
): Promise<void> {
  assertHuman(ctx, "ask for the page of a license");
  if (!licenseFetch) {
    throw new InvalidInputError(
      "Satchel reads no license pages, because it runs with LICENSE_FETCH=false. Add the text by hand, or turn the setting on.",
    );
  }
  await inTransaction(ctx, async (tx) => {
    const { name, url } = await getLicenseRow(tx, licenseId);
    if (url === null) {
      throw new InvalidInputError(`The license "${name}" has no web address to read.`);
    }
    if (!(await isLicenseUsed(tx, licenseId))) {
      throw new InvalidInputError(`No pack has the license "${name}", so its page is not read.`);
    }
    await enqueueRequestedCopy(tx, licenseId);
  });
}

/** What a person confirms, as the page showed it to them. */
export interface LicenseConfirmation {
  readonly licenseId: string;
  readonly revision: string;
  readonly packs: readonly Pick<LicenseUse, "packId" | "revision">[];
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
    const copyId = (await listNewestCopyIds(tx, licenseId)).get(licenseId) ?? null;
    const { summary, uses: allUses } = await readLicense(tx, licenseId, copyId);
    const ids = [...new Set(shown.map((pack) => pack.packId))];
    const chosen = await listPackLicenses(tx, ids);
    assertImported(chosen);
    const wanted = new Set(ids);
    const described = await describeUses(
      tx,
      licenseId,
      allUses.filter((use) => wanted.has(use.packId)),
    );
    const uses = new Map(described.map((use) => [use.packId, use]));
    // The packs come first, because their names tell the person more.
    assertAsShown(summary.name, chosen, shown, uses);
    assertRevision(summary, revision, "nothing was confirmed");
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
function assertAsShown(
  licenseName: string,
  chosen: readonly PackLicense[],
  shown: LicenseConfirmation["packs"],
  uses: ReadonlyMap<string, LicenseUse>,
): void {
  const changed = new Set(
    shown
      .filter(({ packId, revision }) => uses.get(packId)?.revision !== revision)
      .map((pack) => pack.packId),
  );
  if (changed.size === 0) return;
  throw new LicenseConflictError(
    `These packs no longer have the license "${licenseName}" as the page showed it: ${namePacks(chosen.filter((pack) => changed.has(pack.id)))}. So nothing was confirmed.`,
  );
}

/** Nobody can have seen the files of a pack that is still waiting for its import (AC-L22). */
function assertImported(packs: readonly PackLicense[]): void {
  const staged = packs.filter((pack) => pack.status === "staged");
  if (staged.length === 0) return;
  throw new LicenseConflictError(
    `These packs are not imported yet: ${namePacks(staged)}. So nothing was changed.`,
  );
}

function namePacks(packs: readonly PackLicense[]): string {
  const names = packs.slice(0, MAX_PACKS_NAMED).map((pack) => `"${pack.name}"`);
  const more = packs.length - names.length;
  return `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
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

async function getLicenseRow(ctx: Context, id: string): Promise<Selectable<LicensesTable>> {
  const row = await ctx.db
    .selectFrom("licenses")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row) throw new NotFoundError("license", id);
  return row;
}

interface PackLicense {
  readonly id: string;
  readonly name: string;
  readonly licenseId: string | null;
  readonly state: string;
  readonly status: string;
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
        "packs.status",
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
    if (!pack) throw new NotFoundError("pack", id);
    return pack;
  });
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
  { id, slug, name, url, is_curated }: Selectable<LicensesTable>,
  terms: readonly TermRow[],
  uses: readonly StoredUse[],
  newestCopyId: string | null,
): LicenseSummary {
  const confirmed = uses.filter((use) => use.state === "confirmed").length;
  const views = toTermViews(terms);
  const statements = views.map(({ key, value, note, sourceText }) => [
    key,
    value,
    note,
    sourceText,
  ]);
  const hasPacks = is_curated === 1 ? uses.length > 0 : null;
  return {
    id,
    slug,
    name,
    url,
    isCurated: is_curated === 1,
    packs: { confirmed, proposed: uses.length - confirmed },
    hasCopy: newestCopyId !== null,
    revision: revisionOf([name, url, statements, newestCopyId, hasPacks]),
    terms: views,
  };
}
