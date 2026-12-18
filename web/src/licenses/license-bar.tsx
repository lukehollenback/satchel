import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { formatCount, formatNumber } from "../words.ts";
import { Problem } from "./problem.tsx";

export interface LicenseBarProps {
  readonly license: LicenseDetailsView;
  /** How many terms have answers or notes that are not saved. */
  readonly editCount: number;
  readonly chosenCount: number;
  readonly isBusy: boolean;
  /** What came of the last thing that the person did here. */
  readonly result: string | null;
  readonly problem: string | null;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly onConfirm: () => void;
}

/**
 * The next thing to do, which stays in view. Terms have to be saved before anything is confirmed,
 * because a confirmation is for the saved ones (AC-U31).
 */
export function LicenseBar(props: LicenseBarProps) {
  const { license, editCount, result, problem } = props;
  const canConfirm = license.packs.proposed > 0;
  const isEmpty = editCount === 0 && !canConfirm && result === null && problem === null;
  return (
    <div className={isEmpty ? "license-bar empty" : "license-bar"}>
      {editCount > 0 ? <SaveTerms {...props} /> : canConfirm && <Confirm {...props} />}
      <p role="status" className="good">
        {result}
      </p>
      <Problem text={problem} />
    </div>
  );
}

function SaveTerms({ license, editCount, isBusy, onSave, onDiscard }: LicenseBarProps) {
  return (
    <>
      <button type="button" className="act" disabled={isBusy} onClick={onSave}>
        Save Terms
      </button>
      <button type="button" className="plain" disabled={isBusy} onClick={onDiscard}>
        Discard Changes
      </button>
      <p className="quiet">
        {editCount === 1 ? "1 answer is" : `${formatNumber(editCount)} answers are`} not saved.
        {license.isCurated &&
          " This license came with Satchel and stays as it is. Saving makes a local copy of it with your answers, and its packs get that one."}
      </p>
    </>
  );
}

function Confirm({ license, chosenCount, isBusy, onConfirm }: LicenseBarProps) {
  return (
    <>
      <button
        type="button"
        className="act"
        disabled={isBusy || chosenCount === 0}
        onClick={onConfirm}
      >
        Confirm for {formatCount(chosenCount, "Pack")}
      </button>
      <p className="quiet">
        {chosenCount === 0 && "Choose the packs to confirm. "}
        {license.hasCopy
          ? "You can still change the answers later."
          : "There is no saved copy. You can confirm now and add it later."}
      </p>
    </>
  );
}
