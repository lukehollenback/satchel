import { type ReactNode, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { useSmallWindow } from "./small-window.ts";

let place: HTMLElement | null = null;
const listeners = new Set<() => void>();

function setPlace(element: HTMLElement | null): void {
  place = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The place for the buttons of a page in the header. Only the header has one. */
export function TopBarPlace() {
  return <div ref={setPlace} className="in-top-bar" />;
}

/** Puts a button of a page into the bar at the top of a small window. A large one shows nothing. */
export function InTopBar({ children }: { readonly children: ReactNode }) {
  const isSmall = useSmallWindow();
  const element = useSyncExternalStore(subscribe, () => place);
  return isSmall && element !== null ? createPortal(children, element) : null;
}
