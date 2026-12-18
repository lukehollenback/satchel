import {
  compareText,
  isFormatName,
  type MediaClass,
  mediaClassOf,
  parseTrailingNumber,
  splitPath,
  splitSizeSuffix,
} from "./path-parts.ts";
import {
  EXPLICIT_ANIMATION_WORDS,
  hasAnyWord,
  ICON_WORDS,
  isShadowFolder,
  isSizeToken,
  isWithBackgroundFolder,
  isWithoutBackgroundFolder,
  MOTION_WORDS,
  splitWords,
} from "./words.ts";

export interface GroupingFile {
  readonly path: string;
  readonly width: number | null;
  readonly height: number | null;
  /** Pack-relative texture paths a model file names. */
  readonly references: readonly string[];
}

export type GroupRule = "sidecar" | "sheet" | "model" | "animation" | "forms" | "single";

export interface GroupMember {
  readonly path: string;
  readonly frameIndex: number | null;
  readonly form: string | null;
}

export interface FileGroup {
  readonly rule: GroupRule;
  readonly primary: string;
  readonly members: readonly GroupMember[];
}

const SHEET_IMAGES = new Set(["png", "webp", "jpg"]);
const SHEET_DATA = new Set(["json", "atlas", "xml"]);
const MODEL_EXTENSIONS = new Set(["glb", "gltf", "fbx", "obj", "blend", "dae"]);
const MIN_FRAMES = 3;

interface Entry {
  readonly file: GroupingFile;
  readonly folders: readonly string[];
  readonly base: string;
  readonly ext: string;
}

function member(path: string, frameIndex: number | null = null, form: string | null = null) {
  return { path, frameIndex, form } satisfies GroupMember;
}

/** Same folder and same base name, ignoring the case of the name. */
function siblingKey(entry: Entry): string {
  return `${entry.folders.join("/")}\0${entry.base.toLowerCase()}`;
}

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function pixels(entry: Entry): number {
  return (entry.file.width ?? 0) * (entry.file.height ?? 0);
}

export function groupFiles(files: readonly GroupingFile[]): readonly FileGroup[] {
  const entries: Entry[] = files
    .map((file) => ({ file, ...splitPath(file.path) }))
    .sort((a, b) => compareText(a.file.path, b.file.path));
  const claimed = new Set<string>();
  const groups: FileGroup[] = [];

  const free = (entry: Entry): boolean => !claimed.has(entry.file.path);
  const claim = (group: FileGroup): void => {
    for (const m of group.members) claimed.add(m.path);
    groups.push(group);
  };

  groupSheets(entries, free, claim);
  groupModels(entries, free, claim);
  groupAnimations(entries, free, claim);
  groupForms(entries, free, claim);
  for (const entry of entries) {
    if (free(entry))
      claim({ rule: "single", primary: entry.file.path, members: [member(entry.file.path)] });
  }

  return groups.sort((a, b) => compareText(a.primary, b.primary));
}

type Free = (entry: Entry) => boolean;
type Claim = (group: FileGroup) => void;

function groupSheets(entries: readonly Entry[], free: Free, claim: Claim): void {
  const dataBySibling = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (!SHEET_DATA.has(entry.ext)) continue;
    pushTo(dataBySibling, siblingKey(entry), entry);
  }
  for (const image of entries) {
    if (!free(image) || !SHEET_IMAGES.has(image.ext)) continue;
    const data = (dataBySibling.get(siblingKey(image)) ?? []).filter(free);
    if (data.length === 0) continue;
    claim({
      rule: "sheet",
      primary: image.file.path,
      members: [image, ...data].map((e) => member(e.file.path)),
    });
  }
}

function groupModels(entries: readonly Entry[], free: Free, claim: Claim): void {
  const byPath = new Map(entries.map((entry) => [entry.file.path, entry]));
  const bySibling = new Map<string, Entry[]>();
  for (const entry of entries) {
    pushTo(bySibling, siblingKey(entry), entry);
  }
  for (const model of entries) {
    if (!free(model) || !MODEL_EXTENSIONS.has(model.ext)) continue;
    const related = new Map<string, Entry>();
    const add = (entry: Entry | undefined): void => {
      if (entry && entry !== model && free(entry)) related.set(entry.file.path, entry);
    };
    for (const reference of model.file.references) {
      const target = byPath.get(reference);
      if (target && mediaClassOf(target.ext) === "image") add(target);
    }
    for (const sibling of bySibling.get(siblingKey(model)) ?? []) {
      const isTexture = mediaClassOf(sibling.ext) === "image";
      const isMaterial = model.ext === "obj" && sibling.ext === "mtl";
      if (isTexture || isMaterial) add(sibling);
    }
    const rest = [...related.values()].sort((a, b) => compareText(a.file.path, b.file.path));
    claim({
      rule: "model",
      primary: model.file.path,
      members: [model, ...rest].map((e) => member(e.file.path)),
    });
  }
}

interface Frame {
  readonly entry: Entry;
  readonly number: number;
}

function groupAnimations(entries: readonly Entry[], free: Free, claim: Claim): void {
  // Bucket by folder, extension and stem, then walk each bucket in number order.
  const buckets = new Map<string, { stem: string; frames: Frame[] }>();
  for (const entry of entries) {
    const known = entry.file.width !== null && entry.file.height !== null;
    if (!free(entry) || !known || mediaClassOf(entry.ext) !== "image") continue;
    const trailing = parseTrailingNumber(entry.base);
    if (!trailing) continue;
    const key = `${entry.folders.join("/")}\0${entry.ext}\0${trailing.stem.toLowerCase()}`;
    const bucket = buckets.get(key) ?? { stem: trailing.stem, frames: [] };
    bucket.frames.push({ entry, number: trailing.number });
    buckets.set(key, bucket);
  }

  for (const { stem, frames } of buckets.values()) {
    frames.sort((a, b) => a.number - b.number || compareText(a.entry.file.path, b.entry.file.path));
    let run: Frame[] = [];
    const flush = (): void => {
      if (run.length >= MIN_FRAMES && namesAnimation(run[0]?.entry, stem)) {
        claim({
          rule: "animation",
          primary: run[0]?.entry.file.path ?? "",
          members: run.map((frame, index) => member(frame.entry.file.path, index)),
        });
      }
      run = [];
    };
    for (const frame of frames) {
      const last = run[run.length - 1];
      const continues =
        last !== undefined &&
        frame.number === last.number + 1 &&
        frame.entry.file.width === last.entry.file.width &&
        frame.entry.file.height === last.entry.file.height;
      if (!continues) flush();
      run.push(frame);
    }
    flush();
  }
}

/**
 * The files in the order of their numbers when they are one series: at least three images that
 * differ in nothing but a trailing number. Null for any others. The names need no animation word,
 * so this is only for files of which a person says that they belong together (spec §5.4).
 */
export function orderSeries<T extends GroupingFile>(
  files: readonly T[],
  { canHaveGaps }: { readonly canHaveGaps: boolean },
): readonly T[] | null {
  if (files.length < MIN_FRAMES) return null;
  const kinds = new Set<string>();
  const byNumber = new Map<number, T>();
  for (const file of files) {
    const { folders, base, ext } = splitPath(file.path);
    const trailing = parseTrailingNumber(base);
    if (!trailing || file.width === null || mediaClassOf(ext) !== "image") return null;
    const { stem, number } = trailing;
    kinds.add(JSON.stringify([folders, ext, stem.toLowerCase(), file.width, file.height]));
    byNumber.set(number, file);
  }
  if (kinds.size > 1 || byNumber.size < files.length) return null;
  const ordered = [...byNumber].sort(([a], [b]) => a - b);
  const isWhole = ordered.every(([number], index) => number === (ordered[0]?.[0] ?? 0) + index);
  return isWhole || canHaveGaps ? ordered.map(([, file]) => file) : null;
}

/** Spec §5.4 rule 4: an animation word near the file, and only an explicit one for icon paths. */
function namesAnimation(first: Entry | undefined, stem: string): boolean {
  if (!first) return false;
  const nearby = [...splitWords(stem), ...first.folders.slice(-2).flatMap(splitWords)];
  const pathWords = [...first.folders.flatMap(splitWords), ...splitWords(stem)];
  if (hasAnyWord(pathWords, ICON_WORDS)) return hasAnyWord(nearby, EXPLICIT_ANIMATION_WORDS);
  return hasAnyWord(nearby, MOTION_WORDS) || hasAnyWord(nearby, EXPLICIT_ANIMATION_WORDS);
}

interface FormInfo {
  readonly entry: Entry;
  readonly mediaClass: MediaClass;
  readonly key: string;
  readonly form: string;
}

function describeForm(
  entry: Entry,
  mediaClass: MediaClass,
  withoutParents: ReadonlySet<string>,
): FormInfo {
  const kept: string[] = [];
  const removed: string[] = [];
  entry.folders.forEach((folder, index) => {
    const lower = folder.toLowerCase();
    // A plain `background` folder is a version only when a `without` twin sits beside it.
    const isBackgroundVersion =
      isWithoutBackgroundFolder(folder) ||
      (isWithBackgroundFolder(folder) &&
        withoutParents.has(entry.folders.slice(0, index).join("/").toLowerCase()));
    if (
      isFormatName(folder) ||
      isShadowFolder(folder) ||
      isSizeToken(folder) ||
      isBackgroundVersion
    ) {
      // A format folder that just repeats the extension says nothing extra.
      if (lower !== entry.ext) removed.push(lower);
    } else {
      kept.push(lower);
    }
  });
  const { stem, size } = splitSizeSuffix(entry.base);
  if (size) removed.push(size);
  return {
    entry,
    mediaClass,
    key: `${mediaClass}\0${kept.join("/")}\0${stem.toLowerCase()}`,
    form: [...removed, entry.ext].join(" "),
  };
}

/** Lowercase parent paths that hold a `without background` folder. */
function parentsWithoutBackground(entries: readonly Entry[]): Set<string> {
  const parents = new Set<string>();
  for (const entry of entries) {
    entry.folders.forEach((folder, index) => {
      if (isWithoutBackgroundFolder(folder)) {
        parents.add(entry.folders.slice(0, index).join("/").toLowerCase());
      }
    });
  }
  return parents;
}

function groupForms(entries: readonly Entry[], free: Free, claim: Claim): void {
  const buckets = new Map<string, FormInfo[]>();
  const withoutParents = parentsWithoutBackground(entries);
  for (const entry of entries) {
    const mediaClass = mediaClassOf(entry.ext);
    if (!free(entry) || !mediaClass) continue;
    const info = describeForm(entry, mediaClass, withoutParents);
    pushTo(buckets, info.key, info);
  }
  for (const candidates of buckets.values()) {
    // Two files in the same form are never one asset: the first path keeps the place.
    const seen = new Set<string>();
    const infos = candidates.filter((info) => !seen.has(info.form) && seen.add(info.form));
    if (infos.length < 2) continue;
    let primary = infos[0] as FormInfo;
    for (const info of infos) if (pixels(info.entry) > pixels(primary.entry)) primary = info;
    const rest = infos.filter((info) => info !== primary);
    claim({
      rule: "forms",
      primary: primary.entry.file.path,
      members: [primary, ...rest].map((info) => member(info.entry.file.path, null, info.form)),
    });
  }
}
