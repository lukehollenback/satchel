import { type UseMutationResult, useMutation, useQueryClient } from "@tanstack/react-query";

import { ApiError } from "../api.ts";
import { refreshAfterChange } from "../live.ts";

export interface ChangeSteps<TInput, TResult> {
  readonly send: (input: TInput) => Promise<TResult>;
  /** Comes before the page reads the new state. */
  readonly onSent?: (result: TResult, input: TInput) => void;
  /** Comes when the page shows the new state. */
  readonly onShown?: (result: TResult, input: TInput) => void;
  /** The page was out of date, and shows the new state by now. The message is the server's. */
  readonly onConflict?: (message: string) => void;
}

/**
 * Sends one change and then reads again what is on the page, also when the change was refused
 * because the page was out of date (AC-U32). It is never sent a second time by itself.
 */
export function useChange<TInput, TResult>({
  send,
  onSent,
  onShown,
  onConflict,
}: ChangeSteps<TInput, TResult>): UseMutationResult<TResult, Error, TInput> {
  const client = useQueryClient();
  const refresh = async (): Promise<void> => {
    try {
      await refreshAfterChange(client);
    } catch (error) {
      // The change itself was answered. That the server is gone now is told for the whole page,
      // which offers the new state once it is back.
      if (!(error instanceof ApiError)) throw error;
    }
  };
  return useMutation({
    mutationFn: send,
    onSuccess: async (result, input) => {
      onSent?.(result, input);
      await refresh();
      onShown?.(result, input);
    },
    onError: async (error) => {
      if (!isConflict(error)) return;
      await refresh();
      onConflict?.(error.message);
    },
  });
}

function isConflict(error: Error): boolean {
  return error instanceof ApiError && error.code === "conflict";
}

/** Why a change was not made, or null. A conflict is told by the page that shows the new state. */
export function problemOf(error: Error | null): string | null {
  if (error === null || isConflict(error)) return null;
  if (error instanceof ApiError && error.code === "login_required") {
    return "Your session had ended, so nothing was sent. Try it again.";
  }
  return error.message;
}
