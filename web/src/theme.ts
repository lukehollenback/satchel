import { useSyncExternalStore } from "react";

import { withStorage } from "./storage.ts";

/** System follows the system, also when that changes in the evening. */
export type ThemeChoice = "system" | "light" | "dark";

const { dataset } = document.documentElement;
const listeners = new Set<() => void>();

/** `first-theme.js` has read it before the page was drawn, and the styles do the rest. */
const readChoice = (): ThemeChoice =>
  dataset.theme === "light" || dataset.theme === "dark" ? dataset.theme : "system";

/** The name in the storage, which the page has for that script and for this one. */
function keyOfPage(): string {
  const { themeKey } = dataset;
  if (themeKey === undefined) throw new Error("The page does not name where its theme is kept.");
  return themeKey;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function chooseTheme(theme: ThemeChoice): void {
  if (theme === "system") delete dataset.theme;
  else dataset.theme = theme;
  withStorage((storage) => storage.setItem(keyOfPage(), theme));
  for (const listener of listeners) listener();
}

/** What a person chose (AC-U20). */
export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, readChoice);
}
