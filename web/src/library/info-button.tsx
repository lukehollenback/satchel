import type { ReactNode } from "react";

import type { Info } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { keyOfInfo } from "./group.ts";
import { useInfo } from "./shown-panel.ts";

export interface InfoButtonProps {
  readonly info: Info;
  /** What it is about, for a screen reader. */
  readonly name: string;
  readonly className?: string;
  /** Shown in place of the glyph, such as the name itself. */
  readonly children?: ReactNode;
}

/** Opens the panel of something, and closes it again (spec §11, AC-U212). */
export function InfoButton({ info, name, className, children }: InfoButtonProps) {
  const { isShown, toggle } = useInfo(info);
  const label = children === undefined ? { "aria-label": `Info About ${name}`, title: "Info" } : {};
  return (
    <button
      type="button"
      className={className ?? "round"}
      {...label}
      aria-expanded={isShown}
      // So that the focus finds it when the panel closes.
      data-info={keyOfInfo(info)}
      onClick={({ currentTarget }) => toggle(currentTarget)}
    >
      {children ?? <Glyph name="info" />}
    </button>
  );
}
