import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { isViewableModel } from "../words.ts";

export type AssetFile = AssetDetailsView["files"][number];

export const FILE_GONE = "The file is gone from the disk.";

type WithFiles = Pick<AssetDetailsView, "kind" | "files">;

const primaryFirst = (files: readonly AssetFile[]): readonly AssetFile[] =>
  files.toSorted((a, b) => Number(b.isPrimary) - Number(a.isPrimary));

/** The sound that is played, when the asset is one. */
export function soundOf({ kind, files }: WithFiles): AssetFile | undefined {
  const isSound = kind === "audio_sfx" || kind === "audio_music";
  return isSound ? primaryFirst(files)[0] : undefined;
}

/** The file that the viewer opens, when the asset is a model that it knows. */
export function viewableModelOf({ kind, files }: WithFiles): AssetFile | undefined {
  if (kind !== "model") return undefined;
  return primaryFirst(files).find(({ path }) => isViewableModel(path));
}
