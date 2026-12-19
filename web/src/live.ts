import { type Query, type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";

import type { Activity } from "../../src/api/contract.ts";
import { readJson } from "./api.ts";
import { connection } from "./connection.ts";

const ACTIVITY_KEY = ["activity"] as const;
const EVERY_MS = 5000;
/** It costs the server one look, so after this it hangs (AC-U42). */
const LIMIT_MS = 10_000;

interface SeenActivity {
  readonly activity: Activity;
  /** The first library version that this page saw. It stands for what was read before it. */
  readonly firstVersion: string;
}

/** The library version that the page knew when it asked. Undefined when it knew none yet. */
interface ReadVersions {
  /** Of the last request, which may be under way or may have failed. */
  readonly asked?: string | undefined;
  /** Of what the page has. */
  readonly shown?: string | undefined;
}

const versions = new WeakMap<Query, ReadVersions>();

const isActivity = ({ queryKey }: Query): boolean => queryKey[0] === ACTIVITY_KEY[0];
/** Whether another library can make it old. */
const canChange = (query: Query): boolean =>
  !isActivity(query) && query.meta?.isFixed !== true && query.meta?.isOfServer !== true;

/**
 * Notes for every read which library the page knew when it asked, because an answer can be older
 * than a change that the page learned of while it was under way (AC-U44).
 */
export function noteReads(client: QueryClient): void {
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const { query, action } = event;
    const { asked, shown } = versions.get(query) ?? {};
    if (action.type === "fetch") {
      // One more part of a list makes its first parts no younger.
      const isMore = action.meta?.fetchMore !== undefined && query.state.data !== undefined;
      const known = client.getQueryData<SeenActivity>(ACTIVITY_KEY)?.activity.libraryVersion;
      versions.set(query, { asked: isMore ? shown : known, shown });
    } else if (action.type === "success" && action.manual !== true) {
      versions.set(query, { asked, shown: asked });
    }
  });
}

/** Asks what Satchel does, and lets the numbers follow when the library changed. */
export async function readActivity(client: QueryClient): Promise<SeenActivity> {
  return client.fetchQuery({ ...activityQuery(client), staleTime: 0 });
}

function activityQuery(client: QueryClient) {
  return {
    queryKey: ACTIVITY_KEY,
    queryFn: async ({ signal }: { readonly signal: AbortSignal }): Promise<SeenActivity> => {
      const isFirst = client.getQueryData(ACTIVITY_KEY) === undefined;
      const early = isFirst ? findAsked(client) : new Set<Query>();
      const activity = await readJson<Activity>("/activity", undefined, signal, LIMIT_MS);
      const before = client.getQueryData<SeenActivity>(ACTIVITY_KEY);
      if (before === undefined) {
        // A change between them and this answer would never be told.
        if (early.size > 0) void readAgain(client, (query) => early.has(query));
        return { activity, firstVersion: activity.libraryVersion };
      }
      if (before.activity.libraryVersion !== activity.libraryVersion) {
        void readAgain(client, ({ meta }) => meta?.isLive === true);
      }
      return { activity, firstVersion: before.firstVersion };
    },
  };
}

/** What was asked for already, as when the first question for the activity got no answer. */
function findAsked(client: QueryClient): ReadonlySet<Query> {
  const asked = client
    .getQueryCache()
    .getAll()
    .filter(({ state }) => state.data !== undefined || state.fetchStatus === "fetching");
  return new Set(asked.filter(canChange));
}

/**
 * Asks anew for what is on the page, and for the rest when it is opened. An answer that is under
 * way may be from before the change, so nothing waits for it, also not for the first one.
 */
async function readAgain(client: QueryClient, predicate: (query: Query) => boolean): Promise<void> {
  void client.cancelQueries({ predicate }, { silent: true });
  await client.invalidateQueries({ predicate });
}

/** Whether something on the page was asked for before the last change of the library. */
export function hasOutdatedLists(client: QueryClient): boolean {
  const seen = client.getQueryData<SeenActivity>(ACTIVITY_KEY);
  if (seen === undefined) return false;
  return client
    .getQueryCache()
    .getAll()
    .some((query) => {
      const isList = canChange(query) && query.meta?.isLive !== true;
      if (!isList || !query.isActive() || query.state.data === undefined) return false;
      const shown = versions.get(query)?.shown ?? seen.firstVersion;
      return shown !== seen.activity.libraryVersion;
    });
}

/**
 * Reads again what is on the page. The rest is forgotten, so that a page that is opened next does not
 * show for a moment what is no longer true (AC-U106).
 */
export async function showChanges(client: QueryClient): Promise<void> {
  client.removeQueries({ predicate: canChange, type: "inactive" });
  await readAgain(client, canChange);
}

/** To be called after a request that changed something, so the page shows it and does not offer it. */
export async function refreshAfterChange(client: QueryClient): Promise<void> {
  // First, so that the lists are younger than the change. A poll under way may be older than it.
  void client.cancelQueries({ queryKey: ACTIVITY_KEY }, { silent: true });
  await readActivity(client);
  await showChanges(client);
}

/** What Satchel is doing, at most 5 seconds old while the page can be seen (AC-U22). */
export function useActivity(): { readonly activity: Activity | null; readonly isOffline: boolean } {
  const { isOffline, login } = useConnection();
  const { data } = useQuery({
    ...activityQuery(useQueryClient()),
    refetchInterval: login === "none" ? EVERY_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
  });
  return { activity: data?.activity ?? null, isOffline };
}

export function useConnection() {
  return useSyncExternalStore(connection.subscribe, connection.get);
}

/**
 * Calls `listener` when `hasOutdatedLists` can have another answer, and returns what ends that. A
 * list has thousands of pictures, and each of them has several events but makes nothing old. To go
 * through all that is kept each time would make the page slow (AC-U146).
 */
export function followOutdated(client: QueryClient, listener: () => void): () => void {
  return client.getQueryCache().subscribe(({ query }) => {
    if (canChange(query) || isActivity(query)) listener();
  });
}

/** Whether the page shows something old, and what shows the new state. */
export function useChanges(): { readonly hasChanges: boolean; readonly show: () => void } {
  const client = useQueryClient();
  const subscribe = useCallback(
    (listener: () => void) => followOutdated(client, listener),
    [client],
  );
  const hasChanges = useSyncExternalStore(subscribe, () => hasOutdatedLists(client));
  return { hasChanges, show: () => void showChanges(client) };
}

/**
 * Reads again what could not be read, once the server answers or a person logged in (AC-U21). What is
 * not on the page now is read when it comes back, or hundreds of previews would be asked for at once.
 * What tells how Satchel was started is read again too, because it may have been started anew (AC-U122).
 */
export function useRecovery(): void {
  const client = useQueryClient();
  const { isOffline, login } = useConnection();
  const canRead = !isOffline && login === "none";
  useEffect(() => {
    if (!canRead) return;
    const predicate = ({ state, meta }: Query): boolean =>
      state.status === "error" || meta?.isOfServer === true;
    void client.refetchQueries({ type: "active", predicate });
  }, [canRead, client]);
}
