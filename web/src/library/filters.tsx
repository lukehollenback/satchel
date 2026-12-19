import type { FacetsView } from "../../../src/api/contract.ts";
import { type LibraryFilter, MAX_TAGS } from "../address.ts";
import {
  formatCount,
  formatNumber,
  KIND_LABELS,
  LICENSE_STATE_LABELS,
  STATUS_LABELS,
} from "../words.ts";
import { TagField } from "./tag-field.tsx";

/** The button that opens the filters on a small screen names them by this. */
export const FILTERS_ID = "filters";

export interface FiltersProps {
  readonly filter: LibraryFilter;
  /** What the whole library or pack has, which decides what can be chosen. */
  readonly all: FacetsView;
  /** What is there under the filter, or null until that is known. */
  readonly found: FacetsView | null;
  readonly onChange: (filter: LibraryFilter) => void;
}

export function Filters({ filter, all, found, onChange }: FiltersProps) {
  const { kind = [], licenseState = [], collectionId, ...rest } = filter;
  const kinds = keysOf(KIND_LABELS).filter(
    (value) => kind.includes(value) || all.kinds.some((facet) => facet.value === value),
  );
  return (
    <aside className="filters" id={FILTERS_ID} popover="auto" aria-label="Filters">
      <Choices
        title="Kind"
        choices={kinds.map((value) => ({ value, label: KIND_LABELS[value] }))}
        chosen={kind}
        counts={found?.kinds ?? null}
        onToggle={(value) => onChange({ ...filter, kind: toggle(kind, value) })}
      />
      <Choices
        title="License"
        choices={keysOf(LICENSE_STATE_LABELS).map((value) => ({
          value,
          label: LICENSE_STATE_LABELS[value],
        }))}
        chosen={licenseState}
        counts={found?.licenseStates ?? null}
        onToggle={(value) => onChange({ ...filter, licenseState: toggle(licenseState, value) })}
      />
      {all.collections.length > 0 && (
        <Choices
          title="Collection"
          choices={all.collections
            .map(({ value, name }) => ({ value, label: name }))
            .sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true }))}
          chosen={collectionId === undefined ? [] : [collectionId]}
          counts={found?.collections ?? null}
          onToggle={(value) => {
            const others = { ...rest, kind, licenseState };
            onChange(value === collectionId ? others : { ...others, collectionId: value });
          }}
        />
      )}
      <Statuses filter={filter} onChange={onChange} />
      <Tags filter={filter} onChange={onChange} />
      <button type="button" className="act done" popoverTarget={FILTERS_ID}>
        {found === null ? "Show Assets" : `Show ${formatCount(found.total, "Asset")}`}
      </button>
    </aside>
  );
}

function keysOf<T extends string>(labels: Readonly<Record<T, string>>): readonly T[] {
  return Object.keys(labels) as T[];
}

function toggle<T>(chosen: readonly T[], value: T): readonly T[] {
  return chosen.includes(value) ? chosen.filter((each) => each !== value) : [...chosen, value];
}

interface ChoicesProps<T extends string> {
  readonly title: string;
  readonly choices: readonly { readonly value: T; readonly label: string }[];
  readonly chosen: readonly T[];
  /** Null while they are not known. */
  readonly counts: readonly { readonly value: T; readonly count: number }[] | null;
  readonly onToggle: (value: T) => void;
}

function Choices<T extends string>(props: ChoicesProps<T>) {
  const { title, choices, chosen, counts, onToggle } = props;
  return (
    <fieldset>
      <legend>{title}</legend>
      {choices.map(({ value, label }) => {
        const isChosen = chosen.includes(value);
        const count = counts?.find((facet) => facet.value === value)?.count ?? 0;
        return (
          <button
            key={value}
            type="button"
            className="choice"
            aria-pressed={isChosen}
            // It stays where it is, but leads nowhere (AC-U27). What is chosen can be given up.
            disabled={counts !== null && count === 0 && !isChosen}
            onClick={() => onToggle(value)}
          >
            <span dir="auto">{label}</span>{" "}
            <span className="number">{counts !== null && formatNumber(count)}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

/** What was chosen elsewhere or typed. It has no list of choices, so a click takes it away. */
function Given({
  names,
  onRemove,
}: {
  readonly names: readonly { readonly value: string; readonly label: string }[];
  readonly onRemove: (value: string) => void;
}) {
  return names.map(({ value, label }) => (
    <button
      key={value}
      type="button"
      className="choice given"
      aria-pressed="true"
      onClick={({ currentTarget }) => {
        findNear(currentTarget)?.focus();
        onRemove(value);
      }}
    >
      <span dir="auto">{label}</span> <span className="number">Remove</span>
    </button>
  ));
}

/** What gets the focus of a button that goes away: the next of its kind, or the field for a tag. */
function findNear(button: HTMLElement): HTMLElement | null | undefined {
  const given = [...(button.closest("fieldset")?.querySelectorAll<HTMLElement>(".given") ?? [])];
  const at = given.indexOf(button);
  const field = button.closest(".filters")?.querySelector<HTMLElement>("[name=tag]");
  return given[at + 1] ?? given[at - 1] ?? field;
}

/** Only there when a link chose it, as that of the Inbox does (AC-U107). */
function Statuses({ filter, onChange }: Pick<FiltersProps, "filter" | "onChange">) {
  const { status = [] } = filter;
  if (status.length === 0) return null;
  return (
    <fieldset>
      <legend>Status</legend>
      <Given
        names={status.map((value) => ({ value, label: STATUS_LABELS[value] }))}
        onRemove={(name) => onChange({ ...filter, status: status.filter((one) => one !== name) })}
      />
    </fieldset>
  );
}

function Tags({ filter, onChange }: Pick<FiltersProps, "filter" | "onChange">) {
  const { tag = [], tagMode, ...others } = filter;
  const add = (name: string): void => {
    if (!tag.includes(name)) onChange({ ...filter, tag: [...tag, name] });
  };
  const remove = (name: string): void => {
    const left = tag.filter((each) => each !== name);
    // With one tag, all and any are the same.
    const mode = tagMode !== undefined && left.length > 1 ? { tagMode } : {};
    onChange({ ...others, ...mode, tag: left });
  };
  return (
    // It gets the focus when the field for a tag goes away, because there are enough.
    <fieldset tabIndex={-1}>
      <legend>Tags</legend>
      <Given names={tag.map((name) => ({ value: name, label: name }))} onRemove={remove} />
      {tag.length > 1 && (
        <label className="any">
          <input
            type="checkbox"
            checked={tagMode === "any"}
            onChange={({ target }) =>
              onChange({ ...others, tag, ...(target.checked ? { tagMode: "any" } : {}) })
            }
          />
          Any of them is enough
        </label>
      )}
      {tag.length < MAX_TAGS && <TagField given={tag} onAdd={add} />}
    </fieldset>
  );
}
