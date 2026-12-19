import { type ComponentProps, type MouseEvent, useMemo, useSyncExternalStore } from "react";

import { readPagePath } from "../../src/rules/page-paths.ts";
import { type Address, readAddress, writeAddress } from "./address.ts";

const listeners = new Set<() => void>();
/** Whether the browser's own back or forward led to the address that is shown. */
let isFromHistory = false;
/** Where a step back leads that was asked for, until the browser has taken it a moment later. */
let ahead: string | null = null;
addEventListener("popstate", () => {
  isFromHistory = true;
  ahead = null;
  renewOldAddress();
});
renewOldAddress();

/** An old link to a pack gets the address that it has now, in its own place in the history (AC-U219). */
function renewOldAddress(): void {
  if (readPagePath(location.pathname)?.packId === undefined) return;
  history.replaceState(history.state, "", writeAddress(readAddress(new URL(location.href))));
}

const currentHref = (): string => ahead ?? location.href;

function currentPath(): string {
  const { pathname, search } = new URL(currentHref());
  return `${pathname}${search}`;
}

/** What each address that Satchel adds to the history says about the one before it. */
interface Entry {
  readonly before: string;
}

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
  return readAddress(new URL(currentHref()));
}

/** What the address bar says, which is all that decides which page is shown (AC-U16). */
export function useAddress(): Address {
  const href = useSyncExternalStore(subscribe, currentHref);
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
  if (ahead !== null) {
    addEventListener("popstate", () => go(address, { isReplacing }), { once: true });
    return;
  }
  const path = writeAddress(address);
  const before = currentPath();
  if (path === before) return;
  if (isReplacing) history.replaceState(history.state, "", path);
  else history.pushState({ before } satisfies Entry, "", path);
  isFromHistory = false;
  tell();
}

/**
 * Leads to what was shown before this address. When that is the one before it in the history, it is a
 * step back, so that no address is there twice and back never seems to do nothing.
 */
export function goBackTo(address: Address): void {
  const path = writeAddress(address);
  if (ahead !== null || (history.state as Entry | null)?.before !== path) {
    go(address, { isReplacing: true });
    return;
  }
  ahead = new URL(path, location.href).href;
  history.back();
  tell();
}

function tell(): void {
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
