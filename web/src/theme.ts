import { useSyncExternalStore } from "react";

import { withStorage } from "./storage.ts";

export type Theme = "light" | "dark";

const KEY = "satchel.theme";
const systemIsDark = matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

/** Null until a person chose one. Then the page follows the system. */
let chosen = readChoice();
showChoice();

function readChoice(): Theme | null {
  const stored = withStorage((storage) => storage.getItem(KEY));
  return stored === "light" || stored === "dark" ? stored : null;
}

/** The styles do the rest, also for a system that changes its theme in the evening. */
function showChoice(): void {
  if (chosen !== null) document.documentElement.dataset.theme = chosen;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  systemIsDark.addEventListener("change", listener);
  return () => {
    listeners.delete(listener);
    systemIsDark.removeEventListener("change", listener);
  };
}

export function chooseTheme(theme: Theme): void {
  chosen = theme;
  withStorage((storage) => storage.setItem(KEY, theme));
  showChoice();
  for (const listener of listeners) listener();
}

/** The theme that the page has now (AC-U20). */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, () => chosen ?? (systemIsDark.matches ? "dark" : "light"));
}
