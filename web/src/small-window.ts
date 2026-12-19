import { useSyncExternalStore } from "react";

/** The style sheets have the same number. */
const small = matchMedia("(max-width: 900px)");

function subscribe(listener: () => void): () => void {
  small.addEventListener("change", listener);
  return () => small.removeEventListener("change", listener);
}

/** Whether the pages are laid out for a hand now, for what happens outside of a rendering. */
export const isSmallWindow = (): boolean => small.matches;

/** Whether the pages are laid out for a hand (spec §11.4). */
export function useSmallWindow(): boolean {
  return useSyncExternalStore(subscribe, isSmallWindow);
}
