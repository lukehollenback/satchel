import { foldersAbove, isArchiveName, packOf } from "../paths.ts";

const MAX_NAMES = 3;
const LIST = new Intl.ListFormat("en");

/**
 * The warning of a folder pack that holds sidecars with their archive or folder beside them, or null
 * when it has none (AC-I40). Each would be a pack of its own if the folder only organized, so whoever
 * put them there expects their names and licenses (spec §5.1). `paths` are all files of the folder.
 */
export function describeUnusedSidecars(paths: readonly string[]): string | null {
  const sidecars = paths.filter((path) => packOf(path) !== path);
  if (sidecars.length === 0) return null;
  const packs = new Set([...paths.filter(isArchiveName), ...paths.flatMap(foldersAbove)]);
  const unused = sidecars.filter((path) => packs.has(packOf(path))).sort();
  if (unused.length === 0) return null;
  const names = unused.slice(0, MAX_NAMES).map((path) => `"${path}"`);
  const more = unused.length - names.length;
  const listed = LIST.format(more > 0 ? [...names, `${more} more`] : names);
  const count =
    unused.length === 1 ? "1 sidecar in it was" : `${unused.length} sidecars in it were`;
  return `This folder is one pack, so ${count} not applied: ${listed}. To use them, put the archives and folders that they belong to into downloads on their own, each with its sidecar. Or take the loose files out of the folder and rename it.`;
}
