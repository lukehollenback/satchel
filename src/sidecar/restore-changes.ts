import { isDeepStrictEqual } from "node:util";

import type {
  AssetRecord,
  EntitlementRecord,
  LicenseRecord,
  PackRecord,
  ValueRecord,
} from "../query/pack-record.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import type { Restored } from "./restore.ts";
import { LICENSE_DETAILS } from "./restore-licenses.ts";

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

/** A value that a restore changes, as texts for a person. Null is an empty value. */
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

/** How many files or tags a text names. */
const MAX_NAMED = 10;

/**
 * Lists everything that differs after a restore (spec §6.4). `after` and `licensesAfter` are read
 * from the database and not taken from the plan, so nothing that the restore did can be missing
 * (AC-S19). What a person decided comes first.
 */
export function listChanges(
  { before, licenses, changedLicenses }: Restored,
  after: PackRecord,
  licensesAfter: LicenseMap,
): readonly RestoreChange[] {
  const changes: RestoreChange[] = [];
  const records = new Map<string, RestoreChange>();
  const names = { before: before.licenses, after: after.licenses };

  const isPackSame = isDeepStrictEqual(
    { ...before, assets: [], licenses: null },
    { ...after, assets: [], licenses: null },
  );
  if (!isPackSame) {
    const subject = {
      about: "pack",
      id: before.id,
      name: before.values.name ?? null,
      count: 1,
    } as const;
    changes.push(...compareEntities(before, after, names).map((found) => ({ subject, ...found })));
    changes.push(
      ...compareEntitlements(before, after, names).map((found) => ({ subject, ...found })),
    );
  }

  const remaining = new Map(after.assets.map((asset) => [asset.id, asset]));
  const pairs = before.assets
    .map((asset): [AssetRecord | null, AssetRecord | null] => {
      const now = remaining.get(asset.id) ?? null;
      remaining.delete(asset.id);
      return [asset, now];
    })
    .concat([...remaining.values()].map((asset) => [null, asset]));
  for (const [was, is] of pairs) {
    if (isDeepStrictEqual(was, is)) continue;
    const subject = {
      about: "asset",
      id: was?.id ?? null,
      name: (was ?? is)?.values.name ?? null,
      count: 1,
    } as const;
    for (const found of [...compareFiles(was, is), ...compareEntities(was, is, names)]) {
      if (!found.isRecord) {
        changes.push({ subject, ...found });
        continue;
      }
      // Thousands of assets can have the same one.
      const key = JSON.stringify(found);
      const known = records.get(key);
      const several = { ...subject, id: null, name: null, count: (known?.subject.count ?? 0) + 1 };
      records.set(key, { subject: known ? several : subject, ...found });
    }
  }
  for (const [id, license] of licenses) {
    const now = licensesAfter.get(id);
    if (now) changes.push(...compareLicenses(license, now, changedLicenses.get(id)?.personal));
  }
  const all = changes.concat([...records.values()]);
  return [
    ...all.filter((change) => change.isPersonal),
    ...all.filter((change) => !change.isPersonal),
  ];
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

  const tagsOf = (entity: Entity | null) => listed((entity?.tags ?? []).map((tag) => tag.name));
  const left = new Set(is?.tags.map((tag) => tag.name));
  const losesOwn = was?.tags.some((tag) => tag.source === "human" && !left.has(tag.name));
  if (!isDeepStrictEqual(namesOf(was?.tags), namesOf(is?.tags))) {
    const isPersonal = losesOwn || isDecided("tags");
    found.push({ field: "tags", from: tagsOf(was), to: tagsOf(is), isPersonal, isRecord: false });
  } else if (!isDeepStrictEqual(was?.tags, is?.tags) && was && is) {
    const isPersonal = was.tags.some((tag) => tag.source === "human");
    const [from, to] = [tagSources(was), tagSources(is)];
    found.push({ field: "tag_sources", from, to, isPersonal, isRecord: true });
  }

  const nameOf = (entity: Entity | null, licenses: LicenseMap): string | null =>
    licenses.get(entity?.license?.id ?? "")?.name ?? null;
  const isConfirmed = was?.license?.state === "confirmed";
  const isLicenseOwn = isConfirmed || isDecided("license");
  if (was?.license?.id !== is?.license?.id) {
    const [from, to] = [nameOf(was, names.before), nameOf(is, names.after)];
    found.push({ field: "license", from, to, isPersonal: isLicenseOwn, isRecord: false });
  }
  const stateOf = (entity: Entity | null) => entity?.license?.state ?? null;
  found.push(...changed("license_state", stateOf(was), stateOf(is), isConfirmed));
  const copyOf = (entity: Entity | null, licenses: LicenseMap): string | null =>
    licenses
      .get(entity?.license?.id ?? "")
      ?.copies.find((copy) => copy.id === entity?.license?.confirmedCopyId)?.takenAt ?? null;
  if (was?.license?.confirmedCopyId !== is?.license?.confirmedCopyId) {
    const [from, to] = [copyOf(was, names.before), copyOf(is, names.after)];
    if (from !== to) found.push(...changed("confirmed_copy", from, to, isConfirmed));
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

const namesOf = (tags: PackRecord["tags"] = []): readonly string[] => tags.map((tag) => tag.name);

/** The first of them, and how many there are besides. */
function listed(names: readonly string[]): string | null {
  if (names.length === 0) return null;
  const more = names.length - MAX_NAMED;
  return names.slice(0, MAX_NAMED).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

const tagSources = ({ tags }: Entity): string | null =>
  listed(tags.map((tag) => `${tag.name} (${tag.source})`));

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
  const placesOf = (asset: AssetRecord | null, key: "frameIndex" | "form"): string | null =>
    listed(
      (asset?.files ?? []).flatMap(({ path, [key]: place }) =>
        place === null ? [] : [`${path} (${place})`],
      ),
    );
  if (isMoved) {
    const [from, to] = [listed(pathsOf(was)), listed(pathsOf(is))];
    return [{ field: "files", from, to, isPersonal, isRecord: false }];
  }
  const places = (asset: AssetRecord | null, key: "frameIndex" | "form") =>
    new Map(asset?.files.map((file) => [file.path, file[key]]));
  const changedPlaces = (
    [
      ["frames", "frameIndex"],
      ["forms", "form"],
    ] as const
  ).flatMap(([field, key]): Found[] =>
    isDeepStrictEqual(places(was, key), places(is, key))
      ? []
      : [{ field, from: placesOf(was, key), to: placesOf(is, key), isPersonal, isRecord: false }],
  );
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
    licenses.get(entitlement?.licenseId ?? "")?.name ?? null;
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
    ...LICENSE_TERMS.flatMap(({ key }) => {
      const [from, to] = [was.terms.get(key), is.terms.get(key)];
      const isPersonal = personal.has(key);
      return [
        ...changed(key, from?.value ?? null, to?.value ?? null, isPersonal),
        ...changed(`${key}.note`, from?.note ?? null, to?.note ?? null, isPersonal),
        ...changed(
          `${key}.source_quote`,
          from?.sourceText ?? null,
          to?.sourceText ?? null,
          isPersonal,
        ),
      ];
    }),
  ];
  const added = is.copies.length - was.copies.length;
  const withoutText = ({ copies }: LicenseRecord) => copies.map(({ text: _, ...copy }) => copy);
  if (added > 0) found.push(...changed("copies", `${was.copies.length}`, `${is.copies.length}`));
  else if (!isDeepStrictEqual(withoutText(was), withoutText(is))) {
    const sourcesOf = ({ copies }: LicenseRecord) =>
      listed(copies.map((copy) => `${copy.source}, ${copy.takenBy}`));
    const [from, to] = [sourcesOf(was), sourcesOf(is)];
    found.push({ field: "copies", from, to, isPersonal: false, isRecord: true });
  }
  return found.map((change) => ({ subject, ...change }));
}
