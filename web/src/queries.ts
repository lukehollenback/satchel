import {
  type InfiniteData,
  type Query,
  QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
  useInfiniteQuery,
  useQueries,
  useQuery,
} from "@tanstack/react-query";
import { useState } from "react";

import { isToldAbove, readJson } from "./api.ts";
import { noteReads } from "./live.ts";
import { lastAnswerFor } from "./policies/verdicts.ts";

declare module "@tanstack/react-query" {
  interface Register {
    queryMeta: {
      /** Follows the library at once, as a number does. Everything else waits for "Show Changes". */
      readonly isLive?: boolean;
      /** The same for ever under its key, so a change of the library does not make it old. */
      readonly isFixed?: boolean;
      /** About how Satchel was started, which no change of the library makes old (AC-U122). */
      readonly isOfServer?: boolean;
    };
  }
}

/**
 * Keeps what was read. Nothing is read again by itself, because a list must not move while a
 * person reads it (AC-U19). `live.ts` says when there is something new.
 */
export function createQueryClient(): QueryClient {
  // Satchel can run on this computer, so it is asked also when the browser says it is offline.
  const always = { networkMode: "always", retry: false } as const;
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        ...always,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
      mutations: always,
    },
  });
  noteReads(client);
  return client;
}

export interface ReadOptions<T = unknown> {
  readonly isLive?: boolean;
  /** Asks again whenever it is shown, because nothing tells that Satchel was started anew. */
  readonly isOfServer?: boolean;
  /** Goes on showing the answer to the last question until there is one to the new question. */
  readonly keepsLast?: boolean;
  /** False while there is nothing to ask for. */
  readonly isNeeded?: boolean;
  /**
   * How long it waits before it asks again by itself, while the page can be seen. For what changes
   * without another library. Without an answer or a session it waits until there is one again.
   */
  readonly everyMs?: (data: T | undefined) => number;
}

/** What was read last from this address, or from any, while the next answer is under way. */
const lastFrom =
  (path: string | null, asked: string) =>
  <T>(last: T | undefined, query?: Pick<Query, "queryKey" | "state">): T | undefined => {
    if (query === undefined || last === undefined) return undefined;
    const [from, lastAsked] = query.queryKey;
    const hasFailed = query.state.status === "error";
    return path === null || from === path
      ? lastAnswerFor(asked, String(lastAsked), last, hasFailed)
      : undefined;
  };

/**
 * Keeps what is shown also when the next question gets no answer, or the same one none any more. The
 * page has to tell that. When only a further part of a list failed, the parts before it still hold.
 */
function useLast<
  Q extends Pick<UseQueryResult, "data" | "isError"> & { readonly isFetchNextPageError?: boolean },
>(path: string, asked: string, query: Q): Q {
  const { data, isError, isFetchNextPageError = false } = query;
  const [last, setLast] = useState({ path, asked, data });
  if (data !== undefined && (data !== last.data || asked !== last.asked)) {
    setLast({ path, asked, data });
  }
  if (!isError || isFetchNextPageError || last.path !== path) return query;
  const shown =
    data === undefined
      ? lastAnswerFor(asked, last.asked, last.data, true)
      : lastAnswerFor(asked, asked, data, true);
  // Not a copy, because reading each field would make the page follow all of them.
  return Object.create(query, { data: { value: shown } }) as Q;
}

/** For every answer of an address, whatever its parameters are. */
export const readsOf = (path: string) => [path] as const;

/** Under which the answer of an address is kept. */
export const keyOfRead = (path: string, params = new URLSearchParams()) =>
  [path, params.toString()] as const;

const readingOf = <T>(
  path: string,
  params?: URLSearchParams,
  { isLive = false, isOfServer = false }: Pick<ReadOptions, "isLive" | "isOfServer"> = {},
) => ({
  queryKey: keyOfRead(path, params),
  queryFn: ({ signal }: { readonly signal: AbortSignal }) => readJson<T>(path, params, signal),
  meta: { isLive, isOfServer },
});

/** Reads one address of the API. `T` is the answer that the contract has for it. */
export function useRead<T>(
  path: string,
  params?: URLSearchParams,
  {
    isLive = false,
    isOfServer = false,
    keepsLast = false,
    isNeeded = true,
    everyMs,
  }: ReadOptions<T> = {},
): UseQueryResult<T> {
  const asked = params?.toString() ?? "";
  const query = useQuery<T, Error, T, readonly string[]>({
    ...readingOf<T>(path, params, { isLive, isOfServer }),
    enabled: isNeeded,
    ...(keepsLast ? { placeholderData: lastFrom(path, asked) } : {}),
    ...(everyMs === undefined
      ? {}
      : {
          refetchInterval: ({ state: { data, error } }) =>
            isToldAbove(error) ? false : everyMs(data),
        }),
    ...(isOfServer ? { refetchOnMount: "always", refetchOnWindowFocus: "always" } : {}),
  });
  const kept = useLast(path, asked, query);
  return keepsLast ? kept : query;
}

/** Reads what a page that is opened next will show. When that fails, the page reads it and says so. */
export const readAhead = (client: QueryClient, path: string): Promise<void> =>
  client.prefetchQuery(readingOf(path));

/** Reads several addresses that have the same kind of answer, in their order. */
export function useReadAll<T>(paths: readonly string[]): readonly UseQueryResult<T>[] {
  return useQueries({ queries: paths.map((path) => readingOf<T>(path)) });
}

/** A part of a list, with what tells which list it belongs to. */
export type PartOf<T> = T & {
  /** The address that it was asked from. */
  readonly path: string;
  /** The parameters that the list was asked for with. */
  readonly list: string;
};

/** An item of a list, which has an id of its own or is the shelf of a pack. */
type Item = { readonly id: string } | { readonly packId: string };

/**
 * Leaves out what an earlier part has already. The order of a list can change between two parts, for
 * example when a pack gets another name (AC-U100).
 */
function withoutRepeats<P extends { readonly items: readonly Item[] }>(
  data: InfiniteData<P>,
): InfiniteData<P> {
  const seen = new Set<string>();
  let hasRepeats = false;
  const pages = data.pages.map((page) => {
    const items = page.items.filter((item) => {
      const id = "id" in item ? item.id : item.packId;
      return !seen.has(id) && seen.add(id);
    });
    if (items.length === page.items.length) return page;
    hasRepeats = true;
    return { ...page, items };
  });
  return hasRepeats ? { ...data, pages } : data;
}

/**
 * Reads a list part by part, with each item once. Until a new list is there, the last one stays, also
 * one of another address, so `path` and `list` say which of them is shown.
 */
export function useReadParts<
  T extends { readonly nextCursor: string | null; readonly items: readonly Item[] },
>(path: string, params: URLSearchParams): UseInfiniteQueryResult<InfiniteData<PartOf<T>>> {
  const list = params.toString();
  const query = useInfiniteQuery({
    queryKey: [path, list, "parts"],
    queryFn: async ({ signal, pageParam }): Promise<PartOf<T>> => {
      const asked = new URLSearchParams(params);
      if (pageParam !== null) asked.set("cursor", pageParam);
      const part = await readJson<T>(path, asked, signal);
      return { ...part, path, list };
    },
    initialPageParam: null as string | null,
    getNextPageParam: ({ nextCursor }) => nextCursor,
    placeholderData: lastFrom(null, list),
    select: withoutRepeats<PartOf<T>>,
  });
  return useLast(path, list, query);
}
