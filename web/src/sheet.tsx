import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

import { isInLogin, openBelowLogin } from "./modals.ts";
import { onRoomForKeys } from "./room-for-keys.ts";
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
  /** What had the focus in it last, for when the browser closes it. */
  const lastInside = useRef<Element>(null);
  /** How far it is scrolled, because it starts at the top again when it is opened anew. */
  const scrolled = useRef(0);

  useLayoutEffect(() => {
    const dialog = sheet.current;
    if (dialog === null) return;
    const before = document.activeElement;
    const wasInside = dialog.contains(before);
    if (!wasInside && !isInLogin(before)) opener.current = before;
    if (!isSmall) return;
    // Beside the sheet nothing can be used, and the browser keeps the focus in it.
    const { current: top } = scrolled;
    dialog.removeAttribute("open");
    openBelowLogin(dialog);
    focus(wasInside ? before : dialog);
    dialog.scrollTop = top;
    return () => {
      const focused = document.activeElement;
      const { current: top } = scrolled;
      dialog.close();
      // In a window that became large it goes on in its place.
      dialog.setAttribute("open", "");
      dialog.scrollTop = top;
      focus(isSmallWindow() ? opener.current : focused);
    };
  }, [isSmall]);

  // The sheet gets shorter with the keyboard, and what is typed into must not end up below it. One
  // that can be seen stays where it is, and so does all when only the window changes its size.
  useEffect(() => {
    if (!isSmall) return;
    return onRoomForKeys(() => {
      const { activeElement: focused } = document;
      if (focused === sheet.current || !sheet.current?.contains(focused)) return;
      focused?.scrollIntoView({ block: "nearest" });
    });
  }, [isSmall]);

  const press = (event: KeyboardEvent): void => {
    // In a large window the page knows what Escape is for.
    if (!isSmall || event.key !== "Escape" || event.defaultPrevented) return;
    // This one only ends the choice of a letter, in Japanese for example.
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    onClose();
  };
  const pressBeside = (event: MouseEvent<HTMLDialogElement>): void => {
    if (!isSmall || event.target !== event.currentTarget) return;
    const { top, bottom, left, right } = event.currentTarget.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    if (x < left || x > right || y < top || y > bottom) onClose();
  };
  /** A browser closes a dialog without asking when nothing was pressed since it asked last. */
  const reopen = ({ target, currentTarget: dialog }: SyntheticEvent<HTMLDialogElement>): void => {
    // Whoever renders it decides whether it is open. It may also have been opened again already.
    if (target !== dialog || dialog.open) return;
    const { current: last } = lastInside;
    const { current: top } = scrolled;
    openBelowLogin(dialog);
    focus(dialog.contains(last) ? last : dialog);
    dialog.scrollTop = top;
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
      onClose={reopen}
      onFocus={({ target }) => {
        lastInside.current = target;
      }}
      onScroll={({ currentTarget }) => {
        // When the window has changed and this has not yet, the browser put it anywhere.
        if (isSmallWindow() === isSmall) scrolled.current = currentTarget.scrollTop;
      }}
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
