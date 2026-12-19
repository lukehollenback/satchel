import type { ReactNode } from "react";

import { packWithInfo } from "../address.ts";
import { Link } from "../navigation.tsx";
import { Name } from "./item-frame.tsx";

interface Pack {
  readonly id: string;
  readonly name: string;
}

export interface PackChoicesProps<P extends Pack> {
  readonly packs: readonly P[];
  readonly isSelected: (pack: P) => boolean;
  readonly onSelect: (packs: readonly P[], isSelected: boolean) => void;
  /** The most that can be selected at once. Without it, all of them can. */
  readonly most?: number;
  /** While something is done with the packs that were selected. */
  readonly isLocked?: boolean;
  /** Whether a name leads to the pack, for a decision that needs a look at it. */
  readonly hasLinks?: boolean;
  /** Stands behind the name of a pack. */
  readonly noteOf?: (pack: P) => ReactNode;
}

/** The packs that a notice is about, to be selected one by one or together. */
export function PackChoices<P extends Pack>({
  packs,
  isSelected,
  onSelect,
  most = packs.length,
  isLocked = false,
  hasLinks = false,
  noteOf,
}: PackChoicesProps<P>) {
  const selected = packs.filter(isSelected).length;
  const isFull = selected >= Math.min(most, packs.length);
  const selectAll = (): void => {
    const free = packs.filter((pack) => !isSelected(pack));
    onSelect(free.slice(0, most - selected), true);
  };
  return (
    <fieldset disabled={isLocked}>
      <legend>Packs</legend>
      {packs.length > 1 && (
        <button
          type="button"
          className="plain"
          onClick={isFull ? () => onSelect(packs, false) : selectAll}
        >
          {isFull ? "Select None" : most < packs.length ? `Select ${most}` : "Select All"}
        </button>
      )}
      <ul className="pack-choices">
        {packs.map((pack) => {
          const { id, name } = pack;
          const isChosen = isSelected(pack);
          return (
            <li key={id}>
              <label>
                <input
                  type="checkbox"
                  aria-label={hasLinks ? name : undefined}
                  checked={isChosen}
                  disabled={isFull && !isChosen && most < packs.length}
                  onChange={(event) => onSelect([pack], event.target.checked)}
                />
                {!hasLinks && <Name>{name}</Name>}
              </label>
              {hasLinks && (
                <Link to={packWithInfo(id)} dir="auto">
                  {name}
                </Link>
              )}
              {noteOf?.(pack)}
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}
