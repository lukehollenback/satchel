import { type Query, type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";

import type { Activity } from "../../src/api/contract.ts";
import { readJson } from "./api.ts";
import { connection } from "./connection.ts";

const ACTIVITY_KEY = ["activity"] as const;
const EVERY_MS = 5000;

interface SeenActivity {
  readonly activity: Activity;
  /** When this page learned that the library is another one. 0 while it is as it was. */
  readonly changedAt: number;
}

const isActivity = ({ queryKey }: Query): boolean => queryKey[0] === ACTIVITY_KEY[0];

/** Asks what Satchel does, and lets the numbers follow when the library changed. */
export async function readActivity(client: QueryClient): Promise<SeenActivity> {
  return client.fetchQuery({ ...activityQuery(client), staleTime: 0 });
}

function activityQuery(client: QueryClient) {
  return {
    queryKey: ACTIVITY_KEY,
    queryFn: async ({ signal }: { readonly signal: AbortSignal }): Promise<SeenActivity> => {
      const activity = await readJson<Activity>("/activity", undefined, signal);
      const before = client.getQueryData<SeenActivity>(ACTIVITY_KEY);
      if (before === undefined) return { activity, changedAt: 0 };
      if (before.activity.libraryVersion === activity.libraryVersion) {
        return { activity, changedAt: before.changedAt };
      }
      void client.invalidateQueries({ predicate: ({ meta }) => meta?.isLive === true });
      return { activity, changedAt: Date.now() };
    },
  };
}

/** Whether something on the page is older than the last change of the library. */
export function hasOutdatedLists(client: QueryClient): boolean {
  const changedAt = client.getQueryData<SeenActivity>(ACTIVITY_KEY)?.changedAt ?? 0;
  return client
    .getQueryCache()
    .getAll()
    .some((query) => {
      const { data, dataUpdatedAt } = query.state;
      const isList = !isActivity(query) && query.meta?.isLive !== true;
      return isList && query.isActive() && data !== undefined && dataUpdatedAt < changedAt;
    });
}

/** Reads again what is on the page. The rest is read when it is opened. */
export async function showChanges(client: QueryClient): Promise<void> {
  await client.invalidateQueries({ predicate: (query) => !isActivity(query) });
}

/** To be called after a request that changed something, so the page shows it and does not offer it. */
export async function refreshAfterChange(client: QueryClient): Promise<void> {
  // First, so that the lists are younger than the change.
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

/** Whether the page shows something old, and what shows the new state. */
export function useChanges(): { readonly hasChanges: boolean; readonly show: () => void } {
  const client = useQueryClient();
  const subscribe = useCallback(
    (listener: () => void) => client.getQueryCache().subscribe(listener),
    [client],
  );
  const hasChanges = useSyncExternalStore(subscribe, () => hasOutdatedLists(client));
  return { hasChanges, show: () => void showChanges(client) };
}

/** Reads again what could not be read, once the server answers or a person logged in (AC-U21). */
export function useRecovery(): void {
  const client = useQueryClient();
  const { isOffline, login } = useConnection();
  const canRead = !isOffline && login === "none";
  useEffect(() => {
    if (!canRead) return;
    void client.refetchQueries({ predicate: ({ state }) => state.status === "error" });
  }, [canRead, client]);
}
