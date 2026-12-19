import { notifyManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

import { ApiError } from "../api.ts";
import { refreshAfterChange } from "../live.ts";

export interface ChangeSteps<TInput, TResult> {
  readonly send: (input: TInput) => Promise<TResult>;
  /** Comes before the page reads the new state. */
  readonly onSent?: (result: TResult, input: TInput) => void;
  /** Comes when the new state was read and is on the page, or could not be read. */
  readonly onRead?: (result: TResult, input: TInput, isRead: boolean) => void;
  /**
   * Comes at once when it failed. `isRefused` says that the server answered, so nothing was done.
   * Without an answer, nobody knows.
   */
  readonly onFailed?: (isRefused: boolean, error: Error, input: TInput) => void;
  /** The page was out of date, and shows the new state by now. The message is the server's. */
  readonly onConflict?: (message: string) => void;
}

export interface Change<TInput> {
  /** Does nothing while the last one is under way. */
  readonly make: (input: TInput) => void;
  readonly isPending: boolean;
  readonly error: Error | null;
  readonly reset: () => void;
}

/**
 * Sends one change and then reads again what is on the page, also when the change was refused
 * because the page was out of date (AC-U32). It is never sent a second time by itself.
 */
export function useChange<TInput, TResult>({
  send,
  onSent,
  onRead,
  onFailed,
  onConflict,
}: ChangeSteps<TInput, TResult>): Change<TInput> {
  const client = useQueryClient();
  // Known at once, while the next render is still to come.
  const isSending = useRef(false);
  const refresh = async (): Promise<boolean> => {
    try {
      await refreshAfterChange(client);
      // What was read goes to the page through the same queue, so it is there after this.
      await new Promise<void>((done) => notifyManager.schedule(done));
      return true;
    } catch (error) {
      // The change itself was answered. That the server is gone now is told for the whole page,
      // which offers the new state once it is back.
      if (!(error instanceof ApiError)) throw error;
      return false;
    }
  };
  const { mutate, isPending, error, reset } = useMutation({
    mutationFn: send,
    onSuccess: async (result, input) => {
      onSent?.(result, input);
      const isRead = await refresh();
      onRead?.(result, input, isRead);
    },
    onError: async (error, input) => {
      onFailed?.(isRefusal(error), error, input);
      if (!isOutdated(error)) return;
      await refresh();
      onConflict?.(error.message);
    },
    onSettled: () => {
      isSending.current = false;
    },
  });
  return {
    make: (input) => {
      if (isSending.current) return;
      isSending.current = true;
      mutate(input);
    },
    isPending,
    error,
    reset,
  };
}

/** Something that broke in the server or in front of it may have broken after the change. */
function isRefusal(error: Error): boolean {
  return error instanceof ApiError && error.status >= 400 && error.status < 500;
}

function isConflict(error: Error): error is ApiError {
  return error instanceof ApiError && error.code === "conflict";
}

/**
 * The page showed an older state. It is read again before `onConflict`, and until then no change is
 * made. That a name is taken is a conflict too, but says nothing about the state that the page shows.
 */
export function isOutdated(error: Error): error is ApiError {
  return isConflict(error) && error.taken === undefined;
}

/** Why a change was not made, or null. A conflict is told by the page that shows the new state. */
export function problemOf(error: Error | null): string | null {
  if (error === null || isConflict(error)) return null;
  if (error instanceof ApiError && error.code === "login_required") {
    return "Your session had ended, so nothing was sent. Try it again.";
  }
  return error.message;
}
