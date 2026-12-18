import { type Context, IMPORTER } from "../context.ts";
import {
  listPackAssets,
  listPackFiles,
  listTagSources,
  type PackAsset,
  type PackFile,
} from "../query/regroup.ts";

/** A license with the state that goes with it. `id` is null when nothing is assigned. */
export interface AppliedLicense {
  readonly id: string | null;
  readonly state: string;
  /** The copy of the license that a person confirmed it with, when there was one. */
  readonly confirmedCopyId: string | null;
  /** True when a person chose or confirmed it. */
  readonly isDecided: boolean;
}

/** A pack's files and assets as they are before a sidecar regroups them. */
export class PackContents {
  readonly packId: string;
  readonly files: readonly PackFile[];
  /** The ids of the files by path. */
  readonly fileIds: ReadonlyMap<string, string>;
  /** The license of every asset that has none of its own. */
  readonly packLicense: AppliedLicense;
  readonly #assets: ReadonlyMap<string, PackAsset>;
  readonly #byPath: ReadonlyMap<string, PackFile>;
  readonly #byAsset: ReadonlyMap<string, readonly PackFile[]>;

  constructor(
    packId: string,
    files: readonly PackFile[],
    assets: readonly PackAsset[],
    packLicense: AppliedLicense,
  ) {
    this.packId = packId;
    this.files = files;
    this.packLicense = packLicense;
    this.fileIds = new Map(files.map((file) => [file.path, file.id]));
    this.#assets = new Map(assets.map((asset) => [asset.id, asset]));
    this.#byPath = new Map(files.map((file) => [file.path, file]));
    this.#byAsset = Map.groupBy(files, (file) => file.assetId);
  }

  static async load(
    ctx: Context,
    packId: string,
    packLicense: AppliedLicense,
  ): Promise<PackContents> {
    const files = await listPackFiles(ctx, packId);
    return new PackContents(packId, files, await listPackAssets(ctx, packId), packLicense);
  }

  fileAt(path: string): PackFile {
    const file = this.#byPath.get(path);
    if (!file) throw new Error(`The file "${path}" is missing from the pack.`);
    return file;
  }

  filesIn(asset: PackAsset): readonly PackFile[] {
    return this.#byAsset.get(asset.id) ?? [];
  }

  assetOf(path: string): PackAsset {
    const asset = this.#assets.get(this.fileAt(path).assetId);
    if (!asset) throw new Error(`The asset of "${path}" is missing from the pack.`);
    return asset;
  }

  /** The assets that these files are in, that of the first file first. */
  assetsOf(paths: readonly string[]): readonly PackAsset[] {
    return [...new Set(paths.map((path) => this.assetOf(path)))];
  }

  /** The license that applies to an asset: its own when set, otherwise its pack's (spec §7). */
  licenseOf(asset: PackAsset): AppliedLicense {
    return ownLicense(asset) ?? this.packLicense;
  }
}

/** Null for an asset that inherits the license of its pack. */
export function ownLicense(asset: PackAsset): AppliedLicense | null {
  if (asset.licenseId === null) return null;
  return {
    id: asset.licenseId,
    state: asset.licenseState ?? "unknown",
    confirmedCopyId: asset.confirmedCopyId,
    isDecided: isDecided(asset, "license"),
  };
}

/** True when a sidecar may not replace a license, because a person stands behind it. */
export function isHeldByPerson(license: AppliedLicense): boolean {
  return license.id !== null && (license.state === "confirmed" || license.isDecided);
}

/** True when a person wrote or accepted the value of a field. */
export function isDecided(asset: PackAsset, field: string): boolean {
  return asset.written.get(field)?.isDecided === true;
}

const VALUE_FIELDS = ["name", "kind", "description", "style"] as const;

/**
 * What agents and persons wrote about the assets, by asset. Values that came from an importer or a
 * sidecar's own source are left out, because nobody worked on them in this library.
 */
export async function listWrittenValues(
  ctx: Context,
  packId: string,
): Promise<(asset: PackAsset) => readonly WrittenValue[]> {
  const tags = await listTagSources(ctx, packId);
  return (asset) => [
    ...VALUE_FIELDS.flatMap((field): WrittenValue[] => {
      const origin = asset.written.get(field);
      return !origin || origin.source === IMPORTER.source
        ? []
        : [{ field, isDecided: origin.isDecided }];
    }),
    ...(tags.get(asset.id) ?? [])
      .filter((source) => source !== IMPORTER.source)
      .map((source) => ({ field: "tags", isDecided: source === "human" })),
  ];
}

export interface WrittenValue {
  readonly field: string;
  readonly isDecided: boolean;
}
