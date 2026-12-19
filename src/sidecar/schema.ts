import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import { shorten } from "../archive/source.ts";
import { ASSET_KINDS } from "../rules/kinds.ts";
import { LICENSE_TERMS, type LicenseTermKey } from "../rules/license-terms.ts";
import { cleanText } from "../rules/plain-text.ts";
import {
  label,
  line,
  MAX_LABEL,
  MAX_TAGS,
  prose,
  statedLine,
  tagList as tags,
} from "../rules/value-fields.ts";
import { webAddressSchema as url } from "../rules/web-address.ts";
import { finish, type Steps } from "../turns.ts";
import { copiesOf } from "./references.ts";

// Anyone can write a sidecar (spec §6.4), so every string and list has a limit. They leave room
// for packs far larger than any seen, and keep a hostile file from filling the memory.
const MAX_ASSETS = 100_000;
const MAX_FILES_PER_ASSET = 100_000;
/** File paths and tags of all assets together, and the texts of all licenses. */
const MAX_LISTED = 500_000;
/** Different ones in one sidecar. Each can become a record with ten terms. */
const MAX_LICENSES = 100;
const MAX_COPIES = 50;
const MAX_COPY = 2 * 1024 * 1024;
const MAX_RECEIPT = 2048;
/** Longer than any extracted path, because another tool may have kept wrapper folders. */
const MAX_PATH = 2048;
const MAX_PROBLEMS_SHOWN = 5;
/** How many entries are checked in one step. */
const ASSETS_AT_ONCE = 1000;

/** A sidecar that cannot be used. The message names each field and what is wrong with it. */
export class SidecarError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SidecarError";
  }
}

const path = z.string().min(1).max(MAX_PATH);
const status = z.enum(["imported", "analyzed", "reviewed", "ignored"]);

const actorSource = z.enum(["human", "agent", "importer"]);
const confidence = z.number().min(0).max(1);
const sha256 = z.string().regex(/^[0-9a-fA-F]{64}$/, "Expected 64 hexadecimal digits.");
const moment = z.union(
  [z.iso.date(), z.iso.datetime({ offset: true })],
  "Expected a date such as 2026-01-31, or one with a time and its offset.",
);

const provenanceSchema = z.strictObject({
  source: actorSource,
  actor: label,
  confidence: confidence.nullish(),
  evidence: prose.nullish(),
  set_at: moment.nullish(),
  accepted: z.boolean().nullish(),
  accepted_at: moment.nullish(),
});

/** The fields of a pack or an asset that can have a provenance of their own. */
export const SIDECAR_FIELDS = [
  "name",
  "description",
  "kind",
  "style",
  "vendor",
  "collection",
  "source_url",
  "version",
  "status",
  "tags",
  "license",
  "entitlement",
  "primary_file",
] as const;
export type SidecarField = (typeof SIDECAR_FIELDS)[number];

/** A number in `origins`, or null when nothing is recorded about the field. */
const originNumber = z.int().min(0).nullish();
const fieldProvenanceSchema = z.strictObject(
  Object.fromEntries(SIDECAR_FIELDS.map((field) => [field, originNumber])) as Record<
    SidecarField,
    typeof originNumber
  >,
);

/** The tags whose source or confidence is not that of the field `tags`. */
const tagSources = z
  .array(z.strictObject({ tag: label, source: actorSource, confidence: confidence.nullish() }))
  .max(MAX_TAGS);

const termSchema = z.strictObject({
  value: z.enum(["yes", "no", "unknown"]),
  note: prose.nullish(),
  source_quote: prose.nullish(),
});

const optionalTerm = termSchema.optional();
const termsSchema = z.strictObject(
  Object.fromEntries(LICENSE_TERMS.map(({ key }) => [key, optionalTerm])) as Record<
    LicenseTermKey,
    typeof optionalTerm
  >,
);

/** A saved copy of a license (spec §7.1), as an export writes it. */
const copySchema = z
  .strictObject({
    text: z.string().max(MAX_COPY).overwrite(cleanText).nullish(),
    source: z.enum(["pack_file", "web_page", "person", "sidecar"]).nullish(),
    url: url.nullish(),
    taken_at: moment.nullish(),
    taken_by: label.nullish(),
    media_type: label.nullish(),
    sha256: sha256.nullish(),
    file: path.nullish(),
  })
  .refine((copy) => copy.text != null || copy.sha256 != null, {
    path: ["text"],
    error: "Expected a text or a sha256.",
  });

const licenseDetailsSchema = z.strictObject({
  slug: z
    .string()
    .max(100)
    .regex(/^[a-z0-9]+([.-][a-z0-9]+)*$/, "Expected lowercase words joined by - or a dot.")
    .nullish(),
  name: label,
  version: line(MAX_LABEL).nullish(),
  publisher: line(MAX_LABEL).nullish(),
  spdx_id: line(MAX_LABEL).nullish(),
  url: url.nullish(),
  credit_text: prose.nullish(),
  terms: termsSchema.nullish(),
  copies: z.array(copySchema).max(MAX_COPIES).nullish(),
});

const licenseSchema = licenseDetailsSchema.extend({
  state: z.enum(["unknown", "proposed", "confirmed"]).nullish(),
  /** Counts the copies of the license from 0. */
  confirmed_copy: z.int().min(0).nullish(),
});

const entitlementSchema = z.strictObject({
  store: line(MAX_LABEL).nullish(),
  account: line(MAX_LABEL).nullish(),
  order_ref: line(MAX_LABEL).nullish(),
  purchased_at: line(MAX_LABEL).nullish(),
  seats: z.int().min(1).nullish(),
  receipt: line(MAX_RECEIPT).nullish(),
  notes: prose.nullish(),
  /** Only when it is another license than that of the pack. */
  license: licenseDetailsSchema.pick({ slug: true, name: true }).nullish(),
});

const packSchema = z.strictObject({
  name: label,
  description: prose.nullish(),
  vendor: statedLine.nullish(),
  collection: statedLine.nullish(),
  source_url: url.nullish(),
  version: statedLine.nullish(),
  status: status.nullish(),
  tags: tags.nullish(),
  license: licenseSchema.nullish(),
  entitlement: entitlementSchema.nullish(),
  field_provenance: fieldProvenanceSchema.nullish(),
  tag_sources: tagSources.nullish(),
});

const assetSchema = z
  .strictObject({
    files: z.array(path).min(1).max(MAX_FILES_PER_ASSET),
    primary_file: path.nullish(),
    standalone: z.boolean().nullish(),
    name: statedLine.nullish(),
    kind: z.enum(ASSET_KINDS).nullish(),
    description: prose.nullish(),
    style: statedLine.nullish(),
    status: status.nullish(),
    tags: tags.nullish(),
    license: licenseSchema.nullish(),
    provenance: provenanceSchema.nullish(),
    field_provenance: fieldProvenanceSchema.nullish(),
    tag_sources: tagSources.nullish(),
    grouped_by: z.literal("human").nullish(),
    frames: z.array(z.int().min(0).nullable()).max(MAX_FILES_PER_ASSET).nullish(),
    forms: z.array(line(MAX_LABEL).nullable()).max(MAX_FILES_PER_ASSET).nullish(),
  })
  .refine((asset) => asset.primary_file == null || asset.files.includes(asset.primary_file), {
    path: ["primary_file"],
    error: "Expected one of the entry's files.",
  })
  .refine((asset) => asset.frames == null || asset.frames.length === asset.files.length, {
    path: ["frames"],
    error: "Expected one for each of the entry's files.",
  })
  .refine((asset) => asset.forms == null || asset.forms.length === asset.files.length, {
    path: ["forms"],
    error: "Expected one for each of the entry's files.",
  });

const assetsSchema = z.array(assetSchema);

const schema = z.strictObject({
  format: z.literal("satchel-sidecar"),
  version: z.literal(1),
  /** It has all that the library has about the pack, so a value that is absent is empty. */
  complete: z.boolean().nullish(),
  archive: z.strictObject({
    name: z.string().min(1).max(MAX_PATH),
    sha256: sha256.nullish(),
  }),
  provenance: provenanceSchema.nullish(),
  origins: z.array(provenanceSchema).max(MAX_LISTED).nullish(),
  // Those of the assets, and that of the pack.
  licenses: z
    .array(licenseDetailsSchema)
    .max(MAX_LICENSES + 1)
    .nullish(),
  pack: packSchema,
  assets: z.array(assetSchema).max(MAX_ASSETS).nullish(),
});

/** The sidecar format (spec §6). Unknown keys are refused, so a misspelled field is noticed. */
export type Sidecar = z.infer<typeof schema>;
export type SidecarPack = Sidecar["pack"];
export type SidecarAsset = NonNullable<Sidecar["assets"]>[number];
export type SidecarLicense = NonNullable<SidecarPack["license"]>;
export type SidecarLicenseDetails = z.infer<typeof licenseDetailsSchema>;
export type SidecarCopy = z.infer<typeof copySchema>;
export type SidecarEntitlement = NonNullable<SidecarPack["entitlement"]>;
export type SidecarProvenance = NonNullable<Sidecar["provenance"]>;

export const sidecarSchema: z.ZodType<Sidecar> = schema;

/** What `docs/sidecar.schema.json` holds. */
export function sidecarJsonSchema(): unknown {
  return z.toJSONSchema(sidecarSchema);
}

/** Reads the text of a sidecar at once. Whoever reads the file must limit its size first. */
export function parseSidecar(text: string): Sidecar {
  return finish(readSidecarText(text));
}

type Issue = Pick<z.core.$ZodIssue, "path" | "message"> & {
  readonly code?: string | undefined;
  readonly keys?: readonly string[] | undefined;
};

/**
 * Reads the text of a sidecar in steps. The entries are checked in slices, because there can be a
 * hundred thousand, and what refers to another part of the sidecar is checked after them.
 */
export function* readSidecarText(text: string): Steps<Sidecar> {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new SidecarError(`The sidecar is not valid JSON: ${reason}.`, { cause });
  }
  yield;
  // The schema limits each list, but reports every bad item, and many lists can add up.
  for (const [field, count] of Object.entries(countListed(content))) {
    if (count <= MAX_LISTED) continue;
    throw new SidecarError(
      `The sidecar is not valid. ${field} → Too many file paths, tags and license texts, over ${MAX_LISTED}.`,
    );
  }
  const given = (content as { assets?: unknown } | null)?.assets;
  if (!Array.isArray(given)) {
    const result = schema.safeParse(content);
    if (!result.success) throw invalid(result.error.issues);
    yield* checkReferences(result.data);
    return result.data;
  }
  if (given.length > MAX_ASSETS) {
    throw invalid([{ path: ["assets"], message: `Expected at most ${MAX_ASSETS} entries.` }]);
  }
  yield;
  const result = schema.safeParse({ ...(content as object), assets: [] });
  const issues: Issue[] = [...(result.error?.issues ?? [])];
  const assets: SidecarAsset[] = [];
  for (let at = 0; at < given.length; at += ASSETS_AT_ONCE) {
    yield;
    const slice = assetsSchema.safeParse(given.slice(at, at + ASSETS_AT_ONCE));
    for (const item of slice.data ?? []) assets.push(item);
    for (const issue of slice.error?.issues ?? []) {
      const [index, ...rest] = issue.path;
      issues.push({ ...issue, path: ["assets", at + Number(index), ...rest] });
    }
  }
  if (!result.success || issues.length > 0) throw invalid(issues);
  const sidecar = { ...result.data, assets };
  yield* checkReferences(sidecar);
  return sidecar;
}

/** Checks whatever one part of a sidecar says about another part. */
function* checkReferences(sidecar: Sidecar): Steps<void> {
  const issues: Issue[] = [];
  const refuse = (path: (string | number)[], message: string): void => {
    issues.push({ path, message });
  };
  const lookAt = (
    { field_provenance, license }: Pick<SidecarPack, "field_provenance" | "license">,
    path: (string | number)[],
  ): void => {
    const count = sidecar.origins?.length ?? 0;
    if (Object.values(field_provenance ?? {}).some((number) => number != null && number >= count)) {
      refuse([...path, "field_provenance"], "Expected numbers of the list origins.");
    }
    if (license?.confirmed_copy == null) return;
    if (license.confirmed_copy >= copiesOf(sidecar.licenses, license).length) {
      refuse([...path, "license", "confirmed_copy"], "Expected the number of one of its copies.");
    }
  };
  lookAt(sidecar.pack, ["pack"]);
  const names = new Set<string>();
  for (const [index, asset] of (sidecar.assets ?? []).entries()) {
    lookAt(asset, ["assets", index]);
    if (asset.license) names.add(asset.license.name);
    yield;
  }
  if (names.size > MAX_LICENSES) {
    refuse(["assets"], `Expected at most ${MAX_LICENSES} different licenses.`);
  }
  if (issues.length > 0) throw invalid(issues);
}

const invalid = (issues: readonly Issue[]): SidecarError =>
  new SidecarError(`The sidecar is not valid. ${describeIssues(issues)}`);

/** Whether two sidecars say the same, in steps. */
export function* isSameContent(a: Sidecar, b: Sidecar): Steps<boolean> {
  const [{ assets: own, ...first }, { assets: others, ...second }] = [a, b];
  if (!isDeepStrictEqual(first, second) || own?.length !== others?.length) return false;
  for (const [index, asset] of (own ?? []).entries()) {
    if (!isDeepStrictEqual(asset, others?.[index])) return false;
    yield;
  }
  return true;
}

/** How many items the long lists of the pack and of all assets have, before any is checked. */
function countListed(content: unknown): Readonly<Record<string, number>> {
  type License = { copies?: unknown } | null;
  type Part = { files?: unknown; tags?: unknown; license?: License } | null;
  const { assets, pack, licenses } = (content ?? {}) as {
    assets?: unknown;
    pack?: Part;
    licenses?: unknown;
  };
  const count = (parts: readonly (Part | undefined)[]): number => {
    let total = 0;
    for (const part of parts) {
      for (const list of [part?.files, part?.tags, part?.license?.copies]) {
        if (Array.isArray(list)) total += list.length;
      }
    }
    return total;
  };
  const licensed = (Array.isArray(licenses) ? licenses : []).map((license: License) => ({
    license,
  }));
  return {
    pack: count([pack]),
    assets: Array.isArray(assets) ? count(assets) : 0,
    licenses: count(licensed),
  };
}

function describeIssues(issues: readonly Issue[]): string {
  const shown = issues.slice(0, MAX_PROBLEMS_SHOWN).map((issue) => {
    const field = issue.path.reduce<string>(
      (path, key) => (typeof key === "number" ? `${path}[${key}]` : `${path}.${String(key)}`),
      "",
    );
    // Only an unknown key repeats text from the file, which can be of any length.
    const reason =
      issue.code === "unrecognized_keys"
        ? `Unknown field "${shorten(issue.keys?.[0] ?? "")}".`
        : `${issue.message.replace(/\.$/, "")}.`;
    return field === "" ? reason : `${field.replace(/^\./, "")} → ${reason}`;
  });
  const hidden = issues.length - shown.length;
  return [...shown, ...(hidden > 0 ? [`There are ${hidden} more problems.`] : [])].join(" ");
}
