import { z } from "zod";

import { shorten } from "../archive/source.ts";
import { ASSET_KINDS } from "../rules/kinds.ts";
import { LICENSE_TERMS, type LicenseTermKey } from "../rules/license-terms.ts";
import { cleanText } from "../rules/plain-text.ts";
import { webAddressSchema as url } from "../rules/web-address.ts";

// Anyone can write a sidecar (spec §6.4), so every string and list has a limit. They leave room
// for packs far larger than any seen, and keep a hostile file from filling the memory.
const MAX_ASSETS = 100_000;
const MAX_FILES_PER_ASSET = 100_000;
/** File paths and tags of all assets together, and the texts of all licenses. */
const MAX_LISTED = 500_000;
const MAX_TAGS = 100;
/** Different ones in one sidecar. Each can become a record with ten terms. */
const MAX_LICENSES = 100;
const MAX_LABEL = 300;
const MAX_PROSE = 10_000;
const MAX_COPIES = 50;
const MAX_COPY = 2 * 1024 * 1024;
const MAX_RECEIPT = 2048;
/** Longer than any extracted path, because another tool may have kept wrapper folders. */
const MAX_PATH = 2048;
const MAX_PROBLEMS_SHOWN = 5;

/** A sidecar that cannot be used. The message names each field and what is wrong with it. */
export class SidecarError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SidecarError";
  }
}

const BREAKS = /[\t\n\v\f\r\x85\u2028\u2029]+/g;
const CONTROLS = /\p{Cc}/gu;

/**
 * Text for people on one line, so breaks become spaces and other control characters go. Half of a
 * character pair, which JSON allows, would not survive storage.
 */
const line = (max: number) =>
  z
    .string()
    .max(max)
    .overwrite((value) => value.toWellFormed().replace(BREAKS, " ").replace(CONTROLS, "").trim());
/** Longer text, which keeps its line breaks and tabs. */
const prose = z
  .string()
  .max(MAX_PROSE)
  .overwrite((value) => cleanText(value).trim());
const label = line(MAX_LABEL).min(1);
const path = z.string().min(1).max(MAX_PATH);
const tags = z.array(label).max(MAX_TAGS);
const status = z.enum(["imported", "analyzed", "reviewed", "ignored"]);

const provenanceSchema = z.strictObject({
  source: z.enum(["human", "agent", "importer"]),
  actor: label,
  confidence: z.number().min(0).max(1).nullish(),
  accepted: z.boolean().nullish(),
});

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

/** A saved text of a license (spec §7.1), as an export writes it. */
const copySchema = z.strictObject({
  text: z.string().max(MAX_COPY).overwrite(cleanText),
  source: z.enum(["pack_file", "web_page", "person", "sidecar"]).nullish(),
  url: url.nullish(),
  taken_at: z
    .union(
      [z.iso.date(), z.iso.datetime({ offset: true })],
      "Expected a date such as 2026-01-31, or one with a time and its offset.",
    )
    .nullish(),
});

const licenseSchema = z.strictObject({
  slug: z
    .string()
    .max(100)
    .regex(/^[a-z0-9]+([.-][a-z0-9]+)*$/, "Expected lowercase words joined by - or a dot.")
    .nullish(),
  name: label,
  url: url.nullish(),
  state: z.enum(["unknown", "proposed", "confirmed"]).nullish(),
  terms: termsSchema.nullish(),
  copies: z.array(copySchema).max(MAX_COPIES).nullish(),
});

const entitlementSchema = z.strictObject({
  store: line(MAX_LABEL).nullish(),
  account: line(MAX_LABEL).nullish(),
  order_ref: line(MAX_LABEL).nullish(),
  purchased_at: line(MAX_LABEL).nullish(),
  seats: z.int().min(1).nullish(),
  receipt: line(MAX_RECEIPT).nullish(),
  notes: prose.nullish(),
});

const packSchema = z.strictObject({
  name: label,
  description: prose.nullish(),
  vendor: line(MAX_LABEL).nullish(),
  collection: line(MAX_LABEL).nullish(),
  source_url: url.nullish(),
  version: line(MAX_LABEL).nullish(),
  status: status.nullish(),
  tags: tags.nullish(),
  license: licenseSchema.nullish(),
  entitlement: entitlementSchema.nullish(),
});

const assetSchema = z
  .strictObject({
    files: z.array(path).min(1).max(MAX_FILES_PER_ASSET),
    primary_file: path.nullish(),
    standalone: z.boolean().nullish(),
    name: line(MAX_LABEL).nullish(),
    kind: z.enum(ASSET_KINDS).nullish(),
    description: prose.nullish(),
    style: line(MAX_LABEL).nullish(),
    status: status.nullish(),
    tags: tags.nullish(),
    license: licenseSchema.nullish(),
    provenance: provenanceSchema.nullish(),
  })
  .refine((asset) => asset.primary_file == null || asset.files.includes(asset.primary_file), {
    path: ["primary_file"],
    error: "Expected one of the entry's files.",
  });

const schema = z.strictObject({
  format: z.literal("satchel-sidecar"),
  version: z.literal(1),
  archive: z.strictObject({
    name: z.string().min(1).max(MAX_PATH),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/, "Expected 64 hexadecimal digits.")
      .nullish(),
  }),
  provenance: provenanceSchema.nullish(),
  pack: packSchema,
  assets: z
    .array(assetSchema)
    .max(MAX_ASSETS)
    .refine(
      (assets) =>
        new Set(assets.flatMap(({ license }) => license?.name ?? [])).size <= MAX_LICENSES,
      `Expected at most ${MAX_LICENSES} different licenses.`,
    )
    .nullish(),
});

/** The sidecar format (spec §6). Unknown keys are refused, so a misspelled field is noticed. */
export type Sidecar = z.infer<typeof schema>;
export type SidecarPack = Sidecar["pack"];
export type SidecarAsset = NonNullable<Sidecar["assets"]>[number];
export type SidecarLicense = NonNullable<SidecarPack["license"]>;
export type SidecarEntitlement = NonNullable<SidecarPack["entitlement"]>;
export type SidecarProvenance = NonNullable<Sidecar["provenance"]>;

export const sidecarSchema: z.ZodType<Sidecar> = schema;

/** What `docs/sidecar.schema.json` holds. */
export function sidecarJsonSchema(): unknown {
  return z.toJSONSchema(sidecarSchema);
}

/** Reads the text of a sidecar. Whoever reads the file must limit its size first. */
export function parseSidecar(text: string): Sidecar {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new SidecarError(`The sidecar is not valid JSON: ${reason}.`, { cause });
  }
  // The schema limits each list, but reports every bad item, and many lists can add up.
  for (const [field, count] of Object.entries(countListed(content))) {
    if (count <= MAX_LISTED) continue;
    throw new SidecarError(
      `The sidecar is not valid. ${field} → Too many file paths, tags and license texts, over ${MAX_LISTED}.`,
    );
  }
  const result = sidecarSchema.safeParse(content);
  if (result.success) return result.data;
  throw new SidecarError(`The sidecar is not valid. ${describeIssues(result.error.issues)}`);
}

/** How many items the long lists of the pack and of all assets have, before any is checked. */
function countListed(content: unknown): Readonly<Record<string, number>> {
  type Part = { files?: unknown; tags?: unknown; license?: { copies?: unknown } | null } | null;
  const { assets, pack } = (content ?? {}) as { assets?: unknown; pack?: Part };
  const count = (parts: readonly (Part | undefined)[]): number => {
    let total = 0;
    for (const part of parts) {
      for (const list of [part?.files, part?.tags, part?.license?.copies]) {
        if (Array.isArray(list)) total += list.length;
      }
    }
    return total;
  };
  return { pack: count([pack]), assets: Array.isArray(assets) ? count(assets) : 0 };
}

function describeIssues(issues: readonly z.core.$ZodIssue[]): string {
  const shown = issues.slice(0, MAX_PROBLEMS_SHOWN).map((issue) => {
    const field = issue.path.reduce<string>(
      (path, key) => (typeof key === "number" ? `${path}[${key}]` : `${path}.${String(key)}`),
      "",
    );
    // Only an unknown key repeats text from the file, which can be of any length.
    const reason =
      issue.code === "unrecognized_keys"
        ? `Unknown field "${shorten(issue.keys[0] ?? "")}".`
        : `${issue.message.replace(/\.$/, "")}.`;
    return field === "" ? reason : `${field.replace(/^\./, "")} → ${reason}`;
  });
  const hidden = issues.length - shown.length;
  return [...shown, ...(hidden > 0 ? [`There are ${hidden} more problems.`] : [])].join(" ");
}
