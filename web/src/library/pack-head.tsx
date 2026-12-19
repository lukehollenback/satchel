import type { ReactNode } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { InfoButton } from "./info-button.tsx";

export interface PackHeadProps {
  readonly pack: PackDetailsView;
  /** Why the pack could not be read again, with what asks once more. */
  readonly problem: ReactNode;
  /** The link to where it was opened from. */
  readonly back: ReactNode;
}

/** Which pack it is. What is known about it is in its panel (AC-U212). */
export function PackHead({ pack: { id, name }, problem, back }: PackHeadProps) {
  return (
    <div className="pack-head">
      {back}
      <div className="pack-title">
        <h1 dir="auto">{name}</h1>
        <InfoButton info={{ kind: "pack", value: id }} name={name} />
      </div>
      {problem}
    </div>
  );
}
