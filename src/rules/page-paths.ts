import { ID_PATTERN } from "./ids.ts";

export type Page = "library" | "pack" | "inbox" | "licenses" | "license" | "settings" | "icons";

export interface PagePath {
  readonly page: Page;
  /** Of the pack or the license. The other pages have none. */
  readonly id?: string;
}

/** Only the paths of packs and licenses end in an id (spec §11). */
const PATHS: Readonly<Record<Page, string>> = {
  library: "/",
  pack: "/packs/",
  inbox: "/inbox",
  licenses: "/licenses",
  license: "/licenses/",
  settings: "/settings",
  icons: "/icons",
};
const PAGES = Object.keys(PATHS) as readonly Page[];

function hasId(page: Page): boolean {
  return page === "pack" || page === "license";
}

/** The page at a path, or null when there is none. The server and the browser both ask this. */
export function readPagePath(path: string): PagePath | null {
  for (const page of PAGES) {
    if (!hasId(page)) {
      if (path === PATHS[page]) return { page };
      continue;
    }
    const id = path.startsWith(PATHS[page]) ? path.slice(PATHS[page].length) : "";
    if (ID_PATTERN.test(id)) return { page, id };
  }
  return null;
}

export function writePagePath({ page, id }: PagePath): string {
  if (hasId(page) !== (id !== undefined)) {
    throw new Error(`The page "${page}" ${hasId(page) ? "needs an" : "has no"} id.`);
  }
  return `${PATHS[page]}${id ?? ""}`;
}
