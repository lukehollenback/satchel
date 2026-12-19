import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";

import type { TagsView } from "../../../src/api/contract.ts";
import { foldName } from "../../../src/rules/words.ts";
import { MAX_TAG } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { useRead } from "../queries.ts";
import { formatCount, formatNumber } from "../words.ts";

/** As long as the search waits, so that a word is asked for and not each of its letters. */
const DELAY_MS = 120;

export interface TagFieldProps {
  /** The tags that are chosen already. */
  readonly given: readonly string[];
  readonly onAdd: (name: string) => void;
}

/** A field for a tag. It offers those that begin with the typed text, and takes any other (AC-U109). */
export function TagField({ given, onAdd }: TagFieldProps) {
  const listId = useId();
  const form = useRef<HTMLFormElement>(null);
  useFocusHandedOn(form);
  const [text, setText] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  /** The name that the arrow keys are at. */
  const [marked, setMarked] = useState<string | null>(null);
  const typed = useSettled(text.trim());
  const found = useRead<TagsView>("/tags", new URLSearchParams({ query: typed }), {
    keepsLast: true,
    isNeeded: typed !== "",
  });
  // The answer can be to fewer letters than there are by now.
  const start = foldName(text);
  const offered = (found.data?.items ?? []).filter(
    ({ name }) => start !== "" && foldName(name).startsWith(start) && !given.includes(name),
  );
  const isShown = isOpen && offered.length > 0;
  const at = isShown ? offered.findIndex(({ name }) => name === marked) : -1;

  const write = (value: string): void => {
    setText(value);
    setMarked(null);
    setIsOpen(value !== "");
  };
  const add = (name: string): void => {
    if (name === "") return;
    write("");
    onAdd(name);
  };
  const press = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && isShown) setIsOpen(false);
    else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && offered.length > 0) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      // Before the first and after the last one is the field itself.
      const next = at === -1 && step === -1 ? offered.length - 1 : at + step;
      setMarked(offered[next]?.name ?? null);
      setIsOpen(true);
    } else return;
    event.preventDefault();
  };
  return (
    <form
      ref={form}
      onSubmit={(event) => {
        event.preventDefault();
        // The button goes away with the text.
        form.current?.querySelector("input")?.focus();
        add(offered[at]?.name ?? text.trim());
      }}
    >
      <div className="add-tag">
        <Glyph name="tag" />
        <input
          role="combobox"
          aria-label="Tag"
          aria-autocomplete="list"
          aria-expanded={isShown}
          aria-controls={listId}
          aria-activedescendant={at === -1 ? undefined : `${listId}-${at}`}
          placeholder="Add Tag"
          autoComplete="off"
          maxLength={MAX_TAG}
          value={text}
          onChange={({ target }) => write(target.value)}
          onKeyDown={press}
          onBlur={() => setIsOpen(false)}
        />
        {text.trim() !== "" && (
          <button type="submit" className="plain" aria-label="Add Tag">
            Add
          </button>
        )}
      </div>
      <div id={listId} role="listbox" aria-label="Tags" className="offered" hidden={!isShown}>
        {offered.map(({ name, count }, index) => (
          // The keys stay in the field, which names the one that they are at.
          // biome-ignore lint/a11y/useKeyWithClickEvents: As above.
          <div
            key={name}
            id={`${listId}-${index}`}
            role="option"
            tabIndex={-1}
            aria-selected={index === at}
            aria-label={`${name}, ${formatCount(count, "Asset")}`}
            className="choice"
            ref={(option) => {
              if (index === at) option?.scrollIntoView({ block: "nearest" });
            }}
            // A press would take the focus from the field, which closes the list before the click.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => add(name)}
          >
            <span dir="auto">{name}</span> <span className="number">{formatNumber(count)}</span>
          </div>
        ))}
      </div>
    </form>
  );
}

/** The text once nobody has typed for a moment. */
function useSettled(text: string): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(text), DELAY_MS);
    return () => clearTimeout(timer);
  }, [text]);
  return settled;
}
