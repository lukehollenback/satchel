import { memo, useState } from "react";

import type { AssetCardView } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import type { Cell } from "./layout.ts";
import { Preview } from "./preview.tsx";
import { CELL_GAP } from "./shelf-places.ts";

/** Whether the system asks that nothing moves by itself. */
export const lessMotion = matchMedia("(prefers-reduced-motion: reduce)");

/** What a person hears instead of the picture and the corner. */
const describe = ({ name, hasNotice }: AssetCardView): string =>
  hasNotice ? `${name}, Notice` : name;

export interface AssetCellProps {
  readonly cell: Cell;
  /** The side of one cell with its gap, in pixels. */
  readonly unit: number;
  /** The library or the pack that it is shown in. */
  readonly address: Address;
  /** Tab stops at one cell of a shelf, and the arrow keys lead to the others (AC-U25). */
  readonly isTabStop: boolean;
}

/** One asset. It opens beside the shelf or pack. */
export const AssetCell = memo(function AssetCell({
  cell: { card, x, y, w, h },
  unit,
  address,
  isTabStop,
}: AssetCellProps) {
  const [isPointedAt, setIsPointedAt] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const description = describe(card);
  const isBackground = card.kind === "background" && card.previewKey !== null;
  return (
    <li
      className={isBackground ? "cell whole" : "cell"}
      style={{
        left: x * unit,
        top: y * unit,
        width: w * unit - CELL_GAP,
        height: h * unit - CELL_GAP,
      }}
    >
      <Link
        to={{ ...address, asset: card.id }}
        data-asset={card.id}
        aria-label={description}
        aria-current={address.asset === card.id ? "true" : undefined}
        title={`${description}\n${card.path}`}
        tabIndex={isTabStop ? 0 : -1}
        draggable={false}
        onPointerEnter={() => setIsPointedAt(true)}
        onPointerLeave={() => setIsPointedAt(false)}
        onFocus={() => setHasFocus(true)}
        onBlur={() => setHasFocus(false)}
      >
        <Preview
          card={card}
          side={Math.max(w, h) * unit}
          isPlaying={(isPointedAt || hasFocus) && !lessMotion.matches}
        />
        {card.hasNotice && (
          <span className="corner">
            <Glyph name="action" />
          </span>
        )}
      </Link>
    </li>
  );
});
