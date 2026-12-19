import type { ReactNode } from "react";

import { MAX_PROSE } from "../../../src/rules/value-fields.ts";
import { Glyph } from "../glyph.tsx";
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

export interface TermListProps {
  readonly terms: readonly Term[];
  readonly drafts: TermDrafts;
  /** What something else saved meanwhile for a term that the person changed too. */
  readonly news: ReadonlyMap<TermKey, string>;
  /** Why the server refused what was typed for a term. */
  readonly refusals: Readonly<Record<string, string>>;
  readonly isEditing: boolean;
  readonly onEdit: (key: TermKey, edit: TermDraft) => void;
}

/** All terms with their answers, as text or as fields, which only collect them (AC-L16, AC-U31). */
export function TermList({ terms, drafts, news, refusals, isEditing, onEdit }: TermListProps) {
  return (
    <section className="glass card" aria-labelledby="terms">
      <h2 id="terms">Terms</h2>
      <ul className="terms">
        {terms.map((term) =>
          isEditing ? (
            <TermFields
              key={term.key}
              term={term}
              draft={drafts[term.key]}
              now={drafts[term.key] && news.get(term.key)}
              problem={refusals[term.key]}
              onEdit={(edit) => onEdit(term.key, edit)}
            />
          ) : (
            <TermRow key={term.key} term={term} />
          ),
        )}
      </ul>
    </section>
  );
}

function TermRow({ term }: { readonly term: Term }) {
  const { key, value, note, sourceText } = term;
  return (
    <li>
      <TermName term={term} />
      <strong className={`state ${toneOf(key, value)}`}>
        <Glyph name={value} />
        {TERM_VALUE_LABELS[value]}
      </strong>
      <div className="reasons">
        {note !== null && (
          <p className="note" dir="auto">
            {markDirections(note)}
          </p>
        )}
        {sourceText !== null && <Quote text={sourceText} />}
      </div>
    </li>
  );
}

export interface TermNameProps {
  readonly term: Pick<Term, "key" | "label" | "question">;
}

/** The question is its tooltip, and a screen reader says it with the name (AC-U78). */
export function TermName({ term: { key, label, question } }: TermNameProps) {
  return (
    <div className="term-name" title={question}>
      <Glyph name={key} />
      <span id={`term-${key}`}>{label}</span>
      <span id={`question-${key}`} className="unseen">
        {question}
      </span>
    </div>
  );
}

function Quote({ text }: { readonly text: string }) {
  return (
    <blockquote className="note" dir="auto">
      {markDirections(text)}
    </blockquote>
  );
}

interface AnswersProps {
  readonly term: TermKey;
  readonly className: string;
  /** A radio button for each answer. */
  readonly children: ReactNode;
}

/** The answers to choose from for a term, whose name and question are in its `TermName`. */
export function Answers({ term, className, children }: AnswersProps) {
  return (
    <div
      className={className}
      role="radiogroup"
      aria-labelledby={`term-${term}`}
      aria-describedby={`question-${term}`}
    >
      {children}
    </div>
  );
}

interface TermFieldsProps {
  readonly term: Term;
  readonly draft: TermDraft | undefined;
  readonly now: string | undefined;
  readonly problem: string | undefined;
  readonly onEdit: (edit: TermDraft) => void;
}

function TermFields({ term, draft, now, problem, onEdit }: TermFieldsProps) {
  const { key, label, note, sourceText } = term;
  const shown = draft?.value ?? term.value;
  const saved = note ?? "";
  const typed = draft?.note;
  return (
    <li>
      <TermName term={term} />
      <Answers term={key} className="answers">
        {VALUES.map((value) => (
          <label
            key={value}
            className={value === shown ? `answer ${toneOf(key, value)}` : "answer"}
            title={TERM_VALUE_LABELS[value]}
          >
            <input
              type="radio"
              name={`term-${key}`}
              aria-label={TERM_VALUE_LABELS[value]}
              checked={value === shown}
              onChange={() => onEdit({ value })}
            />
            <Glyph name={value} />
          </label>
        ))}
      </Answers>
      <div className="reasons">
        <textarea
          aria-label={`Note on ${label}`}
          placeholder="Note"
          rows={1}
          maxLength={MAX_PROSE}
          aria-invalid={problem !== undefined}
          aria-describedby={problem === undefined ? undefined : `problem-${key}`}
          dir="auto"
          value={typed ?? saved}
          onChange={(event) => onEdit({ note: event.target.value })}
          onBlur={() => {
            // Only white space around it is different, which is never saved (AC-U73).
            if (typed !== undefined && cleanNote(typed) === saved) onEdit({ note: saved });
          }}
        />
        {problem !== undefined && (
          <p id={`problem-${key}`} role="alert" className="no">
            {problem}
          </p>
        )}
        {now !== undefined && <p>Now: {markDirections(now)}</p>}
        {sourceText !== null && <Quote text={sourceText} />}
        {sourceText !== null && hasNewValue(term, draft) && <p>This quote goes when you save.</p>}
      </div>
    </li>
  );
}
