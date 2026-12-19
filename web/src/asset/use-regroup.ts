import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { ApiError } from "../api.ts";
import { previewsOf } from "../library/preview.tsx";
import { problemOf, useChange } from "../licenses/use-change.ts";
import { keyOfRead } from "../queries.ts";
import type { Regrouped } from "./regrouped.tsx";

export interface RegroupSteps<TInput> {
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

/** Sends a split or a merge once, and keeps the form with the reason when it is refused (AC-U99). */
export function useRegroup<TInput>({ send, shownIds, onDone }: RegroupSteps<TInput>) {
  const client = useQueryClient();
  const [conflict, setConflict] = useState<string | null>(null);
  const [isUnknown, setIsUnknown] = useState(false);
  const addressOf = (id: string) => keyOfRead(`/assets/${id}`);
  const { make, isPending, error } = useChange<TInput, Regrouped>({
    send: async (input) => {
      setConflict(null);
      setIsUnknown(false);
      try {
        return await send(input);
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 404) {
          for (const id of shownIds) void client.invalidateQueries({ queryKey: addressOf(id) });
        }
        throw failure;
      }
    },
    onSent: (done) => {
      // The picture of a model has the same key whatever its files are.
      void client.invalidateQueries({ queryKey: previewsOf(done.asset.id) });
      onDone(done);
    },
    // Back can lead to one that is gone. It must not look as if it were still there.
    onRead: ({ goneIds }) => {
      for (const id of goneIds) client.removeQueries({ queryKey: addressOf(id) });
    },
    onFailed: (isRefused) => setIsUnknown(!isRefused),
    onConflict: setConflict,
  });
  return { make, isPending, problem: isUnknown ? UNKNOWN : (conflict ?? problemOf(error)) };
}
