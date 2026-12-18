import { isLicenseFile } from "../rules/evidence.ts";
import { type FileGroup, groupFiles } from "../rules/grouping.ts";
import { type AssetKind, deriveKind, isNonAsset } from "../rules/kinds.ts";
import { deriveName } from "../rules/naming.ts";
import type { ProbedFile } from "./probe.ts";

export interface AssetDraft {
  readonly group: FileGroup;
  readonly name: string;
  readonly kind: AssetKind;
  readonly status: "imported" | "ignored";
}

/** Turns a pack's files into assets with a first name, kind and status (spec §5.4 and §5.5). */
export function planAssets(files: readonly ProbedFile[], packName: string): readonly AssetDraft[] {
  const byPath = new Map(files.map((file) => [file.path, file]));
  return groupFiles(files).map((group) => {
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

/** Files that are not assets (spec §5.2). A `LICENSE` without an extension needs the second rule. */
function isIgnored(path: string): boolean {
  return isNonAsset(path) || isLicenseFile(path);
}
