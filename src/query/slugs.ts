import { slugify } from "../paths.ts";

/** A slug for `text` that nothing else has: the plain one, or the first free one with a number. */
export async function findFreeSlug(
  text: string,
  isTaken: (slug: string) => Promise<boolean>,
): Promise<string> {
  const base = slugify(text);
  for (let number = 1; ; number += 1) {
    const slug = number === 1 ? base : `${base}-${number}`;
    if (!(await isTaken(slug))) return slug;
  }
}
