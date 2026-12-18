import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import type { SessionView } from "../../src/api/contract.ts";
import type { Address, Page } from "./address.ts";
import { sendJson } from "./api.ts";
import { useActivity, useConnection } from "./live.ts";
import { go, Link } from "./navigation.tsx";
import { useRead } from "./queries.ts";
import { chooseTheme, useTheme } from "./theme.ts";
import { formatNumber } from "./words.ts";

const SEARCH_DELAY_MS = 120;
const MAX_SEARCH = 300;

interface Entry {
  readonly page: "library" | "inbox" | "licenses" | "settings";
  readonly label: string;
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
            {page === "inbox" && <InboxCount />}
          </Link>
        ))}
      </nav>
      <Search address={address} />
      <div className="own">
        <LogOut />
        <button type="button" onClick={() => chooseTheme(otherTheme)}>
          {otherTheme === "dark" ? "Dark Theme" : "Light Theme"}
        </button>
      </div>
    </header>
  );
}

/** How many things need a person. It comes with the activity, so it follows by itself (AC-U7). */
function InboxCount() {
  const count = useActivity().activity?.inbox ?? 0;
  if (count === 0) return null;
  // The space is for those who hear it.
  return (
    <>
      {" "}
      <b className="count">{formatNumber(count)}</b>
    </>
  );
}

/** Only there when a password is set, because without one nobody is logged in (AC-U23). */
function LogOut() {
  const session = useRead<SessionView>("/session", undefined, { isLive: true });
  const { login } = useConnection();
  const logOut = useMutation({
    mutationFn: () => sendJson("POST", "/logout", {}),
    // Starts anew, so that nothing of the library stays in this page.
    onSuccess: () => location.assign("/"),
  });
  if (session.data?.hasPassword !== true || login !== "none") return null;
  return (
    <button type="button" disabled={logOut.isPending} onClick={() => logOut.mutate()}>
      Log Out
    </button>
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
