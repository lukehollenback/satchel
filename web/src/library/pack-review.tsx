import type { ReactNode } from "react";
import { useState } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { LeavingButton } from "../leaving-button.tsx";
import { problemOf, useChange } from "../licenses/use-change.ts";
import { reviewPack, sendBackPack } from "../review.ts";
import { STATUS_LABELS } from "../words.ts";

interface PackReviewProps {
  readonly pack: PackDetailsView;
  /** Nothing is accepted while somebody changes it. */
  readonly isEditing: boolean;
  /** The other actions of the head, which come first. */
  readonly children: ReactNode;
}

/** Accepts all of a pack as the page shows it (spec §10, AC-U203). */
export function PackReview({ pack, isEditing, children }: PackReviewProps) {
  const { id, status, assets, reviewRevision: revision, notices } = pack;
  const { make, isPending, problem } = useReviewChange(() => reviewPack({ id, revision }));
  const isInNotice = notices.some((item) => item.type === "ready-for-review");
  const isWaiting = status === "imported" || (status === "analyzed" && !isInNotice);
  return (
    <>
      {/* Takes the focus of a button that goes away once it was used. */}
      <div className="pack-acts" tabIndex={-1}>
        {children}
        {assets > 0 && isWaiting && !isEditing && (
          <LeavingButton isWaiting={isPending} onClick={make}>
            Mark as Reviewed
          </LeavingButton>
        )}
      </div>
      <p className="no" role="alert">
        {problem}
      </p>
    </>
  );
}

/** How far the review is, and what offers the pack to agents again (spec §10, AC-U203). */
export function ReviewState({ pack }: Pick<PackReviewProps, "pack">) {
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
