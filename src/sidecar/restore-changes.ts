import { isDeepStrictEqual } from "node:util";

import type {
  AssetRecord,
  CopyRecord,
  EntitlementRecord,
  LicenseChoice,
  LicenseRecord,
  PackRecord,
  TagRecord,
  TermRecord,
  ValueRecord,
} from "../query/pack-record.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import { compareText } from "../rules/path-parts.ts";
import type { Steps } from "../turns.ts";
import type { Restored } from "./restore.ts";
import { LICENSE_DETAILS, NO_TERM } from "./restore-licenses.ts";

/** What a change is about. */
export interface ChangeSubject {
  readonly about: "pack" | "asset" | "license";
  /** Null for something new, and for several assets. */
  readonly id: string | null;
  /** The present name, or that of something new. Null for several assets. */
  readonly name: string | null;
  /** How many of them have this change. */
  readonly count: number;
}

/**
 * A value that a restore changes, as two different texts for a person. Null is an empty value. For
 * a list, such as tags and files, the texts are what goes away and what is added.
 */
export interface RestoreChange {
  readonly subject: ChangeSubject;
  /** The name that the value has in a sidecar. */
  readonly field: string;
  readonly from: string | null;
  readonly to: string | null;
  /** The present value was written, chosen or accepted by a person. */
  readonly isPersonal: boolean;
  /** The value stays, and the texts are who wrote it. */
  readonly isRecord: boolean;
}

type Entity = PackRecord | AssetRecord;
type LicenseMap = ReadonlyMap<string, LicenseRecord>;

/** A license that would become confirmed for the pack or an asset, as it would be then. */
export interface ConfirmedLicense {
  /** Null for a license that the restore makes. */
  readonly id: string | null;
  readonly name: string;
  readonly terms: readonly (TermRecord & (typeof LICENSE_TERMS)[number])[];
}

export interface ForetoldChanges {
  readonly changes: readonly RestoreChange[];
  readonly confirmed: readonly ConfirmedLicense[];
}

/** How many files or tags a text names. */
const MAX_NAMED = 10;

/**
 * Lists everything that differs after a restore (spec §6.4). `after` and `licensesAfter` are read
 * from the database and not taken from the plan, so nothing that the restore did can be missing
 * (AC-S19). What a person decided comes first, and then the terms of licenses.
 */
export function* listChanges(
  { before, licenses, changedLicenses }: Restored,
  after: PackRecord,
  licensesAfter: LicenseMap,
): Steps<ForetoldChanges> {
  const changes: RestoreChange[] = [];
  const terms = new Map<string, RestoreChange>();
  const records = new Map<string, RestoreChange>();
  const confirmed = new Set<string>();
  const names = { before: before.licenses, after: after.licenses };

  const isPackSame = isDeepStrictEqual(
    { ...before, assets: [], licenses: null },
    { ...after, assets: [], licenses: null },
  );
  const pack = {
    about: "pack",
    id: before.id,
    name: before.values.name ?? null,
    count: 1,
  } as const;
  /** Tells what another license means, and notes one that becomes confirmed (AC-S31). */
  const compareChoices = (
    was: LicenseChoice | null,
    is: LicenseChoice | null,
    subject: ChangeSubject,
  ): void => {
    if (is?.state === "confirmed" && !(was?.id === is.id && was.state === "confirmed")) {
      confirmed.add(is.id);
    }
    if (was?.id === is?.id) return;
    const [from, to] = [names.before.get(was?.id ?? ""), names.after.get(is?.id ?? "")];
    for (const found of compareTerms(from, to)) tellOnce(terms, subject, found);
  };
  compareChoices(before.license, after.license, pack);
  if (!isPackSame) {
    const subject = pack;
    changes.push(...compareEntities(before, after, names).map((found) => ({ subject, ...found })));
    changes.push(
      ...compareEntitlements(before, after, names).map((found) => ({ subject, ...found })),
    );
  }

  const remaining = new Map(after.assets.map((asset) => [asset.id, asset]));
  let homes: ReadonlyMap<string, AssetRecord> | null = null;
  /** The asset that a file was in. Only new assets ask for it. */
  const homeOf = (path: string | undefined): AssetRecord | null => {
    homes ??= new Map(
      before.assets.flatMap((asset) => asset.files.map((file) => [file.path, asset])),
    );
    return homes.get(path ?? "") ?? null;
  };
  const pairs = before.assets
    .map((asset): [AssetRecord | null, AssetRecord | null] => {
      const now = remaining.get(asset.id) ?? null;
      remaining.delete(asset.id);
      return [asset, now];
    })
    .concat([...remaining.values()].map((asset) => [null, asset]));
  for (const [was, is] of pairs) {
    yield;
    // One without a license of its own has that of the pack, which is told with the pack.
    if (isDeepStrictEqual(was, is)) continue;
    const subject = {
      about: "asset",
      id: was?.id ?? null,
      name: (was ?? is)?.values.name ?? null,
      count: 1,
    } as const;
    const past = was ?? homeOf(is?.files[0]?.path);
    if (is && (is.license || past?.license)) {
      const [from, to] = [past?.license ?? before.license, is.license ?? after.license];
      compareChoices(from, to, subject);
    }
    for (const found of [...compareFiles(was, is), ...compareEntities(was, is, names)]) {
      if (!found.isRecord) {
        changes.push({ subject, ...found });
        continue;
      }
      tellOnce(records, subject, found);
    }
  }
  for (const [id, license] of licenses) {
    const now = licensesAfter.get(id);
    if (now) changes.push(...compareLicenses(license, now, changedLicenses.get(id)?.personal));
  }
  const all = [...terms.values(), ...changes, ...records.values()];
  const isAboutTerm = (change: RestoreChange): boolean =>
    LICENSE_TERMS.some(({ key }) => change.field === key || change.field.startsWith(`${key}.`));
  const rankOf = (change: RestoreChange): number =>
    change.isPersonal ? 0 : isAboutTerm(change) ? 1 : 2;
  return {
    changes: all.sort((a, b) => rankOf(a) - rankOf(b)),
    confirmed: [...confirmed]
      .map((id) => describeConfirmed(id, names.after, licenses.has(id) || names.before.has(id)))
      .sort((a, b) => compareText(a.name, b.name)),
  };
}

/** Thousands of assets can have the same change. */
function tellOnce(told: Map<string, RestoreChange>, subject: ChangeSubject, found: Found): void {
  // The pack is told by itself.
  const key = JSON.stringify([subject.about, found]);
  const known = told.get(key);
  const several = { ...subject, id: null, name: null, count: (known?.subject.count ?? 0) + 1 };
  told.set(key, { subject: known ? several : subject, ...found });
}

function describeConfirmed(id: string, licenses: LicenseMap, isKnown: boolean): ConfirmedLicense {
  const license = licenses.get(id);
  if (!license) throw new Error(`The license "${id}" is missing from the record of the pack.`);
  const terms = LICENSE_TERMS.map((term) => ({
    ...term,
    ...(license.terms.get(term.key) ?? NO_TERM),
  }));
  return { id: isKnown ? id : null, name: license.name, terms };
}

type Found = Omit<RestoreChange, "subject">;

const changed = (
  field: string,
  from: string | null,
  to: string | null,
  isPersonal = false,
): readonly Found[] => (from === to ? [] : [{ field, from, to, isPersonal, isRecord: false }]);

export const isPersonalRecord = (record: ValueRecord | undefined): boolean =>
  record !== undefined && (record.source === "human" || record.acceptedAt !== null);

/** The values, tags and license of a pack or an asset, and who wrote each. */
function compareEntities(
  was: Entity | null,
  is: Entity | null,
  names: { readonly before: LicenseMap; readonly after: LicenseMap },
): readonly Found[] {
  const found: Found[] = [];
  const isDecided = (field: string): boolean => isPersonalRecord(was?.provenance.get(field));
  for (const field of Object.keys((was ?? is)?.values ?? {})) {
    const [from, to] = [was?.values[field] ?? null, is?.values[field] ?? null];
    found.push(...changed(field, from, to, isDecided(field)));
  }

  const [tagsBefore, tagsAfter] = [was?.tags ?? [], is?.tags ?? []];
  const left = new Set(namesOf(tagsAfter));
  const losesOwn = tagsBefore.some((tag) => tag.source === "human" && !left.has(tag.name));
  if (!isDeepStrictEqual(namesOf(tagsBefore), namesOf(tagsAfter))) {
    const isPersonal = losesOwn || isDecided("tags");
    found.push(...moved("tags", namesOf(tagsBefore), namesOf(tagsAfter), isPersonal));
  }
  // Who gave a tag that stays is told on its own, whatever happens to the others.
  const present = new Map(tagsAfter.map((tag) => [tag.name, tag]));
  const regiven = tagsBefore.flatMap((from) => {
    const to = present.get(from.name);
    return to && !isDeepStrictEqual(from, to) ? [{ from, to }] : [];
  });
  const [change] = moved(
    "tag_sources",
    regiven.map(({ from }) => describeTag(from)),
    regiven.map(({ to }) => describeTag(to)),
    regiven.some(({ from }) => from.source === "human"),
  );
  if (change) found.push({ ...change, isRecord: true });

  const nameOf = (entity: Entity | null, licenses: LicenseMap): string | null =>
    nameLicense(entity?.license?.id, licenses, names);
  const isConfirmed = was?.license?.state === "confirmed";
  const isLicenseOwn = isConfirmed || isDecided("license");
  if (was?.license?.id !== is?.license?.id) {
    const [from, to] = [nameOf(was, names.before), nameOf(is, names.after)];
    found.push({ field: "license", from, to, isPersonal: isLicenseOwn, isRecord: false });
  }
  const stateOf = (entity: Entity | null) => entity?.license?.state ?? null;
  found.push(...changed("license_state", stateOf(was), stateOf(is), isConfirmed));
  const copyOf = (entity: Entity | null, licenses: LicenseMap): CopyRecord | undefined =>
    licenses
      .get(entity?.license?.id ?? "")
      ?.copies.find((copy) => copy.id === entity?.license?.confirmedCopyId);
  if (was?.license?.confirmedCopyId !== is?.license?.confirmedCopyId) {
    const [from, to] = [copyOf(was, names.before), copyOf(is, names.after)];
    // Two copies of one moment differ in their text, which no line has room for.
    const describe = (copy: CopyRecord | undefined): string | null =>
      !copy
        ? null
        : from?.takenAt === to?.takenAt
          ? `${copy.takenAt}, ${copy.sha256}`
          : copy.takenAt;
    found.push(...changed("confirmed_copy", describe(from), describe(to), isConfirmed));
  }

  if (was === null || is === null) return found;
  const told = new Set(found.map((change) => change.field));
  for (const field of new Set([...was.provenance.keys(), ...is.provenance.keys()])) {
    const [from, to] = [was.provenance.get(field), is.provenance.get(field)];
    if (told.has(field) || isDeepStrictEqual(from, to)) continue;
    const isSameWriter = writerOf(from) === writerOf(to);
    found.push({
      field,
      from: isSameWriter ? inFull(from) : writerOf(from),
      to: isSameWriter ? inFull(to) : writerOf(to),
      isPersonal: isPersonalRecord(from),
      isRecord: true,
    });
  }
  return found;
}

const namesOf = (tags: readonly TagRecord[]): readonly string[] => tags.map((tag) => tag.name);

/** The first of them, and how many there are besides. */
function listed(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  const more = names.length - MAX_NAMED;
  return names.slice(0, MAX_NAMED).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** What goes away from a list and what is added to it, so that the two texts always differ. */
function moved(
  field: string,
  before: readonly string[],
  after: readonly string[],
  isPersonal: boolean,
): readonly Found[] {
  const [was, is] = [new Set(before), new Set(after)];
  const from = listed(before.filter((name) => !is.has(name)));
  const to = listed(after.filter((name) => !was.has(name)));
  return changed(field, from, to, isPersonal);
}

const describeTag = ({ name, source, confidence }: TagRecord): string =>
  `${name} (${[source, confidence].filter((part) => part !== null).join(", ")})`;

/** Its name, or its slug too when both licenses of a change are called the same. */
function nameLicense(
  id: string | undefined,
  licenses: LicenseMap,
  names: { readonly before: LicenseMap; readonly after: LicenseMap },
): string | null {
  const license = licenses.get(id ?? "");
  if (!license) return null;
  const isShared = [...names.before.values(), ...names.after.values()].some(
    (other) => other.id !== license.id && other.name === license.name,
  );
  return isShared ? `${license.name} (${license.slug})` : license.name;
}

function writerOf(record: ValueRecord | undefined): string | null {
  if (!record) return null;
  return `${record.source}:${record.actor}${record.acceptedAt === null ? "" : ", accepted"}`;
}

/** What tells two records of one writer apart. */
function inFull(record: ValueRecord | undefined): string | null {
  if (!record) return null;
  const { confidence, evidence, setAt, acceptedAt } = record;
  const parts = [writerOf(record), setAt, acceptedAt, confidence, evidence];
  return parts.filter((part) => part !== null).join(", ");
}

/** Which files an asset has, and what each is there. */
function compareFiles(was: AssetRecord | null, is: AssetRecord | null): readonly Found[] {
  const isPersonal = was?.isGroupedByPerson === true;
  const pathsOf = (asset: AssetRecord | null) => asset?.files.map((file) => file.path) ?? [];
  const isMoved = !isDeepStrictEqual(pathsOf(was).toSorted(), pathsOf(is).toSorted());
  const groupOf = (asset: AssetRecord | null) => (asset?.isGroupedByPerson ? "human" : null);
  const placesOf = (asset: AssetRecord | null, key: "frameIndex" | "form"): readonly string[] =>
    (asset?.files ?? []).flatMap(({ path, [key]: place }) =>
      place === null ? [] : [`${path} (${place})`],
    );
  if (isMoved) return moved("files", pathsOf(was), pathsOf(is), isPersonal);
  const changedPlaces = (
    [
      ["frames", "frameIndex"],
      ["forms", "form"],
    ] as const
  ).flatMap(([field, key]) => moved(field, placesOf(was, key), placesOf(is, key), isPersonal));
  return [
    ...changedPlaces,
    ...changed("primary_file", was?.primaryPath ?? null, is?.primaryPath ?? null, isPersonal),
    ...changed("grouped_by", groupOf(was), groupOf(is), isPersonal),
  ];
}

const ENTITLEMENT_FIELDS = [
  "store",
  "account",
  "order_ref",
  "purchased_at",
  "seats",
  "receipt",
  "notes",
] as const;

function compareEntitlements(
  before: PackRecord,
  after: PackRecord,
  names: { readonly before: LicenseMap; readonly after: LicenseMap },
): readonly Found[] {
  const isPersonal = isPersonalRecord(before.provenance.get("entitlement"));
  const textOf = (
    entitlement: EntitlementRecord | null,
    field: (typeof ENTITLEMENT_FIELDS)[number],
  ) => entitlement?.[field]?.toString() || null;
  const nameOf = (entitlement: EntitlementRecord | null, licenses: LicenseMap) =>
    nameLicense(entitlement?.licenseId, licenses, names);
  const [was, is] = [before.entitlement, after.entitlement];
  return [
    ...ENTITLEMENT_FIELDS.flatMap((field) =>
      changed(`entitlement.${field}`, textOf(was, field), textOf(is, field), isPersonal),
    ),
    ...(was?.licenseId === is?.licenseId
      ? []
      : changed(
          "entitlement.license",
          nameOf(was, names.before),
          nameOf(is, names.after),
          isPersonal,
        )),
  ];
}

function compareLicenses(
  was: LicenseRecord,
  is: LicenseRecord,
  personal: ReadonlySet<string> = new Set(),
): readonly RestoreChange[] {
  const subject = { about: "license", id: was.id, name: was.name, count: 1 } as const;
  const found = [
    ...LICENSE_DETAILS.flatMap((field) =>
      changed(field, was[field], is[field], personal.has(field)),
    ),
    ...compareTerms(was, is, personal),
    ...changed("copies", `${was.copies.length}`, `${is.copies.length}`),
  ];
  const copies = new Map(is.copies.map((copy) => [copy.id, copy]));
  for (const copy of was.copies) {
    const now = copies.get(copy.id);
    const [change] = now ? changed("copies", describeCopy(copy), describeCopy(now)) : [];
    if (change) found.push({ ...change, isRecord: true });
  }
  return found.map((change) => ({ subject, ...change }));
}

const describeCopy = ({ source, takenBy, takenAt, url, mediaType, file }: CopyRecord): string =>
  [source, takenBy, takenAt, url, mediaType, file].filter((part) => part !== null).join(", ");

/** Each term, note and quote that differs. No license at all states nothing. */
function compareTerms(
  was: LicenseRecord | undefined,
  is: LicenseRecord | undefined,
  personal: ReadonlySet<string> = new Set(),
): readonly Found[] {
  return LICENSE_TERMS.flatMap(({ key }) => {
    const [from, to] = [was?.terms.get(key) ?? NO_TERM, is?.terms.get(key) ?? NO_TERM];
    const isPersonal = personal.has(key);
    return [
      ...changed(key, from.value, to.value, isPersonal),
      ...changed(`${key}.note`, from.note, to.note, isPersonal),
      ...changed(`${key}.source_quote`, from.sourceText, to.sourceText, isPersonal),
    ];
  });
}
