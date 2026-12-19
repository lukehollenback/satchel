import { useState } from "react";

import type { FacetsView, NamedSuggestions, TagsView } from "../../../src/api/contract.ts";
import { beginsAtWord } from "../../../src/rules/search-words.ts";
import { foldName } from "../../../src/rules/words.ts";
import { MAX_TAG } from "../address.ts";
import { useRead } from "../queries.ts";
import { useSettled } from "../use-settled.ts";
import { AddField, type Offer } from "./add-field.tsx";

/** As long as the search waits, so that a word is asked for and not each of its letters. */
const DELAY_MS = 120;
/** As many as the server offers. */
const MAX_OFFERS = 20;
const MAX_NAME = 300;

interface FieldProps {
  /** What is chosen already. */
  readonly given: readonly string[];
  readonly onAdd: (value: string) => void;
}

/** A field for a tag. It offers those that begin with the typed text, and takes any other (AC-U109). */
export function TagField({ given, onAdd }: FieldProps) {
  const [text, setText] = useState("");
  const typed = useSettled(text.trim(), DELAY_MS);
  const found = useRead<TagsView>("/tags", new URLSearchParams({ query: typed }), {
    keepsLast: true,
    isNeeded: typed !== "",
  });
  // The answer can be to fewer letters than there are by now.
  const start = foldName(text);
  const offered = (found.data?.items ?? [])
    .filter(({ name }) => start !== "" && foldName(name).startsWith(start) && !given.includes(name))
    .map(({ name, count }) => ({ value: name, name, count }));
  return (
    <AddField
      glyph="tag"
      label="Tag"
      listLabel="Tags"
      text={text}
      onType={setText}
      offered={offered}
      onAdd={onAdd}
      takesAny
      maxLength={MAX_TAG}
    />
  );
}

/** A field for a pack. There are too many for a list, so the server finds them (AC-U217). */
export function PackField({ given, onAdd }: FieldProps) {
  const [text, setText] = useState("");
  const typed = useSettled(text.trim(), DELAY_MS);
  const found = useRead<NamedSuggestions>(
    "/suggestions",
    new URLSearchParams({ field: "pack", query: typed }),
    { keepsLast: true, isNeeded: typed !== "" },
  );
  const items = (found.data?.items ?? []).map(({ id, name, count }) => ({
    value: id,
    name,
    count,
  }));
  return (
    <AddField
      glyph="pack"
      label="Pack"
      listLabel="Packs"
      text={text}
      onType={setText}
      offered={fitting(items, text, given)}
      onAdd={onAdd}
      maxLength={MAX_NAME}
    />
  );
}

export interface NamedFieldProps extends FieldProps {
  readonly glyph: "collection" | "vendor" | "license";
  readonly label: string;
  /** All that the library has. */
  readonly all: FacetsView["collections"];
}

/** A field for something of which the page knows all that there are (AC-U217). */
export function NamedField({ glyph, label, all, given, onAdd }: NamedFieldProps) {
  const [text, setText] = useState("");
  return (
    <AddField
      glyph={glyph}
      label={label}
      listLabel={`${label}s`}
      text={text}
      onType={setText}
      offered={fitting(all, text, given)}
      onAdd={onAdd}
      maxLength={MAX_NAME}
    />
  );
}

/** Those with a word that begins with the text, the ones with the most assets first. */
function fitting(all: readonly Offer[], text: string, given: readonly string[]): readonly Offer[] {
  if (text.trim() === "") return [];
  return all
    .filter(({ value, name }) => !given.includes(value) && beginsAtWord(name, text))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_OFFERS);
}
