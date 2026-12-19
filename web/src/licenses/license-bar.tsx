import { type ReactNode, useId, useLayoutEffect, useRef } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { formatCount, formatNumber } from "../words.ts";
import { Problem } from "./problem.tsx";

export interface LicenseBarProps {
  readonly license: LicenseDetailsView;
  /** How many terms have answers or notes that are not saved. */
  readonly editCount: number;
  readonly chosenCount: number;
  readonly isBusy: boolean;
  /** Whether a confirmation from an earlier look at the page still has no answer. */
  readonly isUnanswered: boolean;
  /** Whether a save could go over terms that the person did not read yet (AC-U70). */
  readonly isSaveHeld: boolean;
  readonly hasNews: boolean;
  /** Whether the person neither dismissed the news nor selected a pack since it came. */
  readonly isUndecided: boolean;
  /** What came of the last thing that the person did here. */
  readonly result: string | null;
  readonly problem: string | null;
  readonly onShowNews: () => void;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onConfirm: () => void;
}

/**
 * The next thing to do, which stays in view. "Confirm" is at the left and the buttons for the terms
 * are at the right, which keep their room when they are not there. So a second click on one of them
 * never meets another button (AC-U70).
 */
export function LicenseBar(props: LicenseBarProps) {
  const { license, editCount, chosenCount, isBusy, isSaveHeld, isUndecided, hasNews } = props;
  const { result, problem, onShowNews, onSave, onDiscard, onConfirm } = props;
  const id = useId();
  const canConfirm = license.packs.proposed > 0;
  const hasEdits = editCount > 0;
  const bar = useRef<HTMLElement>(null);
  const termButtons = useRef<HTMLDivElement>(null);
  // Who saved with the keyboard goes on from here, and not from the top of the page.
  useLayoutEffect(() => {
    if (!hasEdits && termButtons.current?.contains(document.activeElement)) bar.current?.focus();
  }, [hasEdits]);

  const isEmpty = !(hasEdits || canConfirm || hasNews || result !== null || problem !== null);
  return (
    <section
      ref={bar}
      className={isEmpty ? "license-bar empty" : "license-bar"}
      aria-label="Save and Confirm"
      tabIndex={-1}
    >
      <div className="bar-texts">
        {hasNews && (
          <p>
            <span className="warn">There is unread news about this license.</span>{" "}
            <button type="button" className="plain" onClick={onShowNews}>
              Show What Changed
            </button>
          </p>
        )}
        <p id={`${id}terms`} className="quiet">
          {hasEdits && describeEdits(props)}
        </p>
        <p id={`${id}packs`} className="quiet">
          {canConfirm && describeConfirmation(props)}
        </p>
        <p role="status" className="good">
          {result}
        </p>
        <Problem text={problem} />
      </div>
      <div>
        {canConfirm && (
          <BarButton
            className="act"
            isActive={!(isBusy || hasEdits || isUndecided || chosenCount === 0)}
            reasonId={`${id}packs`}
            onClick={onConfirm}
          >
            Confirm for {formatCount(chosenCount, "Pack")}
          </BarButton>
        )}
      </div>
      <div ref={termButtons} className={hasEdits ? "term-buttons" : "term-buttons unused"}>
        <BarButton
          className="act"
          isActive={!(isBusy || isSaveHeld)}
          reasonId={`${id}terms`}
          onClick={onSave}
        >
          Save Terms
        </BarButton>
        <BarButton className="plain" isActive={!isBusy} reasonId={`${id}terms`} onClick={onDiscard}>
          Discard Changes
        </BarButton>
      </div>
    </section>
  );
}

interface BarButtonProps {
  readonly className: string;
  readonly isActive: boolean;
  /** The text that says why it is not. */
  readonly reasonId: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

/** Can be reached when it is inactive too, so that the reason is read out and the focus stays. */
function BarButton({ className, isActive, reasonId, onClick, children }: BarButtonProps) {
  return (
    <button
      type="button"
      className={className}
      aria-disabled={!isActive}
      aria-describedby={reasonId}
      onClick={({ detail }) => {
        // The second click of a double-click may have begun on the link that opened the page.
        const isFirst = detail <= 1;
        if (isActive && isFirst) onClick();
      }}
    >
      {children}
    </button>
  );
}

function describeEdits({ license, editCount, isSaveHeld }: LicenseBarProps): string {
  const { isCurated, packs, uses } = license;
  const count = editCount === 1 ? "1 answer is" : `${formatNumber(editCount)} answers are`;
  const result = uses.length > 0 ? ", and its packs get that one" : "";
  return [
    `${count} not saved.`,
    ...(packs.proposed > 0 ? ["Save or discard what you changed before you confirm."] : []),
    ...(isSaveHeld ? ["Dismiss the news before you save."] : []),
    ...(isCurated
      ? [
          `This license came with Satchel and stays as it is. Saving makes a local copy of it with your answers${result}.`,
        ]
      : []),
  ].join(" ");
}

function describeConfirmation(props: LicenseBarProps): string | null {
  const { license, editCount, chosenCount, isUndecided, isUnanswered } = props;
  if (isUnanswered) return "Your last confirmation is not answered yet.";
  if (editCount > 0) return null;
  if (isUndecided) return "Read it or select a pack before you confirm.";
  if (chosenCount === 0) return "Select the packs to confirm.";
  return license.hasCopy
    ? "You can still change the answers later."
    : "There is no saved copy. You can confirm now and add it later.";
}
