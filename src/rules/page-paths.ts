import { ID_PATTERN } from "./ids.ts";

export type Page =
  "library" | "inbox" | "licenses" | "license" | "new-policy" | "policy" | "settings" | "icons";

export interface PagePath {
  readonly page: Page;
  /** Of the license or the policy. The other pages have none. */
  readonly id?: string;
}

/** What a path that anybody may have written leads to. */
export interface ReadPath extends PagePath {
  /** An old link to the page of a pack. The library shows that pack alone instead (AC-U219). */
  readonly packId?: string;
}

/** Only the paths of licenses and policies end in an id (spec §11). */
const PATHS: Readonly<Record<Page, string>> = {
  library: "/",
  inbox: "/inbox",
  licenses: "/licenses",
  license: "/licenses/",
  "new-policy": "/policies/new",
  policy: "/policies/",
  settings: "/settings",
  icons: "/icons",
};
const OLD_PACK = "/packs/";
const PAGES = Object.keys(PATHS) as readonly Page[];

function hasId(page: Page): boolean {
  return page === "license" || page === "policy";
}

/** The page at a path, or null when there is none. The server and the browser both ask this. */
export function readPagePath(path: string): ReadPath | null {
  const packId = idAfter(OLD_PACK, path);
  if (packId !== null) return { page: "library", packId };
  for (const page of PAGES) {
    if (!hasId(page)) {
      if (path === PATHS[page]) return { page };
      continue;
    }
    const id = idAfter(PATHS[page], path);
    if (id !== null) return { page, id };
  }
  return null;
}

function idAfter(start: string, path: string): string | null {
  const id = path.startsWith(start) ? path.slice(start.length) : "";
  return ID_PATTERN.test(id) ? id : null;
}

export function writePagePath({ page, id }: PagePath): string {
  if (hasId(page) !== (id !== undefined)) {
    throw new Error(`The page "${page}" ${hasId(page) ? "needs an" : "has no"} id.`);
  }
  return `${PATHS[page]}${id ?? ""}`;
}
