import { type ComponentProps, type MouseEvent, useMemo, useSyncExternalStore } from "react";

import { type Address, readAddress, writeAddress } from "./address.ts";

const listeners = new Set<() => void>();
/** Whether the browser's own back or forward led to the address that is shown. */
let isFromHistory = false;
addEventListener("popstate", () => {
  isFromHistory = true;
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  addEventListener("popstate", listener);
  return () => {
    listeners.delete(listener);
    removeEventListener("popstate", listener);
  };
}

/** What the address bar says now, for what happens later than it was shown. */
export function readCurrentAddress(): Address {
  return readAddress(new URL(location.href));
}

/** What the address bar says, which is all that decides which page is shown (AC-U16). */
export function useAddress(): Address {
  const href = useSyncExternalStore(subscribe, () => location.href);
  return useMemo(() => readAddress(new URL(href)), [href]);
}

/** True after back and forward, when a person expects the place that they left. */
export function cameFromHistory(): boolean {
  return isFromHistory;
}

export interface GoOptions {
  /** Takes the place of the address that is shown, so that back does not lead to it. */
  readonly isReplacing?: boolean;
}

export function go(address: Address, { isReplacing = false }: GoOptions = {}): void {
  const path = writeAddress(address);
  if (path === `${location.pathname}${location.search}`) return;
  if (isReplacing) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  isFromHistory = false;
  for (const listener of listeners) listener();
}

export interface LinkProps extends Omit<ComponentProps<"a">, "href" | "onClick"> {
  readonly to: Address;
}

/** A real link, so that it can be opened in a new tab and copied. */
export function Link({ to, ...props }: LinkProps) {
  const follow = (event: MouseEvent): void => {
    const isPlain = !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
    if (!isPlain || event.button !== 0) return;
    event.preventDefault();
    go(to);
  };
  return <a {...props} href={writeAddress(to)} onClick={follow} />;
}
