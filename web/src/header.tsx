import { type FocusEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";

import { type Address, nameOfPage, type Page } from "./address.ts";
import { Glyph } from "./glyph.tsx";
import type { GlyphName } from "./glyphs.ts";
import { useActivity } from "./live.ts";
import { Logo } from "./logo.tsx";
import { go, Link, readCurrentAddress } from "./navigation.tsx";
import { useSmallWindow } from "./small-window.ts";
import { TopBarPlace } from "./top-bar.tsx";
import { formatNumber } from "./words.ts";

const SEARCH_DELAY_MS = 120;
const MAX_SEARCH = 300;

interface Entry {
  readonly page: "library" | "inbox" | "licenses" | "settings";
  readonly label: string;
  readonly glyph: GlyphName;
  /** The pages that belong to it. */
  readonly pages: readonly Page[];
}

const ENTRIES: readonly Entry[] = [
  { page: "library", label: "Library", glyph: "library", pages: ["library", "pack"] },
  { page: "inbox", label: "Inbox", glyph: "inbox", pages: ["inbox"] },
  { page: "licenses", label: "Licenses", glyph: "license", pages: ["licenses", "license"] },
  { page: "settings", label: "Settings", glyph: "settings", pages: ["settings", "icons"] },
];

/**
 * The logo, the pages and the search. In a small window the pages and the search are in a bar at the
 * bottom, and the search opens in place of the pages (spec §11.4, AC-U169).
 */
export function Header({ address }: { readonly address: Address }) {
  const [isSearching, setIsSearching] = useState(false);
  const isSmall = useSmallWindow();
  const tabs = useRef<HTMLElement>(null);
  /** The keyboard was in the search when it closed, and goes on in the bar once that is back. */
  const goesOn = useRef(false);
  const search = useSearch(address);
  useRoomForKeys();
  // With a text in it, it stays open, because that narrows what is shown.
  const isOpen = isSmall && (isSearching || search.text !== "");

  useEffect(() => {
    if (isOpen || !goesOn.current) return;
    goesOn.current = false;
    tabs.current?.querySelector<HTMLElement>("a[aria-current]")?.focus();
  }, [isOpen]);

  const close = ({ hasKeyboard }: { readonly hasKeyboard: boolean }): void => {
    goesOn.current = hasKeyboard;
    // With a finger, this puts the keyboard of the device away.
    if (!hasKeyboard && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    search.clear();
    setIsSearching(false);
  };
  const leave = ({ currentTarget, relatedTarget }: FocusEvent): void => {
    if (!currentTarget.contains(relatedTarget)) setIsSearching(false);
  };
  const press = (event: KeyboardEvent): void => {
    // A key that only ends the choice of a letter, in Japanese for example, is not for the search.
    if (!isOpen || event.nativeEvent.isComposing) return;
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      // The keyboard of a phone goes away with the focus, and what was found can be seen.
      document.querySelector("main")?.focus({ preventScroll: true });
    }
    if (event.key !== "Escape") return;
    event.preventDefault();
    close({ hasKeyboard: true });
  };
  return (
    <header className={isOpen ? "header searching" : "header"}>
      <Link to={{ page: "library", filter: {} }} className="brand">
        <Logo />
        Satchel
      </Link>
      <nav ref={tabs} className="tabs" aria-label="Main">
        {ENTRIES.map(({ page, label, glyph, pages }) => (
          <Link
            key={page}
            to={{ page, filter: {} }}
            aria-current={pages.includes(address.page) ? "page" : undefined}
          >
            <Glyph name={glyph} size={isSmall ? 24 : 12} />
            {label}
            {page === "inbox" && <InboxCount />}
          </Link>
        ))}
      </nav>
      <search
        className="search"
        onFocus={() => setIsSearching(true)}
        onBlur={leave}
        onKeyDown={press}
      >
        {isOpen && (
          <button
            type="button"
            className="round"
            aria-label="Close Search"
            title="Close Search"
            // The field would lose the focus first, and the bar come back below the finger.
            onMouseDown={(event) => event.preventDefault()}
            onClick={({ detail }) => close({ hasKeyboard: detail === 0 })}
          >
            <Glyph name="close" size={24} />
          </button>
        )}
        <label>
          <Glyph name="search" size={isSmall ? 24 : 12} />
          <input
            type="search"
            placeholder="Search"
            aria-label={address.page === "pack" ? "Search Pack" : "Search Library"}
            maxLength={MAX_SEARCH}
            value={search.text}
            onChange={({ target }) => search.type(target.value)}
          />
        </label>
      </search>
      <TopBarPlace />
    </header>
  );
}

/** How many notices there are. It comes with the activity, so it follows by itself (AC-U7). */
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

/** Searches the pack that is open, or the library from everywhere else. */
function useSearch(address: Address) {
  const page = nameOfPage(address);
  const query = address.filter.query ?? "";
  const [text, setText] = useState(query);
  const written = useRef({ page, query });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // Another page or search, for example after back, ends what was typed here. Its own one does not.
  useEffect(() => {
    if (page === written.current.page && query === written.current.query) return;
    clearTimeout(timer.current);
    written.current = { page, query };
    setText(query);
  }, [page, query]);

  const search = (value: string): void => {
    // A filter may have been chosen since the letter was typed (AC-U45).
    const current = readCurrentAddress();
    const { query: before, ...others } = current.filter;
    const filter = value === "" ? others : { ...others, query: value };
    const place: Address =
      current.page === "pack" ? { ...current, filter } : { page: "library", filter };
    written.current = { page: nameOfPage(place), query: value };
    // Back leads to what was there before the search, and not through each letter of it.
    go(place, { isReplacing: before !== undefined });
  };
  return {
    text,
    type: (value: string): void => {
      setText(value);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => search(value), SEARCH_DELAY_MS);
    },
    /** Takes the search away at once. Without one, the page stays as it is. */
    clear: (): void => {
      setText("");
      clearTimeout(timer.current);
      if (readCurrentAddress().filter.query !== undefined) search("");
    },
  };
}

/** The keyboard of a phone lies over the bottom of the page, so what is there moves up by as much. */
function useRoomForKeys(): void {
  useEffect(() => {
    const view = window.visualViewport;
    if (view === null) return;
    const { style } = document.documentElement;
    const make = (): void => {
      // A page that a person enlarged has a smaller view too, and no keyboard.
      const covered = view.scale > 1 ? 0 : innerHeight - view.height - view.offsetTop;
      style.setProperty("--keys", `${Math.max(0, Math.round(covered))}px`);
    };
    make();
    view.addEventListener("resize", make);
    view.addEventListener("scroll", make);
    return () => {
      view.removeEventListener("resize", make);
      view.removeEventListener("scroll", make);
      style.removeProperty("--keys");
    };
  }, []);
}
