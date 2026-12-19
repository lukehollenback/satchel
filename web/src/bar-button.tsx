import type { MouseEvent, ReactNode } from "react";

export interface BarButtonProps {
  readonly className: string;
  readonly isActive?: boolean;
  /** The text that says why it is not. */
  readonly reasonId?: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

/**
 * A button that changes something, and does it once for a double-click. It can be reached when it
 * is inactive too, so that the reason is read out and the focus stays.
 */
export function BarButton(props: BarButtonProps) {
  const { className, isActive = true, reasonId, onClick, children } = props;
  return (
    <button
      type="button"
      className={className}
      aria-disabled={!isActive}
      aria-describedby={reasonId}
      onClick={(event) => {
        if (!isSecondClick(event) && isActive) onClick();
      }}
    >
      {children}
    </button>
  );
}

const DOUBLE_CLICK_MS = 500;
const SAME_PLACE_PX = 8;

interface Click {
  readonly button: EventTarget;
  readonly at: number;
  readonly x: number;
  readonly y: number;
}
let last: Click | null = null;

/**
 * Whether a click belongs to the one before it, which was meant for something else. That was the
 * link that opened the page, or another button, whose place this one has now. Not every device
 * counts its clicks, so the time and the place tell the second one.
 */
function isSecondClick(event: MouseEvent): boolean {
  const { detail, timeStamp, clientX, clientY, currentTarget } = event;
  // Enter and the space bar have no place, and no second click.
  if (detail === 0) return false;
  const before = last;
  last = { button: currentTarget, at: timeStamp, x: clientX, y: clientY };
  if (detail > 1) return true;
  if (before === null || before.button === currentTarget) return false;
  const isSamePlace = Math.hypot(clientX - before.x, clientY - before.y) < SAME_PLACE_PX;
  return isSamePlace && timeStamp - before.at < DOUBLE_CLICK_MS;
}
