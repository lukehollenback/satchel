import type { AssetCardView, InboxItemView, PackDetailsView } from "../../src/api/contract.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import type { BlockReason } from "../../src/rules/policy.ts";

export { formatCount, formatNumber, formatSize } from "../../src/format.ts";

// What people read, in Title Case (spec §11.4). Each list has every value of the contract, or the
// types do not check. The words of notices are in `notice-words.ts`, those of terms in the rules.

export type AssetKind = AssetCardView["kind"];
export type LicenseState = AssetCardView["licenseState"];
export type PackStatus = PackDetailsView["status"];
/** What a notice can be about. */
export type SubjectKind = InboxItemView["about"];
type TermValue = NonNullable<PackDetailsView["license"]>["terms"][number]["value"];

/** For headings and filters, in the order in which they are shown. */
export const KIND_LABELS: Readonly<Record<AssetKind, string>> = {
  sprite: "Sprites",
  spritesheet: "Sprite Sheets",
  animation: "Animations",
  tileset: "Tilesets",
  background: "Backgrounds",
  icon: "Icons",
  ui: "Interface",
  vfx: "Effects",
  texture: "Textures",
  material: "Materials",
  model: "Models",
  hdri: "HDRIs",
  shader: "Shaders",
  audio_sfx: "Sounds",
  audio_music: "Music",
  font: "Fonts",
  other: "Other",
};

/** For one asset. */
export const KIND_NAMES: Readonly<Record<AssetKind, string>> = {
  sprite: "Sprite",
  spritesheet: "Sprite Sheet",
  animation: "Animation",
  tileset: "Tileset",
  background: "Background",
  icon: "Icon",
  ui: "Interface",
  vfx: "Effect",
  texture: "Texture",
  material: "Material",
  model: "Model",
  hdri: "HDRI",
  shader: "Shader",
  audio_sfx: "Sound",
  audio_music: "Music",
  font: "Font",
  other: "Other",
};

export const LICENSE_STATE_LABELS: Readonly<Record<LicenseState, string>> = {
  confirmed: "Confirmed",
  proposed: "Not Confirmed",
  unknown: "No License",
};

export const STATUS_LABELS: Readonly<Record<PackStatus, string>> = {
  staged: "Being Imported",
  imported: "Imported",
  analyzed: "Analyzed",
  reviewed: "Reviewed",
  ignored: "Ignored",
};

export type EntitlementField = Exclude<
  keyof NonNullable<PackDetailsView["entitlement"]>,
  "revision" | "licenseId" | "licenseName"
>;

export const ENTITLEMENT_LABELS: Readonly<Record<EntitlementField, string>> = {
  store: "Seller",
  account: "Account",
  orderRef: "Order",
  purchasedAt: "Bought",
  seats: "Seats",
  receipt: "Receipt",
  notes: "Notes",
};

/** In the order in which the Inbox offers them. Each has a glyph of the same name. */
export const SUBJECT_LABELS: Readonly<Record<SubjectKind, string>> = {
  license: "License",
  pack: "Pack",
  asset: "Asset",
  archive: "Archive",
};

/** What has a panel with what is known about it, beside an asset. */
export const INFO_LABELS = {
  pack: "Pack",
  collection: "Collection",
  vendor: "Vendor",
  tag: "Tag",
  license: "License",
} as const;

/** Silence is not permission, so it has words of its own (spec §7). */
export const TERM_VALUE_LABELS: Readonly<Record<TermValue, string>> = {
  yes: "Yes",
  no: "No",
  unknown: "Not Stated",
};

/** What a policy says about an asset. */
export const POLICY_RESULT_LABELS = { allowed: "Allowed", blocked: "Blocked" } as const;

/** Why a policy blocks an asset: the state of its license, or a term of it. */
export const BLOCK_REASON_LABELS = Object.fromEntries([
  ["license_missing", LICENSE_STATE_LABELS.unknown],
  ["license_unconfirmed", LICENSE_STATE_LABELS.proposed],
  ...LICENSE_TERMS.map(({ key, label }) => [key, label]),
]) as Readonly<Record<BlockReason, string>>;

/** What a policy asks of a term, in the order in which it is offered. */
export const RULE_LABELS = {
  any: "Any",
  yes: TERM_VALUE_LABELS.yes,
  no: TERM_VALUE_LABELS.no,
  either: "Yes or No",
} as const;

/** The switch of a policy, and its mark in the list. */
export const ALLOW_UNCONFIRMED = "Allow Unconfirmed Licenses";

/** In the order in which they are offered. */
export const THEME_LABELS = { system: "System", light: "Light", dark: "Dark" } as const;

/** The license that applies has no saved copy of its text (spec §7.1). */
export const COPY_MISSING = "Copy Missing";

/** Without a language it takes that of the browser, where the order of a date differs (AC-U79). */
const TIMES = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** A moment in the time and the language of the person who reads it. */
export function formatTime(iso: string): string {
  return TIMES.format(new Date(iso));
}

/** "0:07", "3:20" or "1:02:03". A sound has a length of at least one second. */
export function formatLength(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const [first, ...others] = parts[0] === 0 ? parts.slice(1) : parts;
  return [first, ...others.map((part) => String(part).padStart(2, "0"))].join(":");
}

/** The last part of a path. */
export function nameOfFile(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Whether the viewer of the pages opens a file. The server asks for pictures of the same ones. */
export function isViewableModel(path: string): boolean {
  return /\.(glb|gltf)$/i.test(path);
}
