import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import type { ReactNode } from "react";

import type { Inbox, InboxItemView } from "../../../src/api/contract.ts";
import { ApiError, readJson } from "../api.ts";
import { refreshAfterChange } from "../live.ts";

/** Says one thing about the page as a whole. It outlives the item that it is about. */
export type Tell = (text: ReactNode) => void;

export interface ItemAction {
  readonly send: () => Promise<void>;
  /** What is said afterwards, behind the name of the item. */
  readonly done: string;
}

export interface ItemActions {
  readonly act: (action: ItemAction) => void;
  readonly isPending: boolean;
  /** Why the last action was refused, for the item that stays. */
  readonly problem: string | null;
}

/** Does what a person decides about an item, and says what came of it (spec §11.1, AC-U39). */
export function useItemActions(
  item: Pick<InboxItemView, "key">,
  subject: ReactNode,
  tell: Tell,
): ItemActions {
  const client = useQueryClient();
  const { mutate, isPending, error } = useMutation({
    mutationFn: async ({ send, done }: ItemAction) => {
      tell(null);
      const isDone = await sendUnlessOutdated(send);
      const outcome = isDone ? done : await describeOutdated(item.key);
      await refreshInbox(client);
      tell(
        <>
          {subject} {outcome}
        </>,
      );
    },
  });
  return {
    act: (action) => {
      if (!isPending) mutate(action);
    },
    isPending,
    problem: error === null ? null : describeProblem(error),
  };
}

/** False when the item is settled or something else by now, and so nothing was done. */
async function sendUnlessOutdated(send: () => Promise<void>): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (error) {
    if (error instanceof ApiError && (error.status === 409 || error.status === 404)) return false;
    throw error;
  }
}

async function describeOutdated(key: string): Promise<string> {
  return (await readItem(key)) === undefined
    ? "was settled elsewhere meanwhile, so nothing was done."
    : "changed meanwhile, so nothing was done. Look at it again.";
}

/** The item as it is now, and not as the page shows it. */
export async function readItem(key: string): Promise<InboxItemView | undefined> {
  const { items } = await readJson<Inbox>("/inbox");
  return items.find((item) => item.key === key);
}

/** The change is made already, so it must not look as if it failed when reading does. */
export async function refreshInbox(client: QueryClient): Promise<void> {
  try {
    await refreshAfterChange(client);
  } catch (error) {
    // The page says that Satchel is gone or asks for the password, and then reads all of it again.
    if (!(error instanceof ApiError)) throw error;
  }
}

export function describeProblem(error: Error): string {
  const hasNoSession = error instanceof ApiError && error.code === "login_required";
  return hasNoSession
    ? "Your session had ended, so nothing was done. Log in and try it again."
    : error.message;
}
