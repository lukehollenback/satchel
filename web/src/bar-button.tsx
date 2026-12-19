import type { MouseEvent, ReactNode } from "react";

interface BarButtonProps {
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
let last = { at: Number.NEGATIVE_INFINITY, x: 0, y: 0 };

/**
 * Whether a click belongs to the one before it. That one may have been on another button, whose
 * place this one has now, or on the link that opened the page. Not every device counts its clicks,
 * so the time and the place tell it as well.
 */
function isSecondClick({ detail, timeStamp, clientX, clientY }: MouseEvent): boolean {
  // Enter and the space bar have no place, and no second click.
  if (detail === 0) return false;
  const isSoon = timeStamp - last.at < DOUBLE_CLICK_MS;
  const isSamePlace = Math.hypot(clientX - last.x, clientY - last.y) < SAME_PLACE_PX;
  last = { at: timeStamp, x: clientX, y: clientY };
  return detail > 1 || (isSoon && isSamePlace);
}
