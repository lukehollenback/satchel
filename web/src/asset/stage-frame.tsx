import type { ReactNode, RefObject } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { KIND_NAMES } from "../words.ts";
import { GROUND_LABELS, type Ground, useGround } from "./ground.ts";

export interface UnseenProps {
  readonly kind: AssetDetailsView["kind"];
  /** A sentence that says why. */
  readonly children: ReactNode;
}

/** Stands in for what cannot be shown, and says why (AC-Q6). */
export function Unseen({ kind, children }: UnseenProps) {
  return (
    <div className="stage unseen-asset">
      <Glyph name={kind} size={48} />
      <b>{KIND_NAMES[kind]}</b>
      <span>{children}</span>
    </div>
  );
}

export interface Motion {
  readonly isPlaying: boolean;
  readonly onToggle: () => void;
}

export interface StageFrameProps {
  readonly place?: RefObject<HTMLDivElement | null>;
  /** What is in it, for who cannot see a picture. Without it, the content says that itself. */
  readonly label?: string;
  /** Null for what does not move. */
  readonly motion: Motion | null;
  readonly children?: ReactNode;
}

/** What is shown, on a ground that a person chooses (AC-U93). */
export function StageFrame({ place, label, motion, children }: StageFrameProps) {
  const [ground, setGround] = useGround();
  const picture = label === undefined ? {} : { role: "img", "aria-label": label };
  return (
    <>
      <div ref={place} className="stage" data-ground={ground} {...picture}>
        {children}
      </div>
      <div className="stage-acts">
        <Grounds ground={ground} onChoose={setGround} />
        {motion !== null && (
          <button type="button" className="plain" onClick={motion.onToggle}>
            {motion.isPlaying ? "Pause" : "Play"}
          </button>
        )}
      </div>
    </>
  );
}

interface GroundsProps {
  readonly ground: Ground;
  readonly onChoose: (ground: Ground) => void;
}

function Grounds({ ground, onChoose }: GroundsProps) {
  const grounds = Object.keys(GROUND_LABELS) as Ground[];
  return (
    // biome-ignore lint/a11y/useSemanticElements: it is a row of buttons, and no part of a form.
    <div className="segments grounds" role="group" aria-label="Background">
      {grounds.map((each) => (
        <button
          key={each}
          type="button"
          aria-pressed={each === ground}
          onClick={() => onChoose(each)}
        >
          {GROUND_LABELS[each]}
        </button>
      ))}
    </div>
  );
}
