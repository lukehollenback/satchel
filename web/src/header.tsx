import { type ReactNode, useEffect, useRef, useState } from "react";

import type { Address, Page } from "./address.ts";
import { go, Link } from "./navigation.tsx";
import { chooseTheme, useTheme } from "./theme.ts";

const SEARCH_DELAY_MS = 120;
const MAX_SEARCH = 300;

interface Entry {
  readonly page: "library" | "inbox" | "licenses" | "settings";
  readonly label: ReactNode;
  /** The pages that belong to it. */
  readonly pages: readonly Page[];
}

const ENTRIES: readonly Entry[] = [
  { page: "library", label: "Library", pages: ["library", "pack"] },
  { page: "inbox", label: "Inbox", pages: ["inbox"] },
  { page: "licenses", label: "Licenses", pages: ["licenses", "license"] },
  { page: "settings", label: "Settings", pages: ["settings"] },
];

export function Header({ address }: { readonly address: Address }) {
  const theme = useTheme();
  const otherTheme = theme === "dark" ? "light" : "dark";
  return (
    <header className="header">
      <span className="mark">Satchel</span>
      <nav aria-label="Main">
        {ENTRIES.map(({ page, label, pages }) => (
          <Link
            key={page}
            to={{ page, filter: {} }}
            aria-current={pages.includes(address.page) ? "page" : undefined}
          >
            {label}
          </Link>
        ))}
      </nav>
      <Search address={address} />
      <button type="button" className="theme" onClick={() => chooseTheme(otherTheme)}>
        {otherTheme === "dark" ? "Dark Theme" : "Light Theme"}
      </button>
    </header>
  );
}

/** Searches the pack that is open, or the library from everywhere else. */
function Search({ address }: { readonly address: Address }) {
  const query = address.filter.query ?? "";
  const [text, setText] = useState(query);
  const written = useRef(query);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Another address, for example after back, has another search. Its own one changes nothing.
  useEffect(() => {
    if (query === written.current) return;
    clearTimeout(timer.current);
    written.current = query;
    setText(query);
  }, [query]);

  const search = (value: string): void => {
    setText(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      written.current = value;
      const { query: _, ...others } = address.filter;
      const filter = value === "" ? others : { ...others, query: value };
      const place: Address =
        address.page === "pack" ? { ...address, filter } : { page: "library", filter };
      // Back leads to what was there before the search, and not through each letter of it.
      go(place, { isReplacing: query !== "" });
    }, SEARCH_DELAY_MS);
  };

  return (
    <input
      type="search"
      className="search"
      placeholder="Search names, descriptions, tags and file paths"
      aria-label={address.page === "pack" ? "Search this pack" : "Search the library"}
      maxLength={MAX_SEARCH}
      value={text}
      onChange={(event) => search(event.target.value)}
    />
  );
}
