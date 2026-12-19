import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, type SubmitEvent, useRef } from "react";

import type { InboxItemView, ReviewedPacksView } from "../../../src/api/contract.ts";
import { ApiError } from "../api.ts";
import { connection } from "../connection.ts";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { Notice, type NoticeSubject } from "../notice.tsx";
import { reviewPacks, type ShownPack } from "../review.ts";
import { formatCount } from "../words.ts";
import { describeProblem, refreshInbox, type Tell, useItemActions } from "./item-actions.tsx";
import { ActionButton } from "./item-frame.tsx";
import { dismissal } from "./item-requests.ts";
import { createNoticeForms, idOfForm, type NoticeForm, type Trying } from "./notice-forms.ts";
import { PackChoices } from "./pack-choices.tsx";

type ReviewItem = Extract<InboxItemView, { readonly type: "ready-for-review" }>;
type Pack = ReviewItem["packs"][number];

interface PackReview extends NoticeForm<ReviewItem> {
  /** The revision of each pack that was selected. One that has another by now counts no more. */
  readonly selected: ReadonlyMap<string, string>;
  /** How many packs are being marked, because the list gets shorter meanwhile. */
  readonly marking: number;
  /** An answer was lost, so some of the packs may be marked already. */
  readonly isLost: boolean;
}

export const packReviews = createNoticeForms<PackReview>();

/** How often the same packs are asked for, when no answer comes. */
const MOST_TRIES = 5;

const LOST = "Satchel cannot be reached, so some packs may be marked as reviewed already.";

export interface ReviewPacksProps {
  readonly item: ReviewItem;
  readonly place: string;
  readonly subject: NoticeSubject | undefined;
  readonly tell: Tell;
}

/** All packs that are ready for review. The list opens in the notice (AC-U183). */
export function ReviewPacks({ item, place, subject, tell }: ReviewPacksProps) {
  const toggle = useRef<HTMLButtonElement>(null);
  const id = idOfForm(place, item.key);
  const review = packReviews.useOpen(place).get(item.key);
  const actions = useItemActions(item, "The review", tell);
  const isOpen = review !== undefined;
  const open = (): void =>
    packReviews.open({
      place,
      item,
      selected: select(new Map(), item.packs, true),
      marking: 0,
      isLost: false,
    });
  const cancel = (): void => {
    if (review?.attempt?.isChanging === true) return;
    toggle.current?.focus();
    packReviews.close(id);
    if (review?.isLost === true) tell("Some packs may be marked as reviewed already.");
  };
  return (
    <Notice
      type={item.type}
      subject={subject}
      fact={
        item.packs.length === 0 && review?.attempt === null
          ? "None of these packs waits for a review any more."
          : formatCount(item.packCount, "Pack")
      }
      problem={actions.problem}
      actions={
        <>
          <button
            ref={toggle}
            type="button"
            className={isOpen ? "plain" : "act"}
            aria-expanded={isOpen}
            aria-disabled={review?.attempt?.isChanging === true}
            onClick={isOpen ? cancel : open}
          >
            {isOpen ? "Cancel" : "Review"}
          </button>
          {!isOpen && <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />}
        </>
      }
      form={
        isOpen && <ReviewForm id={id} item={item} tell={tell} review={review} toggle={toggle} />
      }
    />
  );
}

interface ReviewFormProps extends Pick<ReviewPacksProps, "item" | "tell"> {
  /** Under which the form is kept. */
  readonly id: string;
  readonly review: PackReview;
  /** What gets the focus when the form is closed with the focus in it. */
  readonly toggle: RefObject<HTMLButtonElement | null>;
}

function ReviewForm({ id, item: { packs }, tell, review, toggle }: ReviewFormProps) {
  const { selected, marking, attempt, problem } = review;
  const form = useRef<HTMLFormElement>(null);
  useFocusHandedOn(form, toggle);
  const client = useQueryClient();
  const chosen = packs.filter((pack) => isSelected(selected, pack));
  const isRunning = attempt !== null;

  const mark = (): Promise<void> =>
    packReviews.attempt(id, async (trying) => {
      tell(null);
      packReviews.change(id, { marking: chosen.length, isLost: false });
      let answer: ReviewedPacksView | null;
      try {
        answer = await reviewUntilAnswered(chosen, trying, () =>
          packReviews.change(id, { isLost: true }),
        );
      } catch (error) {
        // Some of the packs may be done. Nothing waits for it, or the error would come late.
        void refreshInbox(client);
        throw error;
      }
      if (answer === null) return;
      packReviews.change(id, { isLost: false });
      const left = answer.outdated.length;
      const done = chosen.length - left;
      // Before the item leaves, so that the focus is on it and goes on from there.
      if (left === 0) packReviews.close(id);
      await refreshInbox(client);
      if (done > 0) {
        tell(`${formatCount(done, "pack")} ${done === 1 ? "was" : "were"} marked as reviewed.`);
      }
      if (left > 0) {
        const verb = left === 1 ? "was" : "were";
        throw new Error(`${formatCount(left, "pack")} changed meanwhile and ${verb} left out.`);
      }
    });
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (chosen.length > 0) void mark();
  };

  return (
    <form ref={form} className="notice-form" onKeyDown={keepEnterFromChoices} onSubmit={submit}>
      <PackChoices
        packs={packs}
        hasLinks
        isLocked={isRunning}
        isSelected={(pack) => isSelected(selected, pack)}
        onSelect={(changed, isChosen) =>
          packReviews.change(id, { selected: select(selected, changed, isChosen) })
        }
        noteOf={(pack) =>
          selected.has(pack.id) &&
          !isSelected(selected, pack) && <span className="quiet">Changed</span>
        }
      />
      <p className="no" role="alert">
        {problem}
      </p>
      <button
        type="submit"
        className="act"
        // A button that is disabled loses the focus, and a changed pack can leave none selected.
        aria-disabled={isRunning || chosen.length === 0}
      >
        {isRunning
          ? `Marking ${formatCount(marking, "Pack")}…`
          : `Mark ${formatCount(chosen.length, "Pack")} as Reviewed`}
      </button>
    </form>
  );
}

const isSelected = (selected: PackReview["selected"], { id, revision }: Pack): boolean =>
  selected.get(id) === revision;

/** The selection with these packs in it as they are now, or without them. */
function select(
  before: PackReview["selected"],
  packs: readonly Pack[],
  isChosen: boolean,
): PackReview["selected"] {
  const selected = new Map(before);
  for (const { id, revision } of packs) {
    if (isChosen) selected.set(id, revision);
    else selected.delete(id);
  }
  return selected;
}

/**
 * Thousands of packs take longer than something between the page and Satchel may wait. Without an
 * answer the same packs are asked for again, which is safe, because those that are done stay as they
 * are (AC-R9, AC-U201). Null when the person closed the form while it waited.
 */
async function reviewUntilAnswered(
  packs: readonly ShownPack[],
  { change, isCancelled }: Trying,
  onLost: () => void,
): Promise<ReviewedPacksView | null> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await change(() => reviewPacks(packs));
    } catch (error) {
      const isLost = error instanceof ApiError && error.code === "offline";
      if (!isLost && tries > 1) {
        const outcome = "so some packs may not be marked";
        throw new Error(describeProblem(error as Error, outcome), { cause: error });
      }
      if (!isLost) throw error;
      onLost();
      if (tries === MOST_TRIES) throw new Error(LOST, { cause: error });
    }
    await untilReachable();
    if (isCancelled()) return null;
  }
}

/** Until Satchel answers something, which the look for news every few seconds finds out. */
async function untilReachable(): Promise<void> {
  if (!connection.get().isOffline) return;
  await new Promise<void>((resolve) => {
    const end = connection.subscribe(() => {
      if (connection.get().isOffline) return;
      end();
      resolve();
    });
  });
}
