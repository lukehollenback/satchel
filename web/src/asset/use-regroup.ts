import { useQueryClient } from "@tanstack/react-query";

import { ApiError } from "../api.ts";
import { previewsOf } from "../library/preview.tsx";
import { isOutdated, problemOf, useChange } from "../licenses/use-change.ts";
import { keyOfRead } from "../queries.ts";
import { dropEdit } from "../use-edit.ts";
import { noteSending } from "./regroup-draft.ts";
import type { Regrouped } from "./regrouped.tsx";

export interface RegroupSteps<TInput> {
  /** The asset whose form it is. */
  readonly assetId: string;
  /** Sends it, and says what came of it. */
  readonly send: (input: TInput) => Promise<Regrouped>;
  /** The assets that the form shows, which are read again when one of them is gone. */
  readonly shownIds: readonly string[];
  readonly onDone: (done: Regrouped) => void;
}

/**
 * Both are safe to ask for again. A split names the revision from before, and a merge that was done
 * is answered with what it did (AC-U143).
 */
const UNKNOWN =
  "There was no answer, so it may have been done. Try it again, it is not done twice.";

/**
 * Sends a split or a merge once, and keeps the form with the reason when it is refused (AC-U99). What
 * comes of it is noted in the draft, because the form can be another one by then.
 */
export function useRegroup<TInput>({ assetId, send, shownIds, onDone }: RegroupSteps<TInput>) {
  const client = useQueryClient();
  const addressOf = (id: string) => keyOfRead(`/assets/${id}`);
  const { make } = useChange<TInput, Regrouped>({
    send: async (input) => {
      noteSending(assetId, { isSending: true, problem: null });
      try {
        return await send(input);
      } catch (failure) {
        const error = failure as Error;
        if (error instanceof ApiError && error.status === 404) {
          for (const id of shownIds) void client.invalidateQueries({ queryKey: addressOf(id) });
        }
        // No other change is made until the page was read again.
        noteSending(assetId, { isSending: isOutdated(error), problem: problemOf(error) });
        throw error;
      }
    },
    onSent: (done) => {
      // The picture of a model has the same key whatever its files are.
      void client.invalidateQueries({ queryKey: previewsOf(done.asset.id) });
      for (const id of done.goneIds) dropEdit(id);
      onDone(done);
    },
    // Back can lead to one that is gone. It must not look as if it were still there.
    onRead: ({ goneIds }) => {
      for (const id of goneIds) client.removeQueries({ queryKey: addressOf(id) });
    },
    onFailed: (isRefused) => {
      if (!isRefused) noteSending(assetId, { problem: UNKNOWN });
    },
    onConflict: (problem) => noteSending(assetId, { isSending: false, problem }),
  });
  return make;
}
