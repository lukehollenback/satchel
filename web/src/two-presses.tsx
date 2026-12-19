import { type ReactNode, type RefObject, useRef } from "react";

import { Glyph } from "./glyph.tsx";
import { useFocusHandedOn } from "./hand-on-focus.ts";

/** Whether the person was asked about a removal. A refusal ends that. */
export type Question = "none" | "asked" | "refused";

const focusWhenLost = (button: HTMLElement | null): void => {
  if (document.activeElement === document.body) button?.focus();
};

interface ButtonProps {
  /** What the first button says, such as "Remove Tag". */
  readonly ask: string;
  /** What the second one says, with what it reaches. A name in it is in `<bdi>`. */
  readonly confirm: ReactNode;
  readonly isBusy: boolean;
  readonly question: Question;
  readonly onAsk: () => void;
  readonly onConfirm: () => void;
}

export interface TwoPressesProps extends ButtonProps {
  /** False when it cannot be removed, also since the person pressed. */
  readonly isOffered?: boolean;
  /** Why it was refused. It stays when nothing is offered any more. */
  readonly problem: string | null;
}

/**
 * For what cannot be taken back. The first press only asks, and the second one does it. Whoever
 * keeps the `question` lets it begin again after a refusal (AC-D22).
 */
export function TwoPresses({ isOffered = true, problem, ...buttons }: TwoPressesProps) {
  const reason = useRef<HTMLParagraphElement>(null);
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: It only leaves out what a held key repeats.
    <div
      className="more-acts"
      onKeyDown={(event) => {
        if (event.repeat && event.key === "Enter") event.preventDefault();
      }}
    >
      {isOffered && <Buttons {...buttons} reason={reason} />}
      {/* Without a refusal, nothing is told here that the keyboard could go on at. */}
      <p
        ref={buttons.question === "refused" ? reason : null}
        className="no"
        role="alert"
        tabIndex={-1}
      >
        {problem}
      </p>
    </div>
  );
}

/** When they go away after a refusal, the keyboard goes on at the reason for it. */
function Buttons(props: ButtonProps & { readonly reason: RefObject<HTMLElement | null> }) {
  const { ask, confirm, isBusy, question, onAsk, onConfirm, reason } = props;
  const place = useRef<HTMLSpanElement>(null);
  useFocusHandedOn(place, reason, true);
  return (
    <span ref={place}>
      {question === "asked" ? (
        <button
          key="sure"
          // It takes the place of the one that had the focus.
          ref={(button) => button?.focus()}
          type="button"
          className="plain"
          aria-disabled={isBusy}
          onClick={() => {
            if (!isBusy) onConfirm();
          }}
        >
          <Glyph name="close" />
          <span>{confirm}</span>
        </button>
      ) : (
        <button
          key="ask"
          // After a refusal it takes the place of the other one.
          ref={question === "refused" ? focusWhenLost : undefined}
          type="button"
          className="plain"
          aria-disabled={isBusy}
          onClick={() => {
            if (!isBusy) onAsk();
          }}
        >
          <Glyph name="close" />
          {ask}
        </button>
      )}
    </span>
  );
}
