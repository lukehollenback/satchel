import { type GivenGroup, type PlannedFile, planAssets } from "../plan-assets.ts";
import type {
  AssetRecord,
  EntitlementRecord,
  LicenseChoice,
  LicenseRecord,
  PackRecord,
  TagRecord,
  ValueRecord,
} from "../query/pack-record.ts";
import type { AssetKind } from "../rules/kinds.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import { compareText } from "../rules/path-parts.ts";
import { mapInSteps, type Steps } from "../turns.ts";
import {
  SIDECAR_FIELDS,
  type Sidecar,
  type SidecarAsset,
  SidecarError,
  type SidecarField,
  type SidecarLicense,
  type SidecarLicenseDetails,
  type SidecarPack,
  type SidecarProvenance,
} from "./schema.ts";

/** The archive or folder that a sidecar is for. */
export interface SidecarArchive {
  readonly name: string;
  readonly sha256: string;
  /** The first name of its pack, by which the rules name assets. */
  readonly packName: string;
}

/**
 * Says everything about a pack that a backup has to carry (spec §6.5). The same record gives the
 * same sidecar, down to the order of everything in it. `files` is what grouping needs to know about
 * the files of the pack.
 */
export function* buildSidecar(
  archive: SidecarArchive,
  pack: PackRecord,
  files: readonly PlannedFile[],
): Steps<Sidecar> {
  const origins = new Origins(yield* findUsualRecord(pack));
  const licenses = new Licenses(pack);
  const places = yield* findPlaces(pack.assets, files, archive.packName);
  const { collection, status, ...values } = pack.values;
  const packPart = {
    ...stated({ ...values, collection, status }),
    name: values.name ?? "",
    ...describeTags(pack, origins),
    ...(pack.license && { license: licenses.mention(pack.license) }),
    ...(pack.entitlement && {
      entitlement: describeEntitlement(pack.entitlement, pack.license, licenses),
    }),
    ...origins.describe(pack.provenance, valuesOf(pack, pack.entitlement !== null)),
  } as SidecarPack;
  const assets = yield* mapInSteps(pack.assets, (asset) =>
    describeAsset(asset, places, origins, licenses),
  );
  return {
    format: "satchel-sidecar",
    version: 1,
    complete: true,
    archive: { name: archive.name, sha256: archive.sha256 },
    provenance: origins.usual,
    ...origins.list(),
    ...licenses.list(),
    pack: packPart,
    assets,
  };
}

/** Leaves out what is null, because that says nothing in a sidecar. */
function stated(values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value != null));
}

type Entity = Pick<PackRecord, "values" | "tags" | "license" | "provenance">;

/** The fields that have a value, and for which a missing record has to be told. */
function valuesOf({ values, license }: Entity, hasEntitlement: boolean): ReadonlySet<string> {
  return new Set([
    ...Object.keys(stated(values)),
    ...(license ? ["license"] : []),
    ...(hasEntitlement ? ["entitlement"] : []),
  ]);
}

/** The most common record of who wrote a value. */
function* findUsualRecord(pack: PackRecord): Steps<ValueRecord> {
  const counts = new Map<string, { record: ValueRecord; count: number }>();
  for (const { provenance } of [...pack.assets, pack]) {
    for (const record of provenance.values()) {
      const key = keyOf(record);
      const known = counts.get(key);
      if (known) known.count += 1;
      else counts.set(key, { record, count: 1 });
    }
    yield;
  }
  let best: { record: ValueRecord; count: number } | undefined;
  for (const candidate of counts.values()) {
    if (!best || candidate.count > best.count) best = candidate;
  }
  if (!best) throw new Error(`Nothing is recorded about the values of the pack "${pack.id}".`);
  return best.record;
}

/** Every provenance once. The most common one is the usual one, which nothing has to name. */
class Origins {
  readonly usual: SidecarProvenance;
  readonly #usualKey: string;
  readonly #numbers = new Map<string, number>();
  readonly #list: SidecarProvenance[] = [];

  constructor(usual: ValueRecord) {
    this.usual = toProvenance(usual);
    this.#usualKey = keyOf(usual);
  }

  list(): Pick<Sidecar, "origins"> {
    return this.#list.length === 0 ? {} : { origins: this.#list };
  }

  /** Who wrote the fields of a pack or an asset. `filled` are those that have a value. */
  describe(
    records: ReadonlyMap<string, ValueRecord>,
    filled: ReadonlySet<string>,
  ): Pick<SidecarPack, "field_provenance"> {
    const named: Partial<Record<SidecarField, number | null>> = {};
    for (const field of records.keys()) {
      if (!(SIDECAR_FIELDS as readonly string[]).includes(field)) {
        throw new SidecarError(`No sidecar can hold who wrote the field "${field}".`);
      }
    }
    for (const field of SIDECAR_FIELDS) {
      const record = records.get(field);
      if (!record) {
        if (filled.has(field)) named[field] = null;
        // One without a value is empty because somebody emptied it.
      } else if (!filled.has(field) || keyOf(record) !== this.#usualKey) {
        named[field] = this.#numberOf(record);
      }
    }
    return Object.keys(named).length === 0 ? {} : { field_provenance: named };
  }

  #numberOf(record: ValueRecord): number {
    const key = keyOf(record);
    const known = this.#numbers.get(key);
    if (known !== undefined) return known;
    const number = this.#list.push(toProvenance(record)) - 1;
    this.#numbers.set(key, number);
    return number;
  }
}

function keyOf(record: ValueRecord): string {
  const { source, actor, confidence, evidence, setAt, acceptedAt } = record;
  return JSON.stringify([source, actor, confidence, evidence, setAt, acceptedAt]);
}

function toProvenance(record: ValueRecord): SidecarProvenance {
  const { source, actor, confidence, evidence, setAt, acceptedAt } = record;
  return {
    source,
    actor,
    ...stated({ confidence, evidence, set_at: setAt }),
    ...(acceptedAt !== null && { accepted: true, accepted_at: acceptedAt }),
  };
}

/** Tags name their source only when it is another one than that of the list of tags. */
function describeTags(
  { tags, provenance }: Pick<Entity, "tags" | "provenance">,
  { usual }: Origins,
): Pick<SidecarPack, "tags" | "tag_sources"> {
  if (tags.length === 0) return {};
  const record = provenance.get("tags");
  const own = record ?? usual;
  const others = tags.filter(
    (tag) => tag.source !== own.source || tag.confidence !== (own.confidence ?? null),
  );
  return {
    tags: tags.map((tag) => tag.name),
    ...(others.length > 0 && { tag_sources: others.map(toTagSource) }),
  };
}

function toTagSource({ name, source, confidence }: TagRecord) {
  return { tag: name, source, ...(confidence !== null && { confidence }) };
}

/** Every license once in full. Everything else names it. */
class Licenses {
  readonly #records: ReadonlyMap<string, LicenseRecord>;

  constructor({ licenses }: PackRecord) {
    this.#records = licenses;
  }

  list(): Pick<Sidecar, "licenses"> {
    const records = [...this.#records.values()].sort((a, b) => compareText(a.slug, b.slug));
    return records.length === 0 ? {} : { licenses: records.map(describeLicense) };
  }

  name(id: string): Pick<SidecarLicense, "slug" | "name"> {
    const { slug, name } = this.#recordOf(id);
    return { slug, name };
  }

  mention({ id, state, confirmedCopyId }: LicenseChoice): SidecarLicense {
    const { copies } = this.#recordOf(id);
    const number = copies.findIndex((copy) => copy.id === confirmedCopyId);
    if (confirmedCopyId !== null && number === -1) {
      throw new Error(`The copy "${confirmedCopyId}" is not one of the license "${id}".`);
    }
    return { ...this.name(id), state, ...(number !== -1 && { confirmed_copy: number }) };
  }

  #recordOf(id: string): LicenseRecord {
    const record = this.#records.get(id);
    if (!record) throw new Error(`The license "${id}" is missing from the record of the pack.`);
    return record;
  }
}

function describeLicense(license: LicenseRecord): SidecarLicenseDetails {
  const { slug, name, version, publisher, spdx_id, url, credit_text, terms, copies } = license;
  return {
    slug,
    name,
    ...stated({ version, publisher, spdx_id, url, credit_text }),
    terms: Object.fromEntries(
      LICENSE_TERMS.flatMap(({ key }) => {
        const term = terms.get(key);
        if (!term) throw new Error(`The term "${key}" is missing from the license "${name}".`);
        const { value, note, sourceText } = term;
        return [[key, { value, ...stated({ note, source_quote: sourceText }) }]];
      }),
    ),
    ...(copies.length > 0 && {
      copies: copies.map(({ text, source, url, takenAt, takenBy, mediaType, sha256, file }) => ({
        ...(text === null ? { sha256 } : { text }),
        source,
        ...stated({ url, file }),
        taken_at: takenAt,
        taken_by: takenBy,
        media_type: mediaType,
      })),
    }),
  };
}

function describeEntitlement(
  { id: _, licenseId, ...values }: EntitlementRecord,
  packLicense: LicenseChoice | null,
  licenses: Licenses,
): SidecarPack["entitlement"] {
  return {
    ...stated(
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value || null])),
    ),
    ...(licenseId !== packLicense?.id && { license: licenses.name(licenseId) }),
  };
}

/** What an entry has to say about its files, because the rules alone would not give it. */
type Places = Pick<SidecarAsset, "primary_file" | "standalone" | "frames" | "forms">;

/** Finds it for each asset. */
function* findPlaces(
  assets: readonly AssetRecord[],
  files: readonly PlannedFile[],
  packName: string,
): Steps<(asset: AssetRecord) => Places> {
  const groupOf = (asset: AssetRecord): GivenGroup => ({
    asset: { kind: asset.values.kind as AssetKind },
    files: asset.files.map((file) => file.path),
    primary: asset.primaryPath,
  });
  const singles = assets.filter((asset) => asset.files.length === 1);
  const groups = assets.filter((asset) => asset.files.length > 1).map(groupOf);
  const standalone = new Set<AssetRecord>();
  for (;;) {
    yield;
    const drafts = planAssets(files, packName, {
      groups: [...groups, ...[...standalone].map(groupOf)],
    });
    yield;
    const draftAt = new Map(
      drafts.flatMap((draft) => draft.group.members.map((member) => [member.path, draft] as const)),
    );
    // A file that is said to stand alone leaves the others, which can then make another group.
    const mixed = singles.filter((asset) => {
      const draft = draftAt.get(asset.files[0]?.path ?? "");
      return !standalone.has(asset) && draft?.group.members.length !== 1;
    });
    for (const asset of mixed) standalone.add(asset);
    if (mixed.length > 0) continue;
    return (asset) => {
      const [first] = asset.files;
      const { members } = draftAt.get(first?.path ?? "")?.group ?? {};
      const planned = new Map(members?.map((member) => [member.path, member]));
      const differs = (key: "frameIndex" | "form"): boolean =>
        asset.files.some((file) => file[key] !== (planned.get(file.path)?.[key] ?? null));
      return {
        ...(asset.primaryPath !== null &&
          asset.primaryPath !== first?.path && { primary_file: asset.primaryPath }),
        ...(standalone.has(asset) && { standalone: true }),
        ...(differs("frameIndex") && { frames: asset.files.map((file) => file.frameIndex) }),
        ...(differs("form") && { forms: asset.files.map((file) => file.form) }),
      };
    };
  }
}

function describeAsset(
  asset: AssetRecord,
  placesOf: (asset: AssetRecord) => Places,
  origins: Origins,
  licenses: Licenses,
): SidecarAsset {
  return {
    files: asset.files.map((file) => file.path),
    ...placesOf(asset),
    ...stated(asset.values),
    ...(asset.isGroupedByPerson && { grouped_by: "human" }),
    ...describeTags(asset, origins),
    ...(asset.license && { license: licenses.mention(asset.license) }),
    ...origins.describe(asset.provenance, valuesOf(asset, false)),
  } as SidecarAsset;
}
