import { useState } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { LeavingButton } from "../leaving-button.tsx";
import { problemOf, useChange } from "../licenses/use-change.ts";
import { reviewPack, sendBackPack } from "../review.ts";
import { STATUS_LABELS } from "../words.ts";

interface PackReviewProps {
  readonly pack: PackDetailsView;
}

/** Accepts all of a pack as the panel shows it (spec §10, AC-U203). */
export function PackReview({ pack }: PackReviewProps) {
  const { id, status, assets, reviewRevision: revision, notices } = pack;
  const { make, isPending, problem } = useReviewChange(() => reviewPack({ id, revision }));
  const isInNotice = notices.some((item) => item.type === "ready-for-review");
  const isWaiting = status === "imported" || (status === "analyzed" && !isInNotice);
  const isOffered = assets > 0 && isWaiting;
  const [wasOffered, setWasOffered] = useState(isOffered);
  if (isOffered && !wasOffered) setWasOffered(true);
  return (
    <>
      {/* Takes the focus of a button that goes away once it was used. */}
      <div tabIndex={-1}>
        {isOffered ? (
          <LeavingButton isWaiting={isPending} onClick={make}>
            Mark as Reviewed
          </LeavingButton>
        ) : (
          // Its room stays, so that a second click there meets nothing else.
          wasOffered && <span className="plain unused">Mark as Reviewed</span>
        )}
      </div>
      <p className="no" role="alert">
        {problem}
      </p>
    </>
  );
}

/** How far the review is, and what offers the pack to agents again (spec §10, AC-U203). */
export function ReviewState({ pack }: PackReviewProps) {
  const { id, status, assets } = pack;
  const { make, isPending, problem } = useReviewChange(() => sendBackPack(id));
  if (assets === 0 || status === "ignored") return null;
  return (
    <section tabIndex={-1}>
      <h2>Review</h2>
      <div className="facts">
        <span>{STATUS_LABELS[status]}</span>
        {status !== "imported" && (
          <LeavingButton isWaiting={isPending} onClick={make}>
            Send Back to Agents
          </LeavingButton>
        )}
      </div>
      <p className="no" role="alert">
        {problem}
      </p>
    </section>
  );
}

function useReviewChange(send: () => Promise<void>) {
  const [outdated, setOutdated] = useState<string | null>(null);
  const { make, isPending, error } = useChange<void, void>({ send, onConflict: setOutdated });
  return {
    make: (): void => {
      setOutdated(null);
      make();
    },
    isPending,
    problem: outdated ?? problemOf(error),
  };
}
