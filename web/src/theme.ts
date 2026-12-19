import { useSyncExternalStore } from "react";

import { withStorage } from "./storage.ts";

/** System follows the system, also when that changes in the evening. */
export type ThemeChoice = "system" | "light" | "dark";

const KEY = "satchel.theme";
const listeners = new Set<() => void>();

let chosen = readChoice();
showChoice();

function readChoice(): ThemeChoice {
  const stored = withStorage((storage) => storage.getItem(KEY));
  return stored === "light" || stored === "dark" ? stored : "system";
}

/** The styles do the rest. */
function showChoice(): void {
  const { dataset } = document.documentElement;
  if (chosen === "system") delete dataset.theme;
  else dataset.theme = chosen;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function chooseTheme(theme: ThemeChoice): void {
  chosen = theme;
  withStorage((storage) => storage.setItem(KEY, theme));
  showChoice();
  for (const listener of listeners) listener();
}

/** What a person chose (AC-U20). */
export function useThemeChoice(): ThemeChoice {
  return useSyncExternalStore(subscribe, () => chosen);
}
