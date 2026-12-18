const ARCHIVE_EXTENSION = /\.(?:zip|7z|rar|tar|tgz|gz|bz2|xz)$/i;
// Each marker needs a separator before it, so `pack-vol1` and `pack-1` keep their numbers.
const VERSION_MARKERS: readonly RegExp[] = [
  /[\s_\-.]+\d{4}[-_.]\d{2}[-_.]\d{2}$/,
  /[\s_\-.]+(?:v|ver|version)[\s_\-.]*\d+(?:\.\d+)*$/i,
  /\s*\(\d+\)$/,
];

function stripArchiveName(filename: string): string {
  let name = filename.slice(filename.lastIndexOf("/") + 1).toLowerCase();
  while (ARCHIVE_EXTENSION.test(name)) name = name.replace(ARCHIVE_EXTENSION, "");
  let previous: string;
  do {
    previous = name;
    for (const marker of VERSION_MARKERS) name = name.replace(marker, "");
  } while (name !== previous);
  return name;
}

/**
 * True when two archive filenames differ only by a version, a date or a copy number. Identical
 * filenames count too, so callers need no separate equality check.
 */
export function isVersionVariant(a: string, b: string): boolean {
  const stemA = stripArchiveName(a);
  return stemA !== "" && stemA === stripArchiveName(b);
}
