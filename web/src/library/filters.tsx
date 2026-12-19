import { type ReactNode, type RefObject, useId, useLayoutEffect, useRef, useState } from "react";

import type { FacetsView } from "../../../src/api/contract.ts";
import {
  clearFilter,
  isNarrowed,
  type LibraryFilter,
  MAX_IDS,
  MAX_TAGS,
  toggle,
  withPolicy,
  withTags,
} from "../address.ts";
import { Glyph } from "../glyph.tsx";
import type { GlyphName } from "../glyphs.ts";
import { LeavingButton } from "../leaving-button.tsx";
import { GLYPHS_OF_STATES } from "../license-state.tsx";
import { Failed } from "../page.tsx";
import { usePolicies } from "../policies/use-policies.ts";
import { Sheet } from "../sheet.tsx";
import { useSmallWindow } from "../small-window.ts";
import { InTopBar } from "../top-bar.tsx";
import {
  formatCount,
  formatNumber,
  KIND_LABELS,
  LICENSE_STATE_LABELS,
  POLICY_RESULT_LABELS,
  STATUS_LABELS,
} from "../words.ts";
import { ChoiceName } from "./choice-name.tsx";
import { NamedField, PackField, TagField } from "./filter-fields.tsx";
import type { NameOf } from "./use-names.ts";

export interface FiltersProps {
  readonly filter: LibraryFilter;
  /** What the whole library has, which decides what can be chosen. */
  readonly all: FacetsView;
  /** What is there under the filter, or null until that is known. */
  readonly found: FacetsView | null;
  readonly nameOf: NameOf;
  readonly onChange: (filter: LibraryFilter) => void;
}

/** Beside the list, or on a small window in a sheet that a button in the bar at the top opens. */
export function Filters(props: FiltersProps) {
  const { filter, found, onChange } = props;
  const isSmall = useSmallWindow();
  const [isOpen, setIsOpen] = useState(false);
  // Or it would open by itself when the window gets small again.
  if (!isSmall && isOpen) setIsOpen(false);
  const close = (): void => setIsOpen(false);
  const set = countSet(filter);
  const { query, ...choices } = filter;
  const button = useRef<HTMLButtonElement>(null);
  const hadFocus = useRef(false);
  useLayoutEffect(() => {
    if (isSmall && hadFocus.current) button.current?.focus();
    hadFocus.current = false;
  }, [isSmall]);
  return (
    <>
      <InTopBar>
        <button
          ref={button}
          type="button"
          className="round filter-button"
          aria-label={set === 0 ? "Filters" : `Filters, ${set} Set`}
          aria-haspopup="dialog"
          onClick={() => setIsOpen(true)}
        >
          <Glyph name="filter" size={24} />
          {set > 0 && <span className="count">{set}</span>}
        </button>
      </InTopBar>
      {(!isSmall || isOpen) && (
        <Sheet label="Filters" className="filters" onClose={close}>
          {isSmall && (
            <div className="filters-head">
              <h2>Filters</h2>
              {isNarrowed(choices) && (
                <LeavingButton
                  onClick={() =>
                    onChange({ ...clearFilter(filter), ...(query === undefined ? {} : { query }) })
                  }
                >
                  Clear
                </LeavingButton>
              )}
              <button type="button" className="round" aria-label="Close" onClick={close}>
                <Glyph name="close" />
              </button>
            </div>
          )}
          <Facets {...props} />
          {!isSmall && <NotedFocus hadFocus={hadFocus} />}
          {isSmall && (
            <div className="done">
              <button type="button" className="act" onClick={close}>
                {found === null ? "Show Assets" : `Show ${formatCount(found.total, "Asset")}`}
              </button>
            </div>
          )}
        </Sheet>
      )}
    </>
  );
}

/**
 * Notes whether the panel goes away with the focus in it, because the window got small. Then the
 * button that opens it has the focus, which is in the page only after that (AC-U194).
 */
function NotedFocus({ hadFocus }: { readonly hadFocus: RefObject<boolean> }) {
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const panel = mark.current?.parentElement;
    return () => {
      hadFocus.current = panel?.contains(document.activeElement) ?? false;
    };
  }, [hadFocus]);
  return <span ref={mark} hidden />;
}

/** How many choices are set, without the search. */
function countSet({ query: _, tagMode: __, ...choices }: LibraryFilter): number {
  return Object.values(choices).flat().length;
}

/** Always the same groups and choices, so that only the numbers change (AC-U217). */
function Facets({ filter, all, found, nameOf, onChange }: FiltersProps) {
  const { kind = [], licenseState = [] } = filter;
  const kinds = keysOf(KIND_LABELS).filter(
    (value) => kind.includes(value) || all.kinds.some((facet) => facet.value === value),
  );
  const named = { filter, nameOf, onChange };
  return (
    <>
      <Switcher filter={filter} onChange={onChange} />
      {filter.policy !== undefined && (
        <PolicyResults filter={filter} counts={found?.policy ?? null} onChange={onChange} />
      )}
      <Choices
        title="Kind"
        choices={kinds.map((value) => ({ value, label: KIND_LABELS[value], glyph: value }))}
        chosen={kind}
        counts={found?.kinds ?? null}
        onToggle={(value) => onChange(toggle(filter, "kind", value))}
      />
      <Choices
        title="License State"
        choices={keysOf(LICENSE_STATE_LABELS).map((value) => ({
          value,
          label: LICENSE_STATE_LABELS[value],
          glyph: GLYPHS_OF_STATES[value],
        }))}
        chosen={licenseState}
        counts={found?.licenseStates ?? null}
        onToggle={(value) => onChange(toggle(filter, "licenseState", value))}
      />
      <Named
        {...named}
        kind="collection"
        title="Collection"
        all={all.collections}
        counts={found?.collections ?? null}
      />
      <Named
        {...named}
        kind="vendor"
        title="Vendor"
        all={all.vendors}
        counts={found?.vendors ?? null}
      />
      <Named
        {...named}
        kind="license"
        title="License"
        all={all.licenses}
        counts={found?.licenses ?? null}
      />
      <Packs {...named} />
      <Statuses filter={filter} onChange={onChange} />
      <Tags filter={filter} onChange={onChange} />
    </>
  );
}

/** As many as a person looks through at a glance. A field finds the others. */
const MAX_LISTED = 8;

const listed = new WeakMap<FacetsView["collections"], FacetsView["collections"]>();

/** Those with the most assets, by name. The same for the same library, whatever is chosen. */
function listOf(all: FacetsView["collections"]): FacetsView["collections"] {
  const known = listed.get(all);
  if (known !== undefined) return known;
  const list = [...all]
    .sort((a, b) => b.count - a.count || compareNames(a, b))
    .slice(0, MAX_LISTED)
    .sort(compareNames);
  listed.set(all, list);
  return list;
}

type Name = { readonly name: string };
const compareNames = (a: Name, b: Name): number =>
  a.name.localeCompare(b.name, "en", { numeric: true });

interface NamedProps extends Pick<FiltersProps, "filter" | "nameOf" | "onChange"> {
  readonly kind: "collection" | "vendor" | "license";
  readonly title: string;
  /** What the whole library has. */
  readonly all: FacetsView["collections"];
  readonly counts: FacetsView["collections"] | null;
}

/** A group with the choices that have the most assets, and a field for the others. */
function Named({ filter, nameOf, onChange, kind, title, all, counts }: NamedProps) {
  const field = `${kind}Id` as const;
  const chosen = filter[field] ?? [];
  const list = listOf(all);
  const others = chosen.filter((id) => !list.some(({ value }) => value === id));
  if (list.length === 0 && others.length === 0) return null;
  const change = (value: string): void => onChange(toggle(filter, field, value));
  return (
    <Choices
      title={title}
      choices={list.map(({ value, name }) => ({ value, label: name, glyph: kind }))}
      chosen={chosen}
      counts={counts}
      isFull={chosen.length >= MAX_IDS}
      onToggle={change}
    >
      <Given
        glyph={kind}
        names={others.map((value) => ({ value, label: nameOf({ kind, value }) }))}
        onRemove={change}
      />
      {all.length > MAX_LISTED && chosen.length < MAX_IDS && (
        <NamedField glyph={kind} label={title} all={all} given={chosen} onAdd={change} />
      )}
    </Choices>
  );
}

/** A library has hundreds, so there is only a field for them. */
function Packs({ filter, nameOf, onChange }: Pick<FiltersProps, "filter" | "nameOf" | "onChange">) {
  const { packId = [] } = filter;
  const change = (value: string): void => onChange(toggle(filter, "packId", value));
  return (
    <fieldset tabIndex={-1}>
      <legend>Pack</legend>
      <Given
        glyph="pack"
        names={packId.map((value) => ({ value, label: nameOf({ kind: "pack", value }) }))}
        onRemove={change}
      />
      {packId.length < MAX_IDS && <PackField given={packId} onAdd={change} />}
    </fieldset>
  );
}

/** The policy that the assets are judged by, which changes none of them (AC-U4). */
function Switcher({ filter, onChange }: Pick<FiltersProps, "filter" | "onChange">) {
  const id = useId();
  const policies = usePolicies();
  const items = policies.data?.items ?? [];
  const name = items.find((policy) => policy.id === filter.policy)?.name;
  return (
    <fieldset>
      <legend id={id}>Policy</legend>
      <div className="switcher">
        <Glyph name="policy" />
        <select
          aria-labelledby={id}
          title={name}
          value={filter.policy ?? ""}
          onChange={({ target }) => onChange(withPolicy(filter, target.value || undefined))}
        >
          <option value="">No Policy</option>
          {/* Until it is known what it is called, or that it was deleted. */}
          {filter.policy !== undefined && name === undefined && (
            <option value={filter.policy}>…</option>
          )}
          {items.map((policy) => (
            <option key={policy.id} value={policy.id}>
              {policy.name}
            </option>
          ))}
        </select>
      </div>
      <Failed query={policies} />
    </fieldset>
  );
}

interface PolicyResultsProps extends Pick<FiltersProps, "filter" | "onChange"> {
  readonly counts: FacetsView["policy"];
}

/** What the policy allows and what it blocks. The numbers are those without this choice. */
function PolicyResults({ filter, counts, onChange }: PolicyResultsProps) {
  const { policyResult, ...others } = filter;
  const values = keysOf(POLICY_RESULT_LABELS);
  return (
    <Choices
      title="Result"
      choices={values.map((value) => ({
        value,
        label: POLICY_RESULT_LABELS[value],
        glyph: value,
      }))}
      chosen={policyResult === undefined ? [] : [policyResult]}
      counts={counts && values.map((value) => ({ value, count: counts[value] }))}
      onToggle={(value) =>
        onChange(value === policyResult ? others : { ...others, policyResult: value })
      }
    />
  );
}

function keysOf<T extends string>(labels: Readonly<Record<T, string>>): readonly T[] {
  return Object.keys(labels) as T[];
}

interface ChoicesProps<T extends string> {
  readonly title: string;
  readonly choices: readonly {
    readonly value: T;
    readonly label: string;
    readonly glyph: GlyphName;
  }[];
  readonly chosen: readonly T[];
  /** Null while they are not known. */
  readonly counts: readonly { readonly value: T; readonly count: number }[] | null;
  /** Whether no more can be chosen. */
  readonly isFull?: boolean;
  readonly onToggle: (value: T) => void;
  /** What stands below the choices. */
  readonly children?: ReactNode;
}

function Choices<T extends string>(props: ChoicesProps<T>) {
  const { title, choices, chosen, counts, isFull = false, onToggle, children } = props;
  return (
    <fieldset tabIndex={-1}>
      <legend>{title}</legend>
      {choices.map(({ value, label, glyph }) => {
        const isChosen = chosen.includes(value);
        const count = counts?.find((facet) => facet.value === value)?.count ?? 0;
        // It stays where it is, but leads nowhere (AC-U27). What is chosen can be given up.
        const isIdle = !isChosen && (isFull || (counts !== null && count === 0));
        return (
          <button
            key={value}
            type="button"
            className="choice"
            aria-pressed={isChosen}
            // Not `disabled`, or giving it up would take the focus from it (AC-U130).
            aria-disabled={isIdle}
            onClick={() => {
              if (!isIdle) onToggle(value);
            }}
          >
            <Glyph name={glyph} />
            <ChoiceName>{label}</ChoiceName>{" "}
            <span className="number">{counts !== null && formatNumber(count)}</span>
          </button>
        );
      })}
      {children}
    </fieldset>
  );
}

/** What was chosen elsewhere or typed. It has no list of choices, so a click takes it away. */
function Given<T extends string>({
  glyph,
  names,
  onRemove,
}: {
  readonly glyph: GlyphName;
  readonly names: readonly { readonly value: T; readonly label: string }[];
  readonly onRemove: (value: T) => void;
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
      <Glyph name={glyph} />
      <ChoiceName>{label}</ChoiceName> <Glyph name="close" label="Remove" />
    </button>
  ));
}

/**
 * What gets the focus of a button that goes away: the next of its kind, or the field of its group. One
 * that is alone in its group goes with it, and then it is the field of the group after it.
 */
function findNear(button: HTMLElement): HTMLElement | null | undefined {
  const group = button.closest("fieldset");
  const given = [...(group?.querySelectorAll<HTMLElement>(".given") ?? [])];
  const at = given.indexOf(button);
  const isLater = (field: Element): boolean =>
    (button.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const fields = button.closest(".filters")?.querySelectorAll<HTMLElement>(".add-field input");
  return given[at + 1] ?? given[at - 1] ?? [...(fields ?? [])].find(isLater) ?? group;
}

/** Only there when a link chose it, as that of the Inbox does (AC-U107). */
function Statuses({ filter, onChange }: Pick<FiltersProps, "filter" | "onChange">) {
  const { status = [] } = filter;
  if (status.length === 0) return null;
  return (
    <fieldset>
      <legend>Status</legend>
      <Given
        glyph="status"
        names={status.map((value) => ({ value, label: STATUS_LABELS[value] }))}
        onRemove={(value) => onChange(toggle(filter, "status", value))}
      />
    </fieldset>
  );
}

function Tags({ filter, onChange }: Pick<FiltersProps, "filter" | "onChange">) {
  const { tag = [], tagMode, ...others } = filter;
  const add = (name: string): void => {
    if (!tag.includes(name)) onChange({ ...filter, tag: [...tag, name] });
  };
  const remove = (name: string): void =>
    onChange(
      withTags(
        filter,
        tag.filter((each) => each !== name),
      ),
    );
  return (
    // It gets the focus when the field for a tag goes away, because there are enough.
    <fieldset tabIndex={-1}>
      <legend>Tags</legend>
      <Given
        glyph="tag"
        names={tag.map((name) => ({ value: name, label: name }))}
        onRemove={remove}
      />
      {tag.length > 1 && (
        <label className="any">
          <input
            type="checkbox"
            checked={tagMode === "any"}
            onChange={({ target }) =>
              onChange({ ...others, tag, ...(target.checked ? { tagMode: "any" } : {}) })
            }
          />
          Match Any Tag
        </label>
      )}
      {tag.length < MAX_TAGS && <TagField given={tag} onAdd={add} />}
    </fieldset>
  );
}
