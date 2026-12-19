import {
  type InfiniteData,
  keepPreviousData,
  QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";

import { readJson } from "./api.ts";
import { noteReads } from "./live.ts";

declare module "@tanstack/react-query" {
  interface Register {
    queryMeta: {
      /** Follows the library at once, as a number does. Everything else waits for "Show Changes". */
      readonly isLive?: boolean;
      /** The same for ever under its key, so a change of the library does not make it old. */
      readonly isFixed?: boolean;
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

export interface ReadOptions {
  readonly isLive?: boolean;
  /** Goes on showing the answer to the last question until there is one to the new question. */
  readonly keepsLast?: boolean;
}

/** Under which the answer of an address is kept. */
export const keyOfRead = (path: string, params = new URLSearchParams()) =>
  [path, params.toString()] as const;

/** Reads one address of the API. `T` is the answer that the contract has for it. */
export function useRead<T>(
  path: string,
  params: URLSearchParams = new URLSearchParams(),
  { isLive = false, keepsLast = false }: ReadOptions = {},
): UseQueryResult<T> {
  return useQuery({
    queryKey: keyOfRead(path, params),
    queryFn: ({ signal }) => readJson<T>(path, params, signal),
    meta: { isLive },
    ...(keepsLast ? { placeholderData: keepPreviousData } : {}),
  });
}

/** A part of a list, with what tells which list it belongs to. */
export type PartOf<T> = T & {
  /** The parameters that the list was asked for with. */
  readonly list: string;
};

/**
 * Reads a list part by part. Until a new list is there, the last one stays, so `list` says which of
 * them is shown.
 */
export function useReadParts<T extends { readonly nextCursor: string | null }>(
  path: string,
  params: URLSearchParams,
): UseInfiniteQueryResult<InfiniteData<PartOf<T>>> {
  const list = params.toString();
  return useInfiniteQuery({
    queryKey: [path, list, "parts"],
    queryFn: async ({ signal, pageParam }): Promise<PartOf<T>> => {
      const asked = new URLSearchParams(params);
      if (pageParam !== null) asked.set("cursor", pageParam);
      const part = await readJson<T>(path, asked, signal);
      return { ...part, list };
    },
    initialPageParam: null as string | null,
    getNextPageParam: ({ nextCursor }) => nextCursor,
    placeholderData: keepPreviousData,
  });
}
