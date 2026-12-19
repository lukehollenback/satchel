import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";

import { isSmallWindow, useSmallWindow } from "./small-window.ts";

export interface SheetProps {
  /** The name of it for a screen reader. */
  readonly label: string;
  /** Asked for with Escape and with a tap beside it. Who does nothing keeps it open. */
  readonly onClose: () => void;
  /** Where it lies in a large window. */
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * A panel in its place on the page in a large window, and a sheet from the bottom over everything in
 * a small one (spec §11.4, AC-U170). It is open as long as it is rendered. What is in it stays as it
 * is when the window changes its size.
 */
export function Sheet({ label, onClose, className = "", children }: SheetProps) {
  const isSmall = useSmallWindow();
  const sheet = useRef<HTMLDialogElement>(null);
  /** What had the focus before it, also when the window changed its size since. */
  const opener = useRef<Element>(null);

  useLayoutEffect(() => {
    const dialog = sheet.current;
    if (dialog === null) return;
    const before = document.activeElement;
    const wasInside = dialog.contains(before);
    if (!wasInside) opener.current = before;
    if (!isSmall) return;
    // Beside the sheet nothing can be used, and the browser keeps the focus in it.
    dialog.removeAttribute("open");
    dialog.showModal();
    focus(wasInside ? before : dialog);
    return () => {
      const focused = document.activeElement;
      dialog.close();
      // In a window that became large it goes on in its place.
      dialog.setAttribute("open", "");
      focus(isSmallWindow() ? opener.current : focused);
    };
  }, [isSmall]);

  const press = (event: KeyboardEvent): void => {
    // In a large window the page knows what Escape is for.
    if (!isSmall || event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onClose();
  };
  const pressBeside = (event: MouseEvent<HTMLDialogElement>): void => {
    if (!isSmall || event.target !== event.currentTarget) return;
    const { top, bottom, left, right } = event.currentTarget.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    if (x < left || x > right || y < top || y > bottom) onClose();
  };
  return (
    <dialog
      ref={sheet}
      open
      className={`sheet glass ${className}`}
      role={isSmall ? "dialog" : "complementary"}
      aria-label={label}
      tabIndex={-1}
      onKeyDown={press}
      onClick={pressBeside}
      // The back gesture of a phone asks in this way.
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

function focus(element: Element | null): void {
  if (element instanceof HTMLElement) element.focus({ preventScroll: true });
}
