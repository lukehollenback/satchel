import type { ReactNode } from "react";

import type { Info } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { formatCount, INFO_LABELS } from "../words.ts";
import { NarrowTo } from "./narrow-to.tsx";

export interface InfoTitleProps {
  readonly info: Info;
  readonly name: string;
  /** How many assets there are, or null while that is not known. */
  readonly assets: number | null;
  /** Whether the fields below take the place of the name. */
  readonly isEditing?: boolean;
  /** What else is known at once, each in an element of its own. */
  readonly children?: ReactNode;
}

/** The head of every panel but that of an asset (spec §11, "The side panels"). */
export function InfoTitle({ info, name, assets, isEditing = false, children }: InfoTitleProps) {
  const label = INFO_LABELS[info.kind];
  return (
    <>
      {isEditing ? <h1>Edit {label}</h1> : <h1 dir="auto">{name}</h1>}
      <p className="kind-line quiet">
        <Glyph name={info.kind} />
        <span>{label}</span>
        {assets === 0 && <span>No Assets</span>}
        {assets !== null && assets > 0 && (
          <NarrowTo to={info} className="chip">
            {formatCount(assets, "Asset")}
          </NarrowTo>
        )}
        {children}
      </p>
    </>
  );
}
