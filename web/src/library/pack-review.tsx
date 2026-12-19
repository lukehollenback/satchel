import { type ReactNode, useState } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { LeavingButton } from "../leaving-button.tsx";
import { problemOf, useChange } from "../licenses/use-change.ts";
import { reviewPack, sendBackPack } from "../review.ts";

export interface PackReviewProps {
  readonly pack: PackDetailsView;
  /** The other actions of the head, which come first. */
  readonly children: ReactNode;
}

/** Accepts all of a pack, or offers it to agents again (spec §10, AC-U203). */
export function PackReview({ pack, children }: PackReviewProps) {
  const { id, status, assets, reviewRevision: revision, notices } = pack;
  const [outdated, setOutdated] = useState<string | null>(null);
  const { make, isPending, error } = useChange({
    send: (change: () => Promise<void>) => change(),
    onConflict: setOutdated,
  });
  const change = (send: () => Promise<void>) => (): void => {
    setOutdated(null);
    make(send);
  };
  const isInNotice = notices.some((item) => item.type === "ready-for-review");
  const canMark = assets > 0 && (status === "imported" || (status === "analyzed" && !isInNotice));
  const canSendBack = assets > 0 && (status === "analyzed" || status === "reviewed");
  return (
    <>
      {/* Takes the focus of a button that goes away once it was used. */}
      <div className="pack-acts" tabIndex={-1}>
        {children}
        {(canMark || canSendBack) && (
          <>
            <Place label="Send Back to Agents" isThere={canSendBack}>
              <LeavingButton isWaiting={isPending} onClick={change(() => sendBackPack(id))}>
                Send Back to Agents
              </LeavingButton>
            </Place>
            <Place label="Mark as Reviewed" isThere={canMark}>
              <LeavingButton
                isWaiting={isPending}
                onClick={change(() => reviewPack({ id, revision }))}
              >
                Mark as Reviewed
              </LeavingButton>
            </Place>
          </>
        )}
      </div>
      <p className="no" role="alert">
        {outdated ?? problemOf(error)}
      </p>
    </>
  );
}

interface PlaceProps {
  /** What the button says, which makes its place as wide as it is. */
  readonly label: string;
  readonly isThere: boolean;
  readonly children: ReactNode;
}

/**
 * Stays free while its button is gone, so a second click never meets the other one, however late it
 * comes (AC-U203).
 */
function Place({ label, isThere, children }: PlaceProps) {
  if (isThere) return children;
  return (
    <span className="plain free-place" aria-hidden="true">
      {label}
    </span>
  );
}
