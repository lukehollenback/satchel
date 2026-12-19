import { z } from "zod";

import { EXPORT_CAUSES } from "../rules/export-causes.ts";
import { ID_PATTERN } from "../rules/ids.ts";
import { ASSET_KINDS } from "../rules/kinds.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import { isBlank } from "../rules/plain-text.ts";
import { BLOCK_REASONS, POLICY_VALUES } from "../rules/policy.ts";
import { MAX_RESTORED_PACKS } from "../rules/restores.ts";
import { label, MAX_LABEL, optionalLine, prose } from "../rules/value-fields.ts";
import { webAddressSchema } from "../rules/web-address.ts";

// What the API takes and gives (spec §2.4 and §11). The web page uses these types too, so nothing
// here may need Node. Every answer is strict, so a test that parses one finds each field that was
// added to it and not to the contract.

const MAX_QUERY = 300;
const MAX_RECEIPT = 2048;
const MAX_TAGS = 20;
const MAX_PASSWORD = 1000;
/** Far more packs than any library seen, and still less than the body of a request may have. */
const MAX_PACKS = 10_000;
/** As many as the body of a request can name. */
const MAX_FILES = 50_000;
const MAX_ASSETS = 10_000;
/** Holds the sort key of a name, in which numbers are longer than they were. */
const MAX_CURSOR = 8192;
const MAX_PATH = 4096;
export const MAX_UPLOAD_FILES = 50_000;
/** Of every request but a file of an upload. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Has the type and an id. */
const MAX_INBOX_KEY = 100;
/** How many packs, collections, vendors or licenses a filter can name. */
const MAX_CHOSEN = 20;

const LICENSE_STATES = ["unknown", "proposed", "confirmed"] as const;
const STATUSES = ["staged", "imported", "analyzed", "reviewed", "ignored"] as const;
const ACTOR_SOURCES = ["human", "agent", "importer"] as const;
const ARCHIVE_STATES = ["queued", "held", "imported", "ignored", "failed"] as const;
const COPY_SOURCES = ["pack_file", "web_page", "person", "sidecar"] as const;
const VISIT_OUTCOMES = ["saved", "unchanged", "refused", "failed"] as const;
const EVIDENCE = ["same", "mentioned", "different", "none"] as const;
const LEFT_OUT_REASONS = [
  "no_file",
  "several_files",
  "other_entry",
  "mixed_licenses",
  "same_group",
  "license_twice",
  "confirmation",
  "other_license",
  "unnamed_license",
] as const;
const TERM_VALUES = ["yes", "no", "unknown"] as const;

export const idSchema = z.string().regex(ID_PATTERN, "Expected an id of 26 letters and digits.");

const revisionSchema = z.string().min(1).max(100);

// Requests.

/** One line for people. A name that looks like another one because of a hidden character is refused. */
const oneLine = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^[^\p{Cc}\u2028\u2029]*$/u, "Expected one line without control characters.")
    .refine((text) => text.isWellFormed(), "Expected valid text.");
const lineSchema = oneLine(MAX_LABEL)
  .min(1, "Is required.")
  .refine((text) => !isBlank(text), "Is required.");

/** In the address of a request every value is a list, because a name can be there more than once. */
const once = <T extends z.ZodType>(schema: T) =>
  z
    .array(z.string())
    .length(1, "Can be given only once.")
    .transform(([value = ""]) => value)
    // Checked while it runs, because the type of a choice does not take any text.
    .pipe(schema as unknown as z.ZodType<z.output<T>, string>);

const several = <T extends z.ZodType>(schema: T, max: number) => z.array(schema).max(max);

const numberUpTo = (max: number) =>
  once(
    z
      .string()
      .regex(/^[1-9]\d{0,5}$/, "Expected a whole number above zero.")
      .transform(Number)
      .pipe(z.number().max(max)),
  );

const filterFields = {
  query: once(z.string().max(MAX_QUERY)).optional(),
  kind: several(z.enum(ASSET_KINDS), ASSET_KINDS.length).optional(),
  packId: several(idSchema, MAX_CHOSEN).optional(),
  collectionId: several(idSchema, MAX_CHOSEN).optional(),
  vendorId: several(idSchema, MAX_CHOSEN).optional(),
  /** Of the license that applies to an asset. */
  licenseId: several(idSchema, MAX_CHOSEN).optional(),
  tag: several(z.string().min(1).max(MAX_LABEL), MAX_TAGS).optional(),
  tagMode: once(z.enum(["all", "any"])).optional(),
  licenseState: several(z.enum(LICENSE_STATES), LICENSE_STATES.length).optional(),
  status: several(z.enum(STATUSES), STATUSES.length).optional(),
  /** Every asset then says what blocks it. */
  policy: once(idSchema).optional(),
  /** Only with a policy. */
  policyResult: once(z.enum(["allowed", "blocked"])).optional(),
};
const cursorField = once(z.string().min(1).max(MAX_CURSOR)).optional();

/** Those that are no `once` can be there several times (spec §8). */
export const facetsQuerySchema = z.strictObject(filterFields);
export const shelvesQuerySchema = facetsQuerySchema.extend({
  cursor: cursorField,
  limit: numberUpTo(50).default(20),
  /** A wide screen with small cells holds nearly 200 in the 3 rows of a shelf. */
  perShelf: numberUpTo(200).default(12),
});
/** The beginning of a tag, as far as it is typed. */
export const tagsQuerySchema = z.strictObject({ query: once(z.string().min(1).max(MAX_LABEL)) });
export const packAssetsQuerySchema = z.strictObject({
  ...filterFields,
  cursor: cursorField,
  limit: numberUpTo(500).default(100),
});
/** Of a pack and of an asset, which then say whether the policy allows them. */
export const detailsQuerySchema = z.strictObject({ policy: filterFields.policy });
export const previewQuerySchema = z.strictObject({
  size: once(
    z.enum(["256", "1024"]).transform((size): 256 | 1024 => (size === "256" ? 256 : 1024)),
  ).default(256),
});
/** The asset as the browser showed it when it took the picture (AC-U147). */
export const capturedPreviewQuerySchema = z.strictObject({ revision: once(revisionSchema) });
/** For routes that take nothing, so that a mistyped name is told and not ignored. */
export const noQuerySchema = z.strictObject({});
export const noBodySchema = z.strictObject({});

export const packFilePathSchema = z.string().min(1).max(MAX_PATH);

export const loginRequestSchema = z.strictObject({ password: z.string().max(MAX_PASSWORD) });

const termChangesSchema = z.partialRecord(
  z.enum(LICENSE_TERMS.map(({ key }) => key)),
  z.strictObject({
    value: z.enum(TERM_VALUES, "Choose one of the values."),
    /** Left out, the note stays. Null or an empty one removes it. */
    note: prose.nullish(),
  }),
);

export const createLicenseRequestSchema = z.strictObject({
  name: lineSchema,
  url: webAddressSchema.nullish(),
  terms: termChangesSchema.optional(),
});

// What a person edits (spec §3.1). Only the fields that change are given, and those that the person
// accepts as they are. `revision` is the `editRevision` of what was shown. A refusal of a field is
// told in `fields` of the error.

/** A field that can be empty. An empty text is none, so both give null. */
const clearable = (schema: typeof prose) => schema.transform((text) => text || null).nullable();
const clearableLine = clearable(optionalLine);
const clearableAddress = z
  .string()
  .trim()
  .transform((text) => text || null)
  .pipe(webAddressSchema.nullable())
  .nullable();

export const editAssetRequestSchema = z.strictObject({
  revision: revisionSchema,
  fields: z
    .strictObject({
      name: label,
      kind: z.enum(ASSET_KINDS, "Choose one of the kinds."),
      description: clearable(prose),
      style: clearableLine,
      /** All tags of its own, without those of its pack. How many it can have depends on those. */
      tags: z.array(label),
      /** Null for that of the pack. */
      licenseId: idSchema.nullable(),
      primaryFileId: idSchema,
      isIgnored: z.boolean(),
    })
    .partial(),
});
export const editPackRequestSchema = z.strictObject({
  revision: revisionSchema,
  fields: z
    .strictObject({
      name: label,
      vendor: clearableLine,
      /** The name of one that exists, or of a new one. */
      collection: clearableLine,
      description: clearable(prose),
      sourceUrl: clearableAddress,
      version: clearableLine,
      tags: z.array(label),
      licenseId: idSchema.nullable(),
      isIgnored: z.boolean(),
    })
    .partial(),
});
/** For a collection, a vendor or a tag. */
export const renameRequestSchema = z.strictObject({
  revision: revisionSchema,
  name: label,
  /**
   * The id of the one that has the name already, to put both together. Without it, a name that is
   * taken is a 409, and so is a merge with one that is called something else by now.
   */
  mergeInto: idSchema.optional(),
});
export const editLicenseRequestSchema = z.strictObject({
  revision: revisionSchema,
  details: z
    .strictObject({
      name: label,
      version: clearableLine,
      publisher: clearableLine,
      spdxId: clearableLine,
      url: clearableAddress,
      creditText: clearable(prose),
    })
    .partial()
    .optional(),
  terms: termChangesSchema.optional(),
});
export const removeTagQuerySchema = z.strictObject({
  revision: once(revisionSchema),
  /** The `assets` of the tag that were shown. Another number by now is a 409. */
  count: once(
    z
      .string()
      .regex(/^\d{1,9}$/, "Expected a whole number.")
      .transform(Number),
  ),
});
export const tagNamedQuerySchema = z.strictObject({ name: once(z.string().min(1).max(MAX_LABEL)) });
export const suggestionsQuerySchema = z.strictObject({
  field: once(z.enum(["vendor", "style", "collection", "pack", "license"])),
  /**
   * The beginning, as far as it is typed. For a pack and a license it can be that of any word.
   * Without it, the most used of all.
   */
  query: once(z.string().max(MAX_LABEL)).optional(),
});

export const confirmLicenseRequestSchema = z.strictObject({
  revision: revisionSchema,
  packs: z
    .array(z.strictObject({ packId: idSchema, revision: revisionSchema }))
    .min(1)
    .max(MAX_PACKS),
});
export const assignLicenseRequestSchema = z.strictObject({
  licenseId: idSchema,
  packIds: z.array(idSchema).min(1).max(MAX_PACKS),
  /** What the person saw on all of these packs, or null for none. Another one by now is a 409. */
  seenLicenseId: idSchema.nullable(),
});

/** For each term the policy cares about, the answers that it accepts. The others do not matter. */
const policyRulesSchema = z.partialRecord(
  z.enum(LICENSE_TERMS.map(({ key }) => key)),
  z.array(z.enum(POLICY_VALUES)).min(1).max(POLICY_VALUES.length).readonly(),
);
export const foretellPolicyRequestSchema = z.strictObject({
  rules: policyRulesSchema,
  allowUnconfirmed: z.boolean(),
});
export const createPolicyRequestSchema = foretellPolicyRequestSchema.extend({
  name: lineSchema,
});
export const editPolicyRequestSchema = createPolicyRequestSchema.extend({
  revision: revisionSchema,
});
export const deletePolicyQuerySchema = z.strictObject({ revision: once(revisionSchema) });

export const saveEntitlementRequestSchema = z.strictObject({
  /** Of the one that was shown, or null when there was none. */
  revision: revisionSchema.nullable(),
  /** Null removes it. One in which nothing is filled in does too. */
  entitlement: z
    .strictObject({
      store: oneLine(MAX_LABEL).nullish(),
      account: oneLine(MAX_LABEL).nullish(),
      orderRef: oneLine(MAX_LABEL).nullish(),
      purchasedAt: oneLine(MAX_LABEL).nullish(),
      seats: z.int("Expected a whole number.").min(1, "Expected 1 or more.").nullish(),
      receipt: oneLine(MAX_RECEIPT).nullish(),
      notes: prose.nullish(),
      /**
       * The license that was bought. Without it, that stays as it is, and a new one is for the
       * license of the pack. The only other one that can be given is the license of the pack.
       */
      licenseId: idSchema.optional(),
    })
    .nullable(),
});
export const reviewRequestSchema = z.strictObject({
  /** Each as it was shown. One that has another revision by now is left out. */
  packs: z
    .array(z.strictObject({ id: idSchema, revision: revisionSchema }))
    .min(1)
    .max(MAX_PACKS),
});
export const packsRequestSchema = z.strictObject({
  packIds: z.array(idSchema).min(1).max(MAX_PACKS),
});

const shownAssetSchema = z.strictObject({ assetId: idSchema, revision: revisionSchema });

export const splitAssetRequestSchema = z.strictObject({
  revision: revisionSchema,
  fileIds: z.array(idSchema).min(1).max(MAX_FILES),
  /** Of the new asset. */
  name: lineSchema,
});
/** What a person chose so far, to find out what a split would do. */
export const foretellSplitRequestSchema = splitAssetRequestSchema.omit({ name: true });
export const mergeAssetsRequestSchema = z.strictObject({
  revision: revisionSchema,
  others: z.array(shownAssetSchema).min(1).max(MAX_ASSETS),
});

export const saveCopyRequestSchema = z.strictObject({
  /** At most 1 MiB in UTF-8, which is checked when it is saved. */
  text: z.string(),
  /** Where the person found it. */
  url: webAddressSchema.nullish(),
});
/** An item of the Inbox as the person saw it. */
const shownItemSchema = z.strictObject({
  key: z.string().min(1).max(MAX_INBOX_KEY),
  fingerprint: revisionSchema,
});
export const dismissRequestSchema = shownItemSchema;
/** With the item at which a person decided, it is refused when that is out of date (AC-U60). */
export const decideRequestSchema = z.strictObject({ item: shownItemSchema.optional() });

export const openUploadRequestSchema = z.strictObject({
  /** Archives, sidecars, and the files of folders with the name of the folder first. */
  files: z
    .array(
      z.strictObject({
        path: z.string().min(1).max(MAX_PATH),
        /** In bytes. Exactly as many have to be sent. */
        size: z.int().min(0),
      }),
    )
    .min(1)
    .max(MAX_UPLOAD_FILES),
});
/** `path` is the one that was announced. The body is the file as `application/octet-stream`. */
export const uploadFileQuerySchema = z.strictObject({
  path: once(z.string().min(1).max(MAX_PATH)),
});

export type ForetellPolicyRequest = z.input<typeof foretellPolicyRequestSchema>;
export type CreatePolicyRequest = z.input<typeof createPolicyRequestSchema>;
export type EditPolicyRequest = z.input<typeof editPolicyRequestSchema>;
export type SaveEntitlementRequest = z.input<typeof saveEntitlementRequestSchema>;
export type ReviewRequest = z.input<typeof reviewRequestSchema>;
export type PacksRequest = z.input<typeof packsRequestSchema>;
export type OpenUploadRequest = z.input<typeof openUploadRequestSchema>;
export type SaveCopyRequest = z.input<typeof saveCopyRequestSchema>;
export type DismissRequest = z.input<typeof dismissRequestSchema>;
export type DecideRequest = z.input<typeof decideRequestSchema>;
export type SplitAssetRequest = z.input<typeof splitAssetRequestSchema>;
export type ForetellSplitRequest = z.input<typeof foretellSplitRequestSchema>;
export type MergeAssetsRequest = z.input<typeof mergeAssetsRequestSchema>;
export type LoginRequest = z.input<typeof loginRequestSchema>;
export type CreateLicenseRequest = z.input<typeof createLicenseRequestSchema>;
export type EditAssetRequest = z.input<typeof editAssetRequestSchema>;
export type EditPackRequest = z.input<typeof editPackRequestSchema>;
export type RenameRequest = z.input<typeof renameRequestSchema>;
export type EditLicenseRequest = z.input<typeof editLicenseRequestSchema>;
export type ConfirmLicenseRequest = z.input<typeof confirmLicenseRequestSchema>;
export type AssignLicenseRequest = z.input<typeof assignLicenseRequestSchema>;

// Answers.

const text = z.string();
const maybeText = z.string().nullable();
const count = z.int().min(0);
const maybeCount = count.nullable();
/** ISO 8601 in UTC. */
const time = z.iso.datetime();

export const errorSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum([
      "bad_request",
      "login_required",
      "wrong_password",
      "wrong_origin",
      "not_found",
      "no_preview",
      "conflict",
      "file_gone",
      "too_large",
      "unsupported_type",
      "range_not_satisfiable",
      "wrong_host",
      "capture_refused",
      "too_many_tries",
      "names_refused",
      "disk_full",
      "internal",
    ]),
    /** A sentence for a person. */
    message: text.min(1),
    /** What is wrong with each field of an edit that is not valid, by its name (spec §3.1). */
    fields: z.record(text, text.min(1)).optional(),
    /** What already has the name that was asked for. */
    taken: z.strictObject({ id: idSchema, name: text }).optional(),
    /** Only with `names_refused`, when an upload is opened or committed (spec §11.3). */
    names: z
      .strictObject({
        /** At most 50 of them. */
        items: z
          .array(
            z.strictObject({
              /** As it was announced. For `exists` it is only the name in `downloads/`. */
              path: text,
              problem: z.enum(["exists", "duplicate", "unsafe", "hidden", "loose"]),
              /** A sentence for a person. */
              message: text.min(1),
            }),
          )
          .readonly(),
        /** How many there are besides those. */
        more: count,
      })
      .optional(),
  }),
});
export type ApiError = z.infer<typeof errorSchema>;
export type ErrorCode = ApiError["error"]["code"];

export const sessionSchema = z.strictObject({
  hasPassword: z.boolean(),
  /** What one upload may have at most (spec §11.3). */
  uploadLimits: z.strictObject({
    bytes: count,
    files: count,
    /** Of the request that opens it, which names every file. */
    listBytes: count,
  }),
});
export type SessionView = z.infer<typeof sessionSchema>;

export const createdSchema = z.strictObject({ id: idSchema });
export type Created = z.infer<typeof createdSchema>;

export const openedUploadSchema = z.strictObject({
  id: idSchema,
  /** Files that get another path in `downloads/`, because some disks cannot hold the announced one. */
  renamed: z.array(z.strictObject({ path: text, storedAs: text })).readonly(),
});
export type OpenedUploadView = z.infer<typeof openedUploadSchema>;

/** How a file of an upload ended. One that was refused is answered with that error (AC-U123). */
export const uploadedFileSchema = z.strictObject({
  state: z.enum(["missing", "arriving", "here"]),
});
export type UploadedFileView = z.infer<typeof uploadedFileSchema>;

const pageOf = <T extends z.ZodType>(item: T) =>
  z.strictObject({
    items: z.array(item).readonly(),
    /** Null when nothing follows. */
    nextCursor: maybeText,
  });

/** Empty when the policy allows it. */
const blockedBySchema = z.array(z.enum(BLOCK_REASONS)).readonly();

const assetCardSchema = z.strictObject({
  id: idSchema,
  packId: idSchema,
  name: text,
  kind: z.enum(ASSET_KINDS),
  /** Of the primary file, in the pack. */
  path: text,
  width: maybeCount,
  height: maybeCount,
  isPixelArt: z.boolean(),
  /** Another one means another picture. Null when no file can give a preview. */
  previewKey: maybeText,
  licenseState: z.enum(LICENSE_STATES),
  /** Whether the license that applies has a saved copy, or null without a license. */
  hasLicenseCopy: z.boolean().nullable(),
  /** Null without a policy. */
  blockedBy: blockedBySchema.nullable(),
  isAgentNamed: z.boolean(),
  /** Whether the asset itself has a notice, because one of its files is gone. */
  hasNotice: z.boolean(),
});
export type AssetCardView = z.infer<typeof assetCardSchema>;

const namedSchema = z.strictObject({ id: idSchema, name: text });

export const shelvesSchema = pageOf(
  z.strictObject({
    packId: idSchema,
    name: text,
    vendor: namedSchema.nullable(),
    collection: namedSchema.nullable(),
    licenseId: idSchema.nullable(),
    licenseName: maybeText,
    licenseState: z.enum(LICENSE_STATES),
    /** How many the page of the pack shows (spec §11.1). */
    notices: count,
    total: count,
    /** How many of the pack pass the policy, whichever result was chosen. Null without a policy. */
    allowed: maybeCount,
    assets: z.array(assetCardSchema).readonly(),
  }),
);
export type Shelves = z.infer<typeof shelvesSchema>;

export const packAssetsSchema = pageOf(assetCardSchema);
export type PackAssets = z.infer<typeof packAssetsSchema>;

const facet = <T extends z.ZodType>(value: T) =>
  z.array(z.strictObject({ value, count })).readonly();

/** `value` is the id, for the filter. */
const namedFacet = z.array(z.strictObject({ value: idSchema, name: text, count })).readonly();

export const facetsSchema = z.strictObject({
  total: count,
  packs: count,
  kinds: facet(z.enum(ASSET_KINDS)),
  licenseStates: facet(z.enum(LICENSE_STATES)),
  /** The licenses that apply. Assets without one are in no row, as in the next two lists. */
  licenses: namedFacet,
  collections: namedFacet,
  vendors: namedFacet,
  /** Null without a policy. */
  policy: z.strictObject({ allowed: count, blocked: count }).nullable(),
});
export type FacetsView = z.infer<typeof facetsSchema>;

/** The most used first. */
export const tagsSchema = z.strictObject({
  items: z.array(z.strictObject({ name: text, count })).readonly(),
});
export type TagsView = z.infer<typeof tagsSchema>;

/** Counts packs for a vendor and a collection, and assets for a style. */
export const suggestionsSchema = tagsSchema;
export type Suggestions = z.infer<typeof suggestionsSchema>;

/** For a pack and a license. Counts the assets that a filter by the id finds. */
export const namedSuggestionsSchema = z.strictObject({
  items: z.array(namedSchema.extend({ count })).readonly(),
});
export type NamedSuggestions = z.infer<typeof namedSuggestionsSchema>;

/** A collection, a vendor or a tag, with what a change of it reaches. */
export const namedGroupSchema = z.strictObject({
  id: idSchema,
  name: text,
  /** For a tag, those that have it themselves or on an asset. */
  packs: count,
  /** Those that a filter by it finds. */
  assets: count,
  /** For an edit. */
  revision: revisionSchema,
});
export type NamedGroup = z.infer<typeof namedGroupSchema>;

/** A collection or a vendor. */
export const packGroupSchema = namedGroupSchema.extend({
  /** At most 20, in the order of their names. `assets` are those that a filter by the pack finds. */
  firstPacks: z.array(namedSchema.extend({ assets: count })).readonly(),
});
export type PackGroup = z.infer<typeof packGroupSchema>;

const termSchema = z.strictObject({
  key: z.enum(LICENSE_TERMS.map((term) => term.key)),
  label: text,
  question: text,
  value: z.enum(TERM_VALUES),
  note: maybeText,
  sourceText: maybeText,
});

/** The license that applies to a pack or an asset, with its state there. */
const appliedLicenseSchema = z.strictObject({
  id: idSchema,
  name: text,
  url: maybeText,
  state: z.enum(LICENSE_STATES),
  hasCopy: z.boolean(),
  terms: z.array(termSchema).readonly(),
});

/** The result for the policy that was asked for, or null. */
const policyResultSchema = z
  .strictObject({ id: idSchema, name: text, blockedBy: blockedBySchema })
  .nullable();

const tagSchema = z.strictObject({
  name: text,
  source: z.enum(ACTOR_SOURCES),
  confidence: z.number().nullable(),
  /** Whether an asset has it only because its pack does. */
  isFromPack: z.boolean(),
});

const provenanceSchema = z.strictObject({
  field: text,
  source: z.enum(ACTOR_SOURCES),
  actor: text,
  confidence: z.number().nullable(),
  evidence: maybeText,
  setAt: time,
  acceptedAt: time.nullable(),
});

const documentsSchema = {
  /** License files and readmes of the pack, the license files first. */
  documents: z
    .array(
      z.strictObject({
        fileId: idSchema,
        path: text,
        size: count,
        kind: z.enum(["license", "readme"]),
      }),
    )
    .readonly(),
  /** How many there are besides those. */
  moreDocuments: count,
};

const licenseSummarySchema = z.strictObject({
  id: idSchema,
  slug: text,
  name: text,
  url: maybeText,
  isCurated: z.boolean(),
  packs: z.strictObject({ confirmed: count, proposed: count }),
  hasCopy: z.boolean(),
  revision: revisionSchema,
  terms: z.array(termSchema).readonly(),
});
const inboxItemFields = {
  /** Names the item in a dismissal, together with the fingerprint. */
  key: text,
  fingerprint: revisionSchema,
  about: z.enum(["license", "pack", "asset", "archive"]),
  /** Null when it is about several. */
  subject: z
    .strictObject({
      id: idSchema,
      /** The path of an archive, and otherwise the name. */
      name: text,
      /** Null for everything but an asset. */
      assetKind: z.enum(ASSET_KINDS).nullable(),
    })
    .nullable(),
  canDismiss: z.boolean(),
};

/**
 * A notice (spec §11.1). It is the same in the Inbox and on the page of what it is about. Names,
 * paths and reasons are to be shown as text.
 */
const inboxItemSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("confirm-license"),
    license: licenseSummarySchema,
    /** The number to show, because the one in the license counts ignored packs too. */
    packs: count,
    /** The name of that pack when there is only one. */
    onlyPack: maybeText,
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("choose-license"),
    /** Null for all packs that name no vendor. */
    vendor: namedSchema.nullable(),
    /** Only the one of the page in the details of a pack and of an asset. */
    packs: z.array(z.strictObject({ id: idSchema, name: text })).readonly(),
    /** How many packs it is about, also where `packs` has one of them. */
    packCount: count,
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("license-copy"),
    licenseId: idSchema,
    name: text,
    url: text,
    /** Why the page was not saved, or null when that was not tried to the end. */
    reason: maybeText,
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("possible-update"),
    archiveId: idSchema,
    path: text,
    packName: text,
    /** Both are null when an older version held the archive. */
    sameFiles: maybeCount,
    files: maybeCount,
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("failed-import"),
    archiveId: idSchema,
    path: text,
    reason: text,
    /** Folders in the library that its imports left alone. */
    keptFolders: z.array(text).readonly(),
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("sidecar"),
    archiveId: idSchema,
    path: text,
    problem: z.enum(["changed", "invalid", "unmatched"]),
    detail: text,
    /** How many of its paths do not fit, or null when that is not the problem. */
    paths: maybeCount,
  }),
  z.strictObject({
    ...inboxItemFields,
    /** Their sidecars claim what only a person can say. A restore can keep that (spec §6.4). */
    type: z.literal("sidecar-claims"),
    /** Only the one of the page in the details of a pack and of an asset. */
    packs: z.array(z.strictObject({ id: idSchema, name: text })).readonly(),
    /** How many packs it is about, also where `packs` has one of them. */
    packCount: count,
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("file-missing"),
    packId: idSchema,
    /** How many files are gone, and of how many assets. Without those of ignored assets. */
    files: count,
    assets: count,
  }),
  z.strictObject({
    ...inboxItemFields,
    type: z.literal("ready-for-review"),
    /** Only the one of the page in the details of a pack and of an asset. For a review. */
    packs: z
      .array(z.strictObject({ id: idSchema, name: text, revision: revisionSchema }))
      .readonly(),
    /** How many packs it is about, also where `packs` has one of them. */
    packCount: count,
  }),
]);
export type InboxItemView = z.infer<typeof inboxItemSchema>;

/** In the order of the Inbox. */
const noticesSchema = z.array(inboxItemSchema).readonly();

export const packDetailsSchema = z.strictObject({
  id: idSchema,
  name: text,
  description: maybeText,
  vendor: namedSchema.nullable(),
  sourceUrl: maybeText,
  version: maybeText,
  status: z.enum(STATUSES),
  collection: namedSchema.nullable(),
  assets: count,
  files: count,
  license: appliedLicenseSchema.nullable(),
  hasLicenseCopy: z.boolean().nullable(),
  policy: policyResultSchema,
  entitlement: z
    .strictObject({
      store: maybeText,
      account: maybeText,
      orderRef: maybeText,
      purchasedAt: maybeText,
      seats: maybeCount,
      receipt: maybeText,
      notes: maybeText,
      /** The license that was bought. The pack can have another one by now. */
      licenseId: idSchema,
      licenseName: text,
      /** For an edit, which is refused when it is another one by then. */
      revision: revisionSchema,
    })
    .nullable(),
  tags: z.array(tagSchema).readonly(),
  provenance: z.array(provenanceSchema).readonly(),
  archives: z
    .array(
      z.strictObject({
        id: idSchema,
        path: text,
        kind: z.enum(["archive", "folder"]),
        size: count,
        state: z.enum(ARCHIVE_STATES),
      }),
    )
    .readonly(),
  /** For an edit. It covers the fields that can be edited, but not the entitlement. */
  editRevision: revisionSchema,
  /** For a review. It covers every value, tag and status of the pack and its assets. */
  reviewRevision: revisionSchema,
  ...documentsSchema,
  /** Its own and those of its license. */
  notices: noticesSchema,
});
export type PackDetailsView = z.infer<typeof packDetailsSchema>;

export const assetDetailsSchema = assetCardSchema.extend({
  packName: text,
  /** Those of its pack. */
  vendor: namedSchema.nullable(),
  collection: namedSchema.nullable(),
  description: maybeText,
  style: maybeText,
  status: z.enum(STATUSES),
  license: appliedLicenseSchema.nullable(),
  policy: policyResultSchema,
  /** Whether the license is the asset's own and not its pack's. */
  hasOwnLicense: z.boolean(),
  tags: z.array(tagSchema).readonly(),
  provenance: z.array(provenanceSchema).readonly(),
  files: z
    .array(
      z.strictObject({
        id: idSchema,
        path: text,
        size: count,
        mime: maybeText,
        width: maybeCount,
        height: maybeCount,
        durationMs: z.number().min(0).nullable(),
        frameCount: maybeCount,
        frameIndex: maybeCount,
        form: maybeText,
        isPrimary: z.boolean(),
        /** Whether the last look at the disk did not find it. */
        isMissing: z.boolean(),
      }),
    )
    .readonly(),
  /** Whether the browser should take a picture of the model and send it (spec §8). */
  wantsCapture: z.boolean(),
  /** For a split or a merge, which are refused when it is another one by then. */
  revision: revisionSchema,
  /** For an edit. It covers the fields that can be edited, and nothing else. */
  editRevision: revisionSchema,
  /** Its own first, and then those of its pack and of the license that applies. */
  notices: noticesSchema,
});
export type AssetDetailsView = z.infer<typeof assetDetailsSchema>;

/** The name and the kind of the asset that stays after a split, which follow from its files. */
export const remainingSchema = z.strictObject({ name: text, kind: z.enum(ASSET_KINDS) });
export type Remaining = z.infer<typeof remainingSchema>;

export const splitSchema = z.strictObject({
  /** Of the new asset. */
  id: idSchema,
  remaining: remainingSchema,
});
export type Split = z.infer<typeof splitSchema>;

export const mergedSchema = z.strictObject({
  /** The first 50 values of a person that the merged asset does not have. */
  dropped: z.array(z.strictObject({ assetName: text, field: text, value: text })).readonly(),
  moreDropped: count,
  /** The merge took back a person's review of some of the files. */
  needsReview: z.boolean(),
  /** The merge took back a person's confirmation of the license for some of the files. */
  needsConfirmation: z.boolean(),
});
export type Merged = z.infer<typeof mergedSchema>;

export const licensesSchema = z.strictObject({
  items: z
    .array(
      licenseSummarySchema.extend({
        /** How many the page of the license shows. */
        notices: count,
      }),
    )
    .readonly(),
});
export type Licenses = z.infer<typeof licensesSchema>;

export const licenseDetailsSchema = licenseSummarySchema.extend({
  version: maybeText,
  publisher: maybeText,
  spdxId: maybeText,
  /** What to write where the creator has to be credited. */
  creditText: maybeText,
  /** For an edit. It covers the details and the terms, and no saved copy. */
  editRevision: revisionSchema,
  uses: z
    .array(
      z.strictObject({
        packId: idSchema,
        name: text,
        state: z.enum(["proposed", "confirmed"]),
        isPackLicense: z.boolean(),
        evidence: z.enum(EVIDENCE),
        assetOverrides: count,
        revision: revisionSchema,
        ...documentsSchema,
      }),
    )
    .readonly(),
  copies: z
    .array(
      z.strictObject({
        id: idSchema,
        source: z.enum(COPY_SOURCES),
        url: maybeText,
        fileId: idSchema.nullable(),
        mediaType: text,
        /** To be shown as text and never as a page (AC-L15). */
        text: maybeText,
        takenAt: time,
        takenBy: text,
      }),
    )
    .readonly(),
  /** The last visit to the page at the license's address. Null when there was none. */
  lastVisit: z
    .strictObject({
      at: time,
      /** Unchanged means that the newest copy has the same text. */
      outcome: z.enum(VISIT_OUTCOMES),
      /** Null when the page was read. */
      reason: maybeText,
    })
    .nullable(),
  /** Whether a visit waits or runs. */
  isVisitPending: z.boolean(),
  notices: noticesSchema,
});
export type LicenseDetailsView = z.infer<typeof licenseDetailsSchema>;

export const confirmedSchema = z.strictObject({
  /** In how many of the packs something changed. */
  confirmed: count,
});
export type Confirmed = z.infer<typeof confirmedSchema>;

const policySummarySchema = z.strictObject({
  id: idSchema,
  name: text,
  rules: policyRulesSchema,
  allowUnconfirmed: z.boolean(),
  /** True for exactly one. */
  isDefault: z.boolean(),
  revision: revisionSchema,
  /** How many assets of the library pass, of all that are not ignored. */
  passing: count,
  total: count,
});
/** By name. */
export const policiesSchema = z.strictObject({ items: z.array(policySummarySchema).readonly() });
export type Policies = z.infer<typeof policiesSchema>;

/** The most frequent reason first. An asset counts for each of its reasons. */
const blockedAssetsSchema = z
  .array(z.strictObject({ reason: z.enum(BLOCK_REASONS), assets: count }))
  .readonly();
export const policyDetailsSchema = policySummarySchema.extend({ blockedBy: blockedAssetsSchema });
export type PolicyDetailsView = z.infer<typeof policyDetailsSchema>;

/** What rules that are not saved would do. */
export const policyEffectSchema = z.strictObject({
  passing: count,
  total: count,
  blockedBy: blockedAssetsSchema,
});
export type PolicyEffectView = z.infer<typeof policyEffectSchema>;

export const changedPacksSchema = z.strictObject({
  /** In how many of the packs something changed. */
  changed: count,
});
export type ChangedPacksView = z.infer<typeof changedPacksSchema>;

export const reviewedPacksSchema = changedPacksSchema.extend({
  /** The ids of those that changed since they were shown, and were left out. */
  outdated: z.array(idSchema).readonly(),
});
export type ReviewedPacksView = z.infer<typeof reviewedPacksSchema>;

export const savedCopySchema = z.strictObject({
  id: idSchema,
  /** False when the newest copy had this text already, and then this is its id. */
  isNew: z.boolean(),
});
export type SavedCopy = z.infer<typeof savedCopySchema>;

export const inboxSchema = z.strictObject({ items: noticesSchema });
export type Inbox = z.infer<typeof inboxSchema>;

export const archivesSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: idSchema,
        path: text,
        kind: z.enum(["archive", "folder"]),
        size: count,
        state: z.enum(ARCHIVE_STATES),
        error: maybeText,
        firstSeenAt: time,
        packId: idSchema.nullable(),
        /** The pack that a held archive may be a new version of. */
        possibleUpdateOf: z.strictObject({ id: idSchema, name: text }).nullable(),
        sidecar: z
          .strictObject({
            path: text,
            /** Whether it changed and waits for `apply-sidecar`. */
            isPending: z.boolean(),
            error: maybeText,
          })
          .nullable(),
      }),
    )
    .readonly(),
});
export type Archives = z.infer<typeof archivesSchema>;

export const activitySchema = z.strictObject({
  /** Another one after each change of the library that a page can show. */
  libraryVersion: text,
  /** How many items the Inbox has. */
  inbox: count,
  running: z
    .array(
      z.strictObject({
        id: idSchema,
        type: text,
        /** Null for work that is about no archive. */
        archive: z.strictObject({ id: idSchema, path: text }).nullable(),
        startedAt: time,
      }),
    )
    .readonly(),
  waiting: count,
  /** The last 50, the newest first. */
  imports: z
    .array(
      z.strictObject({
        archiveId: idSchema,
        path: text,
        state: z.enum(ARCHIVE_STATES),
        finishedAt: time,
        error: maybeText,
        packId: idSchema.nullable(),
        packName: maybeText,
        /** Null when the archive was not imported. */
        files: maybeCount,
        assets: maybeCount,
        /** At most 20 of them. */
        warnings: z.array(text).readonly(),
        warningCount: count,
      }),
    )
    .readonly(),
  /** Packs whose last restore failed, at most 50, the newest first. */
  failedRestores: z
    .array(z.strictObject({ packId: idSchema, packName: text, failedAt: time, error: text }))
    .readonly(),
});
export type Activity = z.infer<typeof activitySchema>;

export const settingsSchema = z.strictObject({
  libraryRoot: text,
  downloadsDir: text,
  dataDir: text,
  publicBaseUrl: text,
  hasPassword: z.boolean(),
  tools: z
    .array(
      z.strictObject({
        name: text,
        /** The environment variable that says where the tool is. */
        variable: text,
        path: maybeText,
        isFound: z.boolean(),
      }),
    )
    .readonly(),
});
export type Settings = z.infer<typeof settingsSchema>;

/** It names each license of the pack, of which there can be a hundred. */
const MAX_RESTORE_REVISION = 50_000;

const differentPacks = <T>(idOf: (pack: T) => string) =>
  [
    (packs: readonly T[]) => new Set(packs.map(idOf)).size === packs.length,
    "Expected each pack once.",
  ] as const;

export const foretellRestoreRequestSchema = z.strictObject({
  packIds: z
    .array(idSchema)
    .min(1)
    .max(MAX_RESTORED_PACKS)
    .refine(...differentPacks((id: string) => id))
    .readonly(),
});
export type ForetellRestoreRequest = z.infer<typeof foretellRestoreRequestSchema>;

/** What a trusted restore would change (spec §6.4). */
export const foretoldRestoresSchema = z.strictObject({
  packs: z
    .array(
      z.strictObject({
        packId: idSchema,
        packName: text,
        /** Both go back with the request. They are null when there is a problem. */
        sidecar: maybeText,
        revision: maybeText,
        /** At most 200, with what a person decided before everything else. */
        changes: z
          .array(
            z.strictObject({
              subject: z.strictObject({
                about: z.enum(["pack", "asset", "license"]),
                /** Null for something new, and for several assets. */
                id: idSchema.nullable(),
                name: maybeText,
                /** How many assets have the same change. */
                count,
              }),
              /**
               * The name that it has in a sidecar. A term is a change of the license itself, or of
               * the pack and its assets when those get another license.
               */
              field: text,
              /** Never the same two. For a list, what goes away and what is added. */
              from: maybeText,
              to: maybeText,
              isPersonal: z.boolean(),
              /** The value stays, and the texts are who wrote it. */
              isRecord: z.boolean(),
            }),
          )
          .readonly(),
        moreChanges: count,
        /** How many changes replace what a person decided, also of those that are not listed. */
        personal: count,
        /** Other packs with a license that would change. */
        otherPacks: count,
        /** Every license that would become confirmed here, with all of its terms. */
        confirmed: z
          .array(
            z.strictObject({
              /** Null for a license that the restore makes. */
              id: idSchema.nullable(),
              name: text,
              terms: z.array(termSchema).readonly(),
            }),
          )
          .readonly(),
        /**
         * What the sidecar says in vain, at most 200. `path` is the first one of an entry, or the
         * name of a license for the last four reasons.
         */
        leftOut: z
          .array(z.strictObject({ path: text, reason: z.enum(LEFT_OUT_REASONS) }))
          .readonly(),
        moreLeftOut: count,
        /** The sidecar was made for an archive with other content. */
        isOtherArchive: z.boolean(),
        /** Why the pack cannot be restored. */
        problem: maybeText,
      }),
    )
    .readonly(),
});
export type ForetoldRestores = z.infer<typeof foretoldRestoresSchema>;

export const restoreRequestSchema = z.strictObject({
  packs: z
    .array(
      z.strictObject({
        packId: idSchema,
        sidecar: z.string().min(1).max(100),
        revision: z.string().min(1).max(MAX_RESTORE_REVISION),
      }),
    )
    .min(1)
    .max(MAX_RESTORED_PACKS)
    .refine(...differentPacks((pack: { readonly packId: string }) => pack.packId))
    .readonly(),
});
export type RestoreRequest = z.infer<typeof restoreRequestSchema>;

/** The packs that are not what was shown any more are left as they are. */
export const restoresSchema = z.strictObject({
  queued: count,
  changed: z.array(z.strictObject({ packId: idSchema, packName: text })).readonly(),
});
export type Restores = z.infer<typeof restoresSchema>;

/** Asks for the sidecars of these packs, or of all packs (spec §6.5). */
export const exportRequestSchema = z.strictObject({
  packIds: z.array(idSchema).min(1).max(MAX_PACKS).readonly().optional(),
});
export type ExportRequest = z.infer<typeof exportRequestSchema>;

/** The running or last export, or null when there was none. */
export const sidecarExportSchema = z
  .strictObject({
    startedAt: time,
    /** Null while it runs. */
    finishedAt: time.nullable(),
    /** How many packs it is done with, whatever became of them. */
    done: count,
    total: count,
    written: count,
    /** Those whose sidecar said the same already. */
    unchanged: count,
    /** Sidecars that no export wrote, which were replaced and stay beside the new ones. */
    originals: count,
    leftOut: z
      .array(
        z.strictObject({
          packId: idSchema,
          packName: text,
          cause: z.enum(EXPORT_CAUSES),
          /** The same as a sentence, which has the details when the cause is `other`. */
          reason: text,
        }),
      )
      .readonly(),
    moreLeftOut: count,
  })
  .nullable();
export type SidecarExportView = z.infer<typeof sidecarExportSchema>;
