import type { AssetCardView, PackDetailsView } from "../../src/api/contract.ts";

// What people read. Each list has every value of the contract, or the types do not check.

export type AssetKind = AssetCardView["kind"];
export type LicenseState = AssetCardView["licenseState"];
export type PackStatus = PackDetailsView["status"];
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
  other: "Other Files",
};

/** For one asset. */
export const KIND_NAMES: Readonly<Record<AssetKind, string>> = {
  sprite: "Sprite",
  spritesheet: "Sprite sheet",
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
  other: "Other file",
};

export const LICENSE_STATE_LABELS: Readonly<Record<LicenseState, string>> = {
  confirmed: "Confirmed",
  proposed: "Not confirmed",
  unknown: "No license found",
};

export const STATUS_LABELS: Readonly<Record<PackStatus, string>> = {
  staged: "Being imported",
  imported: "Imported",
  analyzed: "Analyzed",
  reviewed: "Reviewed",
  ignored: "Ignored",
};

/** Silence is not permission, so it has words of its own (spec §7). */
export const TERM_VALUE_LABELS: Readonly<Record<TermValue, string>> = {
  yes: "Yes",
  no: "No",
  unknown: "Not stated",
};

const NUMBERS = new Intl.NumberFormat("en");
const SIZES = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const UNITS = ["KB", "MB", "GB"] as const;
/** Without a language it takes that of the browser, where the order of a date differs (AC-U79). */
const TIMES = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** A moment in the time and the language of the person who reads it. */
export function formatTime(iso: string): string {
  return TIMES.format(new Date(iso));
}

export function formatNumber(value: number): string {
  return NUMBERS.format(value);
}

/** "1 asset" or "1,382 assets". The noun is in the singular and takes an s. */
export function formatCount(count: number, noun: string): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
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

export function formatSize(bytes: number): string {
  if (bytes < 1024) return formatCount(bytes, "byte");
  let [size, unit] = [bytes / 1024, 0];
  // What would be written as 1,024 is one of the next unit.
  while (Math.round(size * 10) >= 10_240 && unit < UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${SIZES.format(size)} ${UNITS[unit]}`;
}
