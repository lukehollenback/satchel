import { basename, extname } from "node:path";

import type { ArchiveKind } from "./query/archives.ts";
import type { NewAsset } from "./query/assets.ts";
import { isLicenseFile } from "./rules/evidence.ts";
import {
  type FileGroup,
  type GroupingFile,
  type GroupMember,
  groupFiles,
} from "./rules/grouping.ts";
import { type AssetKind, deriveKind, isNonAsset } from "./rules/kinds.ts";
import { deriveName, derivePackName } from "./rules/naming.ts";
import { compareText } from "./rules/path-parts.ts";

/** What grouping, naming and kinds need to know about a file. */
export interface PlannedFile extends GroupingFile {
  readonly durationMs: number | null;
}

/** A group that a sidecar asks for, as far as planning needs to know it. */
export interface GivenGroup {
  readonly asset: { readonly kind?: AssetKind | null | undefined };
  /** In the order of the sidecar, each once. */
  readonly files: readonly string[];
  readonly primary: string | null;
}

export interface AssetDraft {
  readonly group: FileGroup;
  readonly name: string;
  readonly kind: AssetKind;
  readonly status: "imported" | "ignored";
}

/**
 * Turns a pack's files into assets with a first name, kind and status (spec §5.4 and §5.5). The
 * groups of a sidecar win over every rule. What its entries say about an asset is not part of the
 * plan, because `applySidecar` writes that with its own provenance.
 */
export function planAssets(
  files: readonly PlannedFile[],
  packName: string,
  sidecar?: { readonly groups: readonly GivenGroup[] },
): readonly AssetDraft[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  return groupAll(files, sidecar?.groups ?? []).map((group) => {
    const primary = byPath.get(group.primary);
    return {
      group,
      name: deriveName(group, packName),
      kind: deriveKind({
        group,
        width: primary?.width ?? null,
        height: primary?.height ?? null,
        durationMs: primary?.durationMs ?? null,
        packName,
      }),
      status: group.members.every((member) => isIgnored(member.path)) ? "ignored" : "imported",
    };
  });
}

function groupAll(
  files: readonly PlannedFile[],
  entries: readonly GivenGroup[],
): readonly FileGroup[] {
  const automatic = groupFiles(files);
  if (entries.length === 0) return automatic;
  const members = new Map(
    automatic.flatMap((group) => group.members.map((member) => [member.path, member] as const)),
  );
  const taken = new Set(entries.flatMap((entry) => entry.files));
  const rest = groupFiles(files.filter((file) => !taken.has(file.path)));
  return [...entries.map((entry) => toGroup(entry, members)), ...rest].sort((a, b) =>
    compareText(a.primary, b.primary),
  );
}

/**
 * The group of a sidecar entry. Files keep the form labels that the rules would give them. They
 * are frames, in the order of the sidecar, when it says so or when all of them were frames anyway.
 */
function toGroup(
  { asset, files, primary }: GivenGroup,
  automatic: ReadonlyMap<string, GroupMember>,
): FileGroup {
  const isGroup = files.length > 1;
  const isAnimation =
    isGroup &&
    (asset.kind === "animation" ||
      (!asset.kind && files.every((path) => automatic.get(path)?.frameIndex != null)));
  return {
    rule: isAnimation ? "animation" : "sidecar",
    primary: primary ?? files[0] ?? "",
    members: files.map((path, index) => ({
      path,
      frameIndex: isAnimation ? index : null,
      form: (isGroup && automatic.get(path)?.form) || null,
    })),
  };
}

/** Files that are not assets (spec §5.2). A `LICENSE` without an extension needs the second rule. */
function isIgnored(path: string): boolean {
  return isNonAsset(path) || isLicenseFile(path);
}

export function toNewAsset({ group, name, kind, status }: AssetDraft): NewAsset {
  return { name, kind, status, primary: group.primary, members: group.members };
}

/** The first name of a pack, from where its archive or folder is. */
export function packNameOf(archive: { readonly path: string; readonly kind: string }): string {
  const name = basename(archive.path);
  // A dot in a folder name is part of the name.
  const kind: ArchiveKind = archive.kind === "folder" ? "folder" : "archive";
  return derivePackName(kind === "archive" ? basename(name, extname(name)) : name);
}
