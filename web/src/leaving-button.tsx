import { type ReactNode, useRef } from "react";

import { useFocusHandedOn } from "./hand-on-focus.ts";

export interface LeavingButtonProps {
  /** What a screen reader says instead of the text. */
  readonly label?: string;
  /** Whether it waits for what it asked for. It keeps the focus then, and does nothing. */
  readonly isWaiting?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

/** A button that goes away once it was used, and gives the focus to what is around it (AC-U130). */
export function LeavingButton(props: LeavingButtonProps) {
  const { label, isWaiting = false, onClick, children } = props;
  const button = useRef<HTMLButtonElement>(null);
  useFocusHandedOn(button);
  return (
    <button
      ref={button}
      type="button"
      className="plain"
      aria-label={label}
      aria-disabled={isWaiting}
      onClick={() => {
        if (!isWaiting) onClick();
      }}
    >
      {children}
    </button>
  );
}
