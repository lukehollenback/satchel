import { useEffect, useRef, useState } from "react";

import { toneOf } from "../term-tone.ts";
import { TERM_VALUE_LABELS } from "../words.ts";
import { markDirections } from "./direction-marks.ts";
import {
  cleanNote,
  hasNewValue,
  type Term,
  type TermDraft,
  type TermDrafts,
  type TermKey,
} from "./term-drafts.ts";

const VALUES = ["yes", "no", "unknown"] as const;
const MAX_NOTE = 10_000;

export interface TermListProps {
  readonly terms: readonly Term[];
  readonly drafts: TermDrafts;
  readonly onEdit: (key: TermKey, edit: TermDraft) => void;
}

/** All terms with their answers, which are only collected here (AC-L16, AC-U31). */
export function TermList({ terms, drafts, onEdit }: TermListProps) {
  return (
    <section aria-labelledby="what-it-allows">
      <h2 id="what-it-allows">What It Allows</h2>
      <ul className="terms">
        {terms.map((term) => (
          <TermRow
            key={term.key}
            term={term}
            draft={drafts[term.key]}
            onEdit={(edit) => onEdit(term.key, edit)}
          />
        ))}
      </ul>
      <p className="quiet">These answers are a convenience and not legal advice.</p>
    </section>
  );
}

interface TermRowProps {
  readonly term: Term;
  readonly draft: TermDraft | undefined;
  readonly onEdit: (edit: TermDraft) => void;
}

function TermRow({ term, draft, onEdit }: TermRowProps) {
  const { key, label, question, sourceText } = term;
  const shown = draft?.value ?? term.value;
  const isNew = hasNewValue(term, draft);
  return (
    <li>
      <span id={`term-${key}`} className="term">
        {label}
      </span>
      <div
        className="answers"
        role="radiogroup"
        aria-labelledby={`term-${key}`}
        aria-describedby={`question-${key}`}
      >
        {VALUES.map((value) => (
          <label
            key={value}
            className={value === shown ? `answer ${toneOf(key, value)}` : "answer"}
          >
            <input
              type="radio"
              name={`term-${key}`}
              checked={value === shown}
              onChange={() => onEdit({ value })}
            />
            {TERM_VALUE_LABELS[value]}
          </label>
        ))}
      </div>
      <div className="reasons">
        <p id={`question-${key}`}>{question}</p>
        <TermNote
          label={label}
          saved={term.note ?? ""}
          typed={draft?.note}
          onType={(note) => onEdit({ note })}
        />
        {sourceText !== null && (
          <blockquote>
            <p dir="auto">{markDirections(sourceText)}</p>
            {isNew && (
              <p>
                This source was quoted for the answer {TERM_VALUE_LABELS[term.value]}, so it goes
                when you save.
              </p>
            )}
          </blockquote>
        )}
      </div>
    </li>
  );
}

interface TermNoteProps {
  readonly label: string;
  readonly saved: string;
  readonly typed: string | undefined;
  readonly onType: (note: string) => void;
}

/** The note as text, until a person wants to write in it. */
function TermNote({ label, saved, typed, onType }: TermNoteProps) {
  const [isOpen, setIsOpen] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (isOpen) field.current?.focus();
  }, [isOpen]);
  const isEditing = isOpen || (typed !== undefined && typed !== saved);
  if (isEditing) {
    return (
      <textarea
        ref={field}
        aria-label={`Note on ${label}`}
        rows={2}
        maxLength={MAX_NOTE}
        value={typed ?? saved}
        onChange={(event) => onType(event.target.value)}
        onFocus={() => setIsOpen(true)}
        onBlur={() => {
          setIsOpen(false);
          // Only white space around it is different, which is never saved (AC-U73).
          if (typed !== undefined && cleanNote(typed) === saved) onType(saved);
        }}
      />
    );
  }
  return (
    <>
      {saved !== "" && (
        <p className="note" dir="auto">
          {markDirections(saved)}
        </p>
      )}
      <button
        type="button"
        className="plain"
        aria-label={`${saved === "" ? "Add Note to" : "Edit Note on"} ${label}`}
        onClick={() => setIsOpen(true)}
      >
        {saved === "" ? "Add Note" : "Edit Note"}
      </button>
    </>
  );
}
