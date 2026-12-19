import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  type SubmitEvent,
  useId,
  useRef,
} from "react";

import { Glyph } from "./glyph.tsx";
import type { GlyphName } from "./glyphs.ts";
import { keepEnterFromChoices } from "./keep-enter.ts";

// The rows of a view as fields (spec §11, "Editing on the pages"). They take the room of the rows that
// are only read (`.kv`), so nothing moves when a person presses "Edit". They know nothing about what
// is edited.

export interface EditFormProps {
  /** The name of the form for a screen reader. */
  readonly label: string;
  /** One row for each field. */
  readonly children: ReactNode;
  /** Why it could not be saved, when that is about no single field. */
  readonly problem: string | null;
  readonly isSaving: boolean;
  /** What the button says that saves it. */
  readonly saveLabel?: string;
  /** What is told beside the buttons all the time. */
  readonly status?: ReactNode;
  /** What holds the buttons, for a page in which they stay in view. */
  readonly bar?: RefObject<HTMLDivElement | null>;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}

export function EditForm(props: EditFormProps) {
  const { label, children, problem, isSaving, onSave, onCancel } = props;
  const { saveLabel = "Save", status, bar } = props;
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (!isSaving) onSave();
  };
  return (
    <form aria-label={label} onSubmit={submit} onKeyDown={keepEnterFromChoices}>
      {children}
      <div ref={bar} className="form-acts">
        {status}
        {/* Always there, so that a screen reader says what appears in it. */}
        <p className="no" role="alert">
          {problem}
        </p>
        {/* What was sent cannot be taken back, so both wait for the answer. */}
        <button
          type="button"
          className="plain"
          aria-disabled={isSaving}
          onClick={() => {
            if (!isSaving) onCancel();
          }}
        >
          Cancel
        </button>
        <button type="submit" className="act" aria-disabled={isSaving}>
          {saveLabel}
        </button>
      </div>
    </form>
  );
}

interface RowProps {
  readonly label: string;
  /** The same as in the row that is only read. */
  readonly glyph?: GlyphName;
  /** Why the server refused what is in this field. */
  readonly problem?: string | null | undefined;
  /** What something else saved here meanwhile. */
  readonly now?: string | null | undefined;
}

interface RowFrameProps extends RowProps {
  readonly id: string;
  /** False for a row of several controls, which has a name as a group. */
  readonly hasOneField?: boolean;
  readonly children: ReactNode;
}

const describedBy = (id: string): string => `${id}-notes`;

function RowFrame(props: RowFrameProps) {
  const { id, label, glyph, problem, now, hasOneField = true, children } = props;
  const name = (
    <>
      {glyph !== undefined && <Glyph name={glyph} />}
      {label}
    </>
  );
  return (
    <div className="kv">
      {hasOneField ? (
        <label htmlFor={id}>{name}</label>
      ) : (
        <span className="label" id={id}>
          {name}
        </span>
      )}
      <div className="field">
        {children}
        <div id={describedBy(id)} className="field-notes">
          {now !== null && now !== undefined && (
            <p>
              Now: <bdi>{now}</bdi>
            </p>
          )}
          <p className="no" role="alert">
            {problem}
          </p>
        </div>
      </div>
    </div>
  );
}

/** What the browser offers for a field while a person types. Any other text is taken too. */
function Offers({ id, offers }: { readonly id: string; readonly offers: readonly string[] }) {
  return (
    <datalist id={id}>
      {offers.map((offer) => (
        <option key={offer} value={offer} />
      ))}
    </datalist>
  );
}

export interface TextRowProps extends RowProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly type?: "text" | "url" | "date" | "number";
  readonly maxLength?: number;
  readonly isRequired?: boolean;
  /** For a text of more than one line. */
  readonly isLong?: boolean;
  /** Values that the library has already. */
  readonly offers?: readonly string[];
}

export function TextRow(props: TextRowProps) {
  const { value, onChange, type = "text", maxLength, isRequired = false, isLong = false } = props;
  const { offers, problem } = props;
  const id = useId();
  const field = {
    id,
    value,
    maxLength,
    required: isRequired,
    dir: "auto",
    "aria-describedby": describedBy(id),
    "aria-invalid": Boolean(problem),
  } as const;
  return (
    <RowFrame {...props} id={id}>
      {isLong ? (
        <textarea {...field} rows={3} onChange={({ target }) => onChange(target.value)} />
      ) : (
        <input
          {...field}
          type={type}
          list={offers && `${id}-offers`}
          onChange={({ target }) => onChange(target.value)}
        />
      )}
      {offers !== undefined && <Offers id={`${id}-offers`} offers={offers} />}
    </RowFrame>
  );
}

export interface ChoiceRowProps<T extends string> extends RowProps {
  readonly value: T;
  readonly choices: readonly { readonly value: T; readonly label: string }[];
  readonly onChange: (value: T) => void;
}

/** One of a few known values. */
export function ChoiceRow<T extends string>(props: ChoiceRowProps<T>) {
  const { value, choices, onChange, problem } = props;
  const id = useId();
  const choose = (chosen: string): void => {
    const choice = choices.find((one) => one.value === chosen);
    if (choice !== undefined) onChange(choice.value);
  };
  return (
    <RowFrame {...props} id={id}>
      <select
        id={id}
        value={value}
        aria-describedby={describedBy(id)}
        aria-invalid={Boolean(problem)}
        onChange={({ target }) => choose(target.value)}
      >
        {choices.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.label}
          </option>
        ))}
      </select>
    </RowFrame>
  );
}

export interface ChipsRowProps extends RowProps {
  readonly values: readonly string[];
  readonly onChange: (values: readonly string[]) => void;
  /** What the field for another one is called, such as "Add Tag". */
  readonly addLabel: string;
  readonly maxLength?: number;
  readonly offers?: readonly string[];
  /** What was typed and not added yet. Whoever keeps it adds it with "Save" (AC-U177). */
  readonly text: string;
  readonly onType: (text: string) => void;
}

/**
 * A list of names. A press takes one away, and Enter adds what was typed. Nothing is added when the
 * focus leaves, because "Save" would move away under the pointer that is about to press it.
 */
export function ChipsRow(props: ChipsRowProps) {
  const { values, onChange, addLabel, maxLength, offers, text, onType, problem } = props;
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const press = (event: KeyboardEvent): void => {
    const name = text.trim();
    if (event.key !== "Enter" || name === "") return;
    // It would save the form.
    event.preventDefault();
    onType("");
    if (!values.includes(name)) onChange([...values, name]);
  };
  return (
    <RowFrame {...props} id={id} hasOneField={false}>
      {/* biome-ignore lint/a11y/useSemanticElements: the name is in the first column of the row. */}
      <div className="chips" role="group" aria-labelledby={id}>
        {values.map((value) => (
          <button
            key={value}
            type="button"
            aria-label={`Remove ${value}`}
            onClick={() => {
              // The button goes away, so the keyboard goes on in the field.
              input.current?.focus();
              onChange(values.filter((one) => one !== value));
            }}
          >
            <bdi className="cut">{value}</bdi>
            <Glyph name="close" />
          </button>
        ))}
        <input
          ref={input}
          aria-label={addLabel}
          aria-describedby={describedBy(id)}
          aria-invalid={Boolean(problem)}
          placeholder={addLabel}
          maxLength={maxLength}
          list={offers && `${id}-offers`}
          value={text}
          onChange={({ target }) => onType(target.value)}
          onKeyDown={press}
        />
      </div>
      {offers !== undefined && <Offers id={`${id}-offers`} offers={offers} />}
    </RowFrame>
  );
}
