import { normalizeRelPath, packOf, topNameOf } from "../../../src/paths.ts";

export interface UploadFile {
  /** Its path in the upload, with the name of the folder that was chosen first. */
  readonly path: string;
  readonly data: Blob;
}

/** What a person dropped or chose together. */
export interface ChosenFiles {
  readonly files: readonly UploadFile[];
  readonly emptyFolders: readonly string[];
  /** Paths of folders and files that the browser could not read. */
  readonly unreadable: readonly string[];
}

/** What is uploaded on its own: an archive or a folder with its sidecar, or a sidecar alone. */
export interface Unit {
  readonly name: string;
  readonly files: readonly UploadFile[];
  readonly unreadable: readonly string[];
}

/** Splits what was chosen, in the order in which it was chosen (spec §11.3). */
export function splitIntoUnits({ files, unreadable }: ChosenFiles): readonly Unit[] {
  const units = new Map<string, { files: UploadFile[]; unreadable: string[] }>();
  const unitOf = (path: string) => {
    const key = packOf(topNameOf(path));
    let unit = units.get(key);
    if (unit === undefined) {
      unit = { files: [], unreadable: [] };
      units.set(key, unit);
    }
    return unit;
  };
  for (const file of files) unitOf(file.path).files.push(file);
  for (const path of unreadable) unitOf(path).unreadable.push(normalizeRelPath(path));
  return [...units].map(([pack, unit]) => {
    const paths = [...unit.files.map(({ path }) => path), ...unit.unreadable];
    const names = new Set(paths.map(topNameOf));
    const [first = pack] = names;
    return { name: names.has(pack) ? pack : first, ...unit };
  });
}
