import { type KeyboardEvent, useId, useRef, useState } from "react";

import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { formatCount, formatNumber } from "../words.ts";
import { ChoiceName } from "./choice-name.tsx";

/** One that can be added, under its name. */
export interface Offer {
  readonly value: string;
  readonly name: string;
  readonly count: number;
}

export interface AddFieldProps {
  /** What it adds, such as a tag. */
  readonly glyph: "tag" | "collection" | "vendor" | "license" | "pack";
  /** The word for one of them. */
  readonly label: string;
  /** For the list that it offers. */
  readonly listLabel: string;
  readonly text: string;
  readonly onType: (text: string) => void;
  /** What fits the text that is typed now. */
  readonly offered: readonly Offer[];
  readonly onAdd: (value: string) => void;
  /** Whether any other text can be added too, as it is typed. */
  readonly takesAny?: boolean;
  readonly maxLength: number;
}

/**
 * A field that adds something to the filter. It offers what fits the typed text, and the keyboard
 * alone is enough for it (AC-U109, AC-U217).
 */
export function AddField(props: AddFieldProps) {
  const { glyph, label, listLabel, text, onType, offered, onAdd, takesAny = false } = props;
  const listId = useId();
  const form = useRef<HTMLFormElement>(null);
  useFocusHandedOn(form);
  const [isOpen, setIsOpen] = useState(false);
  /** The one that the arrow keys are at. */
  const [marked, setMarked] = useState<string | null>(null);
  const isShown = isOpen && offered.length > 0;
  const at = isShown ? offered.findIndex(({ value }) => value === marked) : -1;

  // Without the keys, the first one is meant, unless the text itself can be added.
  const chosen = offered[at]?.value ?? (takesAny ? text.trim() : offered[0]?.value) ?? "";

  const write = (value: string): void => {
    onType(value);
    setMarked(null);
    setIsOpen(value !== "");
  };
  const add = (value: string): void => {
    if (value === "") return;
    write("");
    onAdd(value);
  };
  const press = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && isShown) setIsOpen(false);
    else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && offered.length > 0) {
      const step = event.key === "ArrowDown" ? 1 : -1;
      // Before the first and after the last one is the field itself.
      const next = at === -1 && step === -1 ? offered.length - 1 : at + step;
      setMarked(offered[next]?.value ?? null);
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
        add(chosen);
      }}
    >
      <div className="add-field">
        <Glyph name={glyph} />
        <input
          role="combobox"
          aria-label={label}
          aria-autocomplete="list"
          aria-expanded={isShown}
          aria-controls={listId}
          aria-activedescendant={at === -1 ? undefined : `${listId}-${at}`}
          placeholder={`Add ${label}`}
          autoComplete="off"
          maxLength={props.maxLength}
          value={text}
          onChange={({ target }) => write(target.value)}
          onKeyDown={press}
          onBlur={() => setIsOpen(false)}
        />
        {text.trim() !== "" && chosen !== "" && (
          <button type="submit" className="plain" aria-label={`Add ${label}`}>
            Add
          </button>
        )}
      </div>
      <div id={listId} role="listbox" aria-label={listLabel} className="offered" hidden={!isShown}>
        {offered.map(({ value, name, count }, index) => (
          // The keys stay in the field, which names the one that they are at.
          // biome-ignore lint/a11y/useKeyWithClickEvents: As above.
          <div
            key={value}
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
            onClick={() => add(value)}
          >
            <ChoiceName>{name}</ChoiceName> <span className="number">{formatNumber(count)}</span>
          </div>
        ))}
      </div>
    </form>
  );
}
