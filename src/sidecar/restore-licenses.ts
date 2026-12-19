import { isDeepStrictEqual } from "node:util";
import { sql } from "kysely";

import { actorLabel, auditStamp, type Context, touchStamp } from "../context.ts";
import { keepFormerName, readFormerNames } from "../query/former-names.ts";
import { hashText } from "../query/license-copies.ts";
import { findFreeCopyName } from "../query/license-local-copy.ts";
import {
  detailsOf,
  findLicenseWithName,
  findNamedLicense,
  insertLicense,
  type LicenseState,
} from "../query/licenses.ts";
import {
  type CopyRecord,
  type LicenseChoice,
  type LicenseRecord,
  readLicenses,
  type TermRecord,
} from "../query/pack-record.ts";
import { LICENSE_TERMS, type LicenseTermKey } from "../rules/license-terms.ts";
import { isBlank } from "../rules/plain-text.ts";
import { foldName } from "../rules/words.ts";
import { copiesOf, findDetails, withDetails } from "./references.ts";
import type { UnusedPath, UnusedReason } from "./restore-groups.ts";
import { toPastTime } from "./restore-statements.ts";
import type { Sidecar, SidecarCopy, SidecarLicense, SidecarLicenseDetails } from "./schema.ts";

/** A term that nobody stated. */
export const NO_TERM: TermRecord = { value: "unknown", note: null, sourceText: null };

export const LICENSE_DETAILS = [
  "name",
  "version",
  "publisher",
  "spdx_id",
  "url",
  "credit_text",
] as const;

/** What has to be known about a license that gets other terms or details. */
export interface ChangedLicense {
  /** Every other pack that has it, with each state that it has there. */
  readonly holders: readonly Holder[];
  /** The terms and details that a person wrote last. */
  readonly personal: ReadonlySet<string>;
  readonly hasNewAddress: boolean;
}

/** A pack that has a license, as its own or on some of its assets, in this state. */
export interface Holder {
  readonly packId: string;
  readonly state: string;
}

/** What the restore of a license needs to know about a file of the pack. */
export interface LicenseFile {
  readonly id: string;
  readonly sha256: string;
}

/** A license that the sidecar names, in the library. */
interface Restored {
  readonly id: string;
  /** Where each copy of the sidecar is now. One that says nothing is null. */
  readonly copyIds: readonly (string | null)[];
}

/**
 * Makes the licenses that a sidecar names what it says (spec §6.4). First every license is taken
 * over with `take`. Only then `choose` can tell which confirmations hold, because a confirmation is
 * worth nothing for other terms than it was given for (AC-S21).
 */
export class LicenseRestore {
  /** Every license of the library that the sidecar names, as it was before. */
  readonly known = new Map<string, LicenseRecord>();
  /** Those that got other terms or details. */
  readonly changed = new Map<string, ChangedLicense>();
  /** Licenses that got a copy, or whose copy got another source. */
  readonly copied = new Set<string>();
  /** Other packs in which a confirmation did not survive that. */
  readonly lowered = new Set<string>();
  readonly #ctx: Context;
  readonly #packId: string;
  readonly #sidecar: Sidecar;
  readonly #files: ReadonlyMap<string, LicenseFile>;
  readonly #restored = new Map<string, Restored>();
  readonly #choices = new Map<string, LicenseChoice>();
  /** Licenses whose terms the sidecar has given already, and how. */
  readonly #settled = new Map<string, SidecarLicense>();
  /** Licenses that this restore made. */
  readonly #made = new Set<string>();
  /** The details in the list of the sidecar that something there names. */
  readonly #named = new Set<SidecarLicenseDetails | undefined>();
  readonly #unused = new Map<string, UnusedPath>();
  readonly #otherTerms = new Set<string>();
  #formerNames: ReadonlyMap<string, string | null> | null = null;

  /** `files` are the files of the pack that copies name, by path. */
  constructor(
    ctx: Context,
    packId: string,
    sidecar: Sidecar,
    files: ReadonlyMap<string, LicenseFile>,
  ) {
    this.#ctx = ctx;
    this.#packId = packId;
    this.#sidecar = sidecar;
    this.#files = files;
  }

  /** Finds or makes the license, gives it what the sidecar says, and returns its id. */
  async take(mention: SidecarLicense): Promise<string> {
    const key = keyOf(mention);
    const known = this.#restored.get(key);
    if (known) return known.id;
    const given = withDetails(this.#sidecar.licenses, mention);
    this.#named.add(findDetails(this.#sidecar.licenses, mention));
    const id = await this.#findOrMake(given);
    const copyIds = await this.#restoreCopies(id, copiesOf(this.#sidecar.licenses, mention));
    this.#restored.set(key, { id, copyIds });
    return id;
  }

  /** What the sidecar says about licenses in vain. Call it after the last `choose`. */
  listUnused(): readonly UnusedPath[] {
    for (const details of this.#sidecar.licenses ?? []) {
      if (!this.#named.has(details)) this.#drop(details.name, "unnamed_license");
    }
    return [...this.#unused.values()];
  }

  /** Thousands of assets can have the same license, which is told once. */
  #drop(name: string, reason: UnusedReason): void {
    this.#unused.set(JSON.stringify([name, reason]), { path: name, reason });
  }

  /**
   * The state in which the pack or an asset has the license. Call it after the last `take`, because
   * it remembers the answer for all assets that have the license in the same way. A sidecar that
   * gives no state does not take back that `current` is confirmed (AC-S36).
   */
  async choose(mention: SidecarLicense, current: LicenseChoice | null): Promise<LicenseChoice> {
    if (!mention.state && current?.id === this.#restored.get(keyOf(mention))?.id) {
      const kept = this.keep(current);
      if (kept?.state === "confirmed") return kept;
    }
    const key = JSON.stringify(mention);
    const choice = this.#choices.get(key) ?? (await this.#findChoice(mention));
    this.#choices.set(key, choice);
    return choice;
  }

  async #findChoice(mention: SidecarLicense): Promise<LicenseChoice> {
    const restored = this.#restored.get(keyOf(mention));
    if (!restored) throw new Error(`The license "${mention.name}" was not restored.`);
    const { id, copyIds } = restored;
    const state: LicenseState = mention.state ?? "proposed";
    if (state !== "confirmed") return { id, state, confirmedCopyId: null };
    const { terms } = await this.#read(id);
    const given = withDetails(this.#sidecar.licenses, mention);
    const isAsGiven = LICENSE_TERMS.every(({ key }) =>
      isDeepStrictEqual(terms.get(key) ?? NO_TERM, termOf(given, key) ?? NO_TERM),
    );
    if (!isAsGiven) {
      this.#drop(mention.name, "confirmation");
      return { id, state: "proposed", confirmedCopyId: null };
    }
    return { id, state, confirmedCopyId: copyIds[mention.confirmed_copy ?? -1] ?? null };
  }

  /** A choice that the sidecar says nothing about. Its confirmation falls with the terms too. */
  keep(choice: LicenseChoice | null): LicenseChoice | null {
    if (choice?.state !== "confirmed" || !this.#otherTerms.has(choice.id)) return choice;
    return { ...choice, state: "proposed", confirmedCopyId: null };
  }

  async #read(id: string): Promise<LicenseRecord> {
    const license = (await readLicenses(this.#ctx, [id], this.#packId)).get(id);
    if (!license) throw new Error(`The license "${id}" is missing.`);
    return license;
  }

  async #findOrMake(given: SidecarLicense): Promise<string> {
    const existing = await findNamedLicense(this.#ctx, given);
    // A person can have given it another name since the sidecar was written (AC-S34).
    const id = existing?.id ?? (await this.#readFormerNames()).get(foldName(given.name));
    if (!id) return this.#insert(given, new Map());
    const license = this.known.get(id) ?? (await this.#read(id));
    if (!this.#made.has(id)) this.known.set(id, license);
    if (!license.isCurated) await this.#update(license, given);
    if (given.slug && !(await this.#hasName(id, given.name)))
      this.#drop(given.name, "other_license");
    if (!license.isCurated) return id;
    if (hasGivenTerms(license, given)) return license.id;
    const copy = await this.#findLocalCopy(license, given);
    if (copy !== null) {
      if (!this.#made.has(copy.id)) this.known.set(copy.id, copy);
      return copy.id;
    }
    const { slug: _, ...details } = given;
    const name = await findFreeCopyName(this.#ctx, license.name);
    const { version, publisher, spdx_id, url, credit_text } = license;
    const curated = { version, publisher, spdx_id, url, credit_text };
    return this.#insert({ ...curated, ...withoutNulls(details), name }, license.terms);
  }

  /** Whether a license is called this now, or was before. */
  async #hasName(id: string, name: string): Promise<boolean> {
    if ((await this.#readFormerNames()).get(foldName(name)) === id) return true;
    return foldName((await this.#read(id)).name) === foldName(name);
  }

  async #readFormerNames(): Promise<ReadonlyMap<string, string | null>> {
    this.#formerNames ??= await readFormerNames(this.#ctx, "license");
    return this.#formerNames;
  }

  /** `others` are the terms that the sidecar does not give. */
  async #insert(
    given: SidecarLicense,
    others: ReadonlyMap<LicenseTermKey, TermRecord>,
  ): Promise<string> {
    const id = await insertLicense(
      this.#ctx,
      detailsOf(given),
      Object.fromEntries(
        LICENSE_TERMS.map(({ key }) => [key, termOf(given, key) ?? others.get(key) ?? NO_TERM]),
      ),
    );
    this.#settled.set(id, given);
    this.#made.add(id);
    return id;
  }

  /** An earlier restore or an edit can have made one with just these terms. */
  async #findLocalCopy(
    curated: LicenseRecord,
    given: SidecarLicense,
  ): Promise<LicenseRecord | null> {
    const rows = await this.#ctx.db
      .selectFrom("licenses")
      .select(["id", "name"])
      .where("is_curated", "=", 0)
      .where("name", "like", "% (local copy%)")
      .orderBy("id")
      .execute();
    for (const { id, name } of rows) {
      if (!name.startsWith(`${curated.name} (local copy`)) continue;
      const license = await this.#read(id);
      const { terms } = license;
      const isSame = LICENSE_TERMS.every(({ key }) =>
        isDeepStrictEqual(terms.get(key), termOf(given, key) ?? curated.terms.get(key)),
      );
      if (isSame) return license;
    }
    return null;
  }

  async #update(license: LicenseRecord, given: SidecarLicense): Promise<void> {
    // A hand-written sidecar can name one license twice with other terms. The first time counts.
    const first = this.#settled.get(license.id);
    if (first) {
      if (saysMore(given, first, await this.#read(license.id)))
        this.#drop(given.name, "license_twice");
      return;
    }
    this.#settled.set(license.id, given);
    const details = await this.#changedDetails(license, given);
    const terms = LICENSE_TERMS.flatMap(({ key }) => {
      const to = termOf(given, key);
      return !to || isDeepStrictEqual(license.terms.get(key) ?? NO_TERM, to) ? [] : [{ key, to }];
    });
    if (Object.keys(details).length + terms.length === 0) return;
    const ctx = this.#ctx;
    this.changed.set(license.id, {
      holders: await listHolders(ctx, license.id, this.#packId),
      personal: await listPersonal(ctx, license.id),
      hasNewAddress: details.url !== undefined,
    });
    if (Object.keys(details).length > 0) {
      await ctx.db
        .updateTable("licenses")
        .set({ ...details, ...touchStamp(ctx) })
        .where("id", "=", license.id)
        .execute();
      if (details.name) {
        // Other sidecars can have either name (AC-D14).
        await keepFormerName(ctx, "license", license.name, license.id);
      }
    }
    for (const { key, to } of terms) {
      await ctx.db
        .updateTable("license_terms")
        .set({ value: to.value, note: to.note, source_text: to.sourceText, ...touchStamp(ctx) })
        .where("license_id", "=", license.id)
        .where("term_key", "=", key)
        .execute();
    }
    if (terms.length > 0) await this.#lowerOthers(license.id);
    await ctx.events.record(ctx, {
      type: "license.restored",
      entity: "license",
      entityId: license.id,
      payload: {
        packId: this.#packId,
        details,
        terms: Object.fromEntries(
          terms.map(({ key, to }) => [key, { from: license.terms.get(key) ?? NO_TERM, to }]),
        ),
      },
    });
  }

  /** Those that the sidecar gives in another way. An export gives all that there are. */
  async #changedDetails(license: LicenseRecord, given: SidecarLicense) {
    const { slug: _, ...wanted } = detailsOf(given);
    const holder = await findLicenseWithName(this.#ctx, wanted.name, license.id);
    // An old name means what has another name now, so it is no name to go back to (AC-S34).
    const isFormer = (await this.#readFormerNames()).has(foldName(wanted.name));
    const isNameTaken = holder !== undefined || isFormer;
    return Object.fromEntries(
      LICENSE_DETAILS.flatMap((field) => {
        const value = wanted[field];
        if (value === license[field] || (value === null && !this.#sidecar.complete)) return [];
        // Two licenses with one name could not be told apart by the next sidecar.
        return field === "name" && isNameTaken ? [] : [[field, value]];
      }),
    );
  }

  /** A person confirmed the old terms in other packs, and nobody the new ones (AC-S21). */
  async #lowerOthers(licenseId: string): Promise<void> {
    this.#otherTerms.add(licenseId);
    const { updated_at, updated_by } = touchStamp(this.#ctx);
    for (const [table, column] of [
      ["packs", "id"],
      ["assets", "pack_id"],
    ] as const) {
      const { rows } = await sql<{ packId: string }>`
        UPDATE ${sql.table(table)}
        SET license_state = 'proposed', confirmed_copy_id = NULL,
          updated_at = ${updated_at}, updated_by = ${updated_by}
        WHERE license_id = ${licenseId} AND license_state = 'confirmed'
          AND ${sql.ref(column)} <> ${this.#packId}
        RETURNING ${sql.ref(column)} AS "packId"
      `.execute(this.#ctx.db);
      for (const { packId } of rows) this.lowered.add(packId);
    }
  }

  /** Finds each copy in the library, or adds it. None is ever removed (spec §7.1). */
  async #restoreCopies(
    licenseId: string,
    given: readonly SidecarCopy[],
  ): Promise<readonly (string | null)[]> {
    if (given.length === 0) return [];
    const wanted = given.map((copy) => this.#describeCopy(copy));
    const unused = new Set((await this.#read(licenseId)).copies);
    const ids = new Map<WantedCopy, string>();
    const use = async (
      copy: WantedCopy | null,
      fits: (other: CopyRecord, copy: WantedCopy) => boolean,
    ): Promise<void> => {
      if (copy === null || ids.has(copy)) return;
      const found = [...unused].find((other) => fits(other, copy));
      if (!found) return;
      unused.delete(found);
      ids.set(copy, found.id);
      await this.#raiseCopy(licenseId, found, copy);
    };
    for (const copy of wanted) await use(copy, isSameCopy);
    // An import took the text out of the sidecar or the pack, and did not trust where it came from.
    for (const copy of wanted) await use(copy, isWeakerCopy);
    for (const copy of wanted) {
      if (copy !== null && !ids.has(copy)) ids.set(copy, await this.#addCopy(licenseId, copy));
    }
    return wanted.map((copy) => (copy === null ? null : (ids.get(copy) ?? null)));
  }

  #describeCopy(copy: SidecarCopy): WantedCopy | null {
    const text = copy.text ?? null;
    if (text !== null && isBlank(text)) return null;
    const sha256 = text === null ? (copy.sha256 ?? "").toLowerCase() : hashText(text);
    const takenAt = toPastTime(copy.taken_at, this.#ctx.now().toISOString());
    return {
      sha256,
      text,
      fileId: this.#files.get(copy.file ?? "")?.id ?? null,
      given: {
        ...(copy.source && { source: copy.source }),
        ...(copy.url && { url: copy.url }),
        ...(copy.media_type && { mediaType: copy.media_type }),
        ...(takenAt && { takenAt }),
        ...(copy.taken_by && { takenBy: copy.taken_by }),
      },
    };
  }

  async #raiseCopy(licenseId: string, found: CopyRecord, copy: WantedCopy): Promise<void> {
    const { fileId, given } = copy;
    if (isSameCopy(found, copy) && (fileId === null || found.file !== null)) return;
    this.copied.add(licenseId);
    await this.#ctx.db
      .updateTable("license_copies")
      .set({
        source: given.source ?? found.source,
        url: given.url ?? found.url,
        media_type: given.mediaType ?? found.mediaType,
        taken_at: given.takenAt ?? found.takenAt,
        taken_by: given.takenBy ?? found.takenBy,
        // The file can be in another pack, whose sidecar names it.
        ...(fileId !== null && { file_id: fileId }),
        ...touchStamp(this.#ctx),
      })
      .where("id", "=", found.id)
      .execute();
  }

  async #addCopy(licenseId: string, copy: WantedCopy): Promise<string> {
    const id = this.#ctx.newId();
    this.copied.add(licenseId);
    const { source = "sidecar", url = null } = copy.given;
    await this.#ctx.db
      .insertInto("license_copies")
      .values({
        id,
        license_id: licenseId,
        source,
        url,
        file_id: copy.fileId,
        sha256: copy.sha256,
        media_type: copy.given.mediaType ?? "text/plain",
        text: copy.text,
        taken_at: copy.given.takenAt ?? this.#ctx.now().toISOString(),
        taken_by: copy.given.takenBy ?? actorLabel(this.#ctx.actor),
        ...auditStamp(this.#ctx),
      })
      .execute();
    await this.#ctx.events.record(this.#ctx, {
      type: "license.copy_saved",
      entity: "license",
      entityId: licenseId,
      payload: { copyId: id, source, url },
    });
    return id;
  }
}

/** A copy of the sidecar, with no more than what it says. */
interface WantedCopy extends Pick<CopyRecord, "sha256" | "text"> {
  readonly fileId: string | null;
  readonly given: Partial<Pick<CopyRecord, CopyField>>;
}

type CopyField = "source" | "url" | "mediaType" | "takenAt" | "takenBy";

const isSameCopy = (a: CopyRecord, b: WantedCopy): boolean =>
  a.sha256 === b.sha256 &&
  Object.entries(b.given).every(([field, value]) => a[field as CopyField] === value);

const isWeakerCopy = (a: CopyRecord, b: WantedCopy): boolean =>
  a.sha256 === b.sha256 && (a.source === "sidecar" || a.source === "pack_file");

/** Mentions of one license in one way. The state and the confirmed copy are those of the place. */
function keyOf({ state: _, confirmed_copy: __, ...license }: SidecarLicense): string {
  return JSON.stringify(license);
}

function termOf({ terms }: SidecarLicense, key: LicenseTermKey): TermRecord | null {
  const term = terms?.[key];
  if (!term) return null;
  return { value: term.value, note: term.note || null, sourceText: term.source_quote || null };
}

/** Whether a later mention of a license states anything that neither the first one nor it has. */
function saysMore(later: SidecarLicense, first: SidecarLicense, now: LicenseRecord): boolean {
  const [details, known] = [detailsOf(later), detailsOf(first)];
  return (
    !hasGivenTerms(now, later) ||
    LICENSE_DETAILS.some((field) => {
      const value = details[field];
      // It was found by its name or its slug, so another name is told with the slug.
      return field !== "name" && value !== null && value !== now[field] && value !== known[field];
    })
  );
}

const hasGivenTerms = (license: LicenseRecord, given: SidecarLicense): boolean =>
  LICENSE_TERMS.every(({ key }) => {
    const term = termOf(given, key);
    return term === null || isDeepStrictEqual(license.terms.get(key) ?? NO_TERM, term);
  });

const withoutNulls = <T extends object>(values: T): T =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value != null)) as T;

/** The packs that have a license, apart from one, also when only one of their assets has it. */
async function listHolders(
  { db }: Context,
  licenseId: string,
  exceptPackId: string,
): Promise<readonly Holder[]> {
  const { rows } = await sql<Holder>`
    SELECT * FROM (
      SELECT id AS "packId", license_state AS state FROM packs WHERE license_id = ${licenseId}
      UNION
      SELECT pack_id, coalesce(license_state, 'unknown') FROM assets WHERE license_id = ${licenseId}
    ) WHERE "packId" <> ${exceptPackId} ORDER BY "packId", state
  `.execute(db);
  return rows;
}

async function listPersonal({ db }: Context, licenseId: string): Promise<ReadonlySet<string>> {
  const terms = await db
    .selectFrom("license_terms")
    .select("term_key")
    .where("license_id", "=", licenseId)
    .where("updated_by", "like", "human:%")
    .execute();
  const details = await db
    .selectFrom("licenses")
    .select("id")
    .where("id", "=", licenseId)
    .where("updated_by", "like", "human:%")
    .execute();
  return new Set([
    ...terms.map((row) => row.term_key),
    ...(details.length > 0 ? LICENSE_DETAILS : []),
  ]);
}
