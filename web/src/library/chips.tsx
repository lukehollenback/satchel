import { type Info, type LibraryFilter, toggle, withTags } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import type { GlyphName } from "../glyphs.ts";
import { GLYPHS_OF_STATES } from "../license-state.tsx";
import {
  KIND_LABELS,
  LICENSE_STATE_LABELS,
  POLICY_RESULT_LABELS,
  STATUS_LABELS,
} from "../words.ts";
import { InfoButton } from "./info-button.tsx";
import type { NameOf } from "./use-names.ts";

interface Chip {
  readonly glyph: GlyphName;
  readonly name: string;
  /** What its name opens. */
  readonly info?: Info;
  readonly without: LibraryFilter;
}

/** One for each choice, in the order of the filters at the side. */
function chipsOf(filter: LibraryFilter, nameOf: NameOf): readonly Chip[] {
  const { policyResult, ...others } = filter;
  const { kind = [], licenseState = [], status = [], tag = [] } = filter;
  const named = (subject: "collection" | "vendor" | "license" | "pack"): readonly Chip[] => {
    const field = `${subject}Id` as const;
    return (filter[field] ?? []).map((value) => {
      const info = { kind: subject, value };
      return { glyph: subject, name: nameOf(info), info, without: toggle(filter, field, value) };
    });
  };
  return [
    ...(policyResult === undefined
      ? []
      : [{ glyph: policyResult, name: POLICY_RESULT_LABELS[policyResult], without: others }]),
    ...kind.map((value) => ({
      glyph: value,
      name: KIND_LABELS[value],
      without: toggle(filter, "kind", value),
    })),
    ...licenseState.map((value) => ({
      glyph: GLYPHS_OF_STATES[value],
      name: LICENSE_STATE_LABELS[value],
      without: toggle(filter, "licenseState", value),
    })),
    ...named("collection"),
    ...named("vendor"),
    ...named("license"),
    ...named("pack"),
    ...status.map((value) => ({
      glyph: "status" as const,
      name: STATUS_LABELS[value],
      without: toggle(filter, "status", value),
    })),
    ...tag.map((value) => ({
      glyph: "tag" as const,
      name: value,
      info: { kind: "tag", value } as const,
      without: withTags(
        filter,
        tag.filter((one) => one !== value),
      ),
    })),
  ];
}

export interface ChipsProps {
  readonly filter: LibraryFilter;
  readonly nameOf: NameOf;
  readonly onChange: (filter: LibraryFilter) => void;
}

/** What the library is narrowed to, apart from the search and the policy (AC-U218). */
export function Chips({ filter, nameOf, onChange }: ChipsProps) {
  const chips = chipsOf(filter, nameOf);
  if (chips.length === 0) return null;
  return (
    <ul className="set-chips" aria-label="Filters">
      {chips.map(({ glyph, name, info, without }) => (
        <li key={`${glyph} ${info?.value ?? name}`}>
          <Glyph name={glyph} />
          {info === undefined ? (
            <span className="set-name">{name}</span>
          ) : (
            <InfoButton info={info} name={name} className="set-name">
              <bdi className="cut" title={name}>
                {name}
              </bdi>
            </InfoButton>
          )}
          <button
            type="button"
            className="round"
            aria-label={`Remove ${name}`}
            title="Remove"
            onClick={({ currentTarget }) => {
              focusBeside(currentTarget);
              onChange(without);
            }}
          >
            <Glyph name="close" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The button goes away, so the focus goes to the next one, the last one, or the page (AC-U218). */
function focusBeside(button: HTMLElement): void {
  const chip = button.closest("li");
  const beside = chip?.nextElementSibling ?? chip?.previousElementSibling;
  const next = beside?.querySelector<HTMLElement>(".round") ?? button.closest("main");
  next?.focus({ preventScroll: next.matches("main") });
}
