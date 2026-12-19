import { type RefObject, useId, useLayoutEffect, useRef } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { useRoom } from "../asset/room.ts";
import { BarButton, type BarButtonProps } from "../bar-button.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { formatCount } from "../words.ts";
import { Problem } from "./problem.tsx";

export interface LicenseBarProps {
  readonly license: LicenseDetailsView;
  readonly isEditing: boolean;
  /** Whether a field had the focus when the fields went away. The bar takes it then. */
  readonly hadFocus: RefObject<boolean>;
  readonly chosenCount: number;
  readonly isBusy: boolean;
  /** Whether a confirmation from an earlier look at the page still has no answer. */
  readonly isUnanswered: boolean;
  /** The same for a save. */
  readonly isSaveUnanswered: boolean;
  /** Whether a save could go over something that the person did not read yet (AC-U70). */
  readonly isSaveHeld: boolean;
  readonly hasNews: boolean;
  /** Whether the person neither dismissed the news nor selected a pack since it came. */
  readonly isUndecided: boolean;
  /** What came of the last thing that the person did here. */
  readonly result: string | null;
  readonly problem: string | null;
  readonly onShowNews: () => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/**
 * The next thing to do, which stays in view. "Confirm" is at the left and the buttons for an edit are
 * at the right, which keep their room when they are not there. So a second click on one of them never
 * meets another button (AC-U70).
 */
export function LicenseBar(props: LicenseBarProps) {
  const { license, isEditing, chosenCount, isBusy, isSaveHeld, isUndecided, hasNews } = props;
  const { isSaveUnanswered, hadFocus } = props;
  const { result, problem, onShowNews, onSave, onCancel, onConfirm } = props;
  const id = useId();
  const canConfirm = license.packs.proposed > 0;
  const bar = useRef<HTMLElement>(null);
  const editButtons = useRef<HTMLDivElement>(null);
  // Who saved with the keyboard goes on from here, and not from the top of the page.
  useLayoutEffect(() => {
    const wasAtFields = hadFocus.current;
    hadFocus.current = false;
    if (isEditing) return;
    if (!wasAtFields && !editButtons.current?.contains(document.activeElement)) return;
    // Without anything left to do, the bar is not there any more.
    const isThere = bar.current?.checkVisibility() === true;
    (isThere ? bar.current : document.querySelector("main"))?.focus({ preventScroll: true });
  }, [isEditing, hadFocus]);
  useRoomKept(bar);

  const isNeeded = isEditing || canConfirm || hasNews;
  // While it waits for the result there can be nothing in it, but hidden it would lose the focus.
  const isEmpty = !(isNeeded || isBusy || result !== null || problem !== null);
  const first = isEditing ? firstText(props) : null;
  const isSeen = (text: BarText): boolean => first === null || first === text;
  return (
    <section
      ref={bar}
      className={isEmpty ? "license-bar empty" : "license-bar"}
      aria-label="Save and Confirm"
      tabIndex={-1}
    >
      <div>
        {canConfirm && (
          <ConfirmButton
            isActive={!(isBusy || isEditing || isUndecided || chosenCount === 0)}
            // Without an answer to a save all three wait for the same.
            reasonId={isEditing && isSaveUnanswered ? `${id}edit` : `${id}packs`}
            onClick={onConfirm}
          >
            Confirm for {formatCount(chosenCount, "Pack")}
          </ConfirmButton>
        )}
      </div>
      <div className="bar-texts">
        {hasNews && isSeen("news") && (
          <p>
            There is unread news.
            <button type="button" className="plain" onClick={onShowNews}>
              Show What Changed
            </button>
          </p>
        )}
        {/* The others are still the reasons of their buttons, for who does not see the bar. */}
        <p id={`${id}packs`} className={isSeen("packs") ? "quiet" : "unseen"}>
          {canConfirm && !(isEditing && isSaveUnanswered) && describeConfirmation(props)}
        </p>
        <p id={`${id}edit`} className={isSeen("edit") ? "quiet" : "unseen"}>
          {isEditing && describeSave(props)}
        </p>
        <p role="status" className="ok">
          {result}
        </p>
        <div className={isSeen("problem") ? undefined : "unseen"}>
          <Problem text={problem} />
        </div>
      </div>
      <div ref={editButtons} className={isEditing ? "edit-buttons" : "edit-buttons unused"}>
        <BarButton className="plain" isActive={!isBusy} onClick={onCancel}>
          Cancel
        </BarButton>
        <BarButton
          className="act"
          isActive={!(isBusy || isSaveHeld)}
          reasonId={`${id}edit`}
          onClick={onSave}
        >
          Save
        </BarButton>
      </div>
    </section>
  );
}

/** Keeps as much room below the page as the bar takes, so that it never covers the focus. */
function useRoomKept(bar: RefObject<HTMLElement | null>): void {
  const height = useRoom(bar)?.height ?? 0;
  useLayoutEffect(() => {
    const main = bar.current?.closest("main");
    main?.style.setProperty("--bar-room", `${height}px`);
    const field = document.activeElement;
    if (bar.current === null || !field?.matches("input, textarea")) return;
    // It grew over the field in which the person types.
    const [over, under] = [bar.current.getBoundingClientRect(), field.getBoundingClientRect()];
    const isCovered = under.bottom > over.top && under.top < over.bottom;
    if (isCovered) field.scrollIntoView({ block: "nearest" });
  }, [bar, height]);
}

type BarText = "news" | "packs" | "edit" | "problem";

/** A small window has no room for more than one while the fields are there. */
function firstText(props: LicenseBarProps): BarText {
  if (props.isSaveUnanswered) return "edit";
  if (props.isSaveHeld) return "news";
  if (props.problem !== null) return "problem";
  if (props.license.isCurated) return "edit";
  return props.hasNews ? "news" : "packs";
}

/** It is gone once every pack is confirmed, and the keyboard goes on at the bar. */
function ConfirmButton(props: Omit<BarButtonProps, "className">) {
  const place = useRef<HTMLSpanElement>(null);
  useFocusHandedOn(place);
  return (
    <span ref={place}>
      <BarButton {...props} className="act" />
    </span>
  );
}

const SAVE_UNANSWERED = "The last save is not answered yet.";

function describeSave({ license, isSaveHeld, isSaveUnanswered }: LicenseBarProps): string | null {
  const { isCurated, uses } = license;
  if (isSaveUnanswered) return SAVE_UNANSWERED;
  if (isSaveHeld) return "Dismiss the news before you save.";
  if (!isCurated) return null;
  return uses.length > 0
    ? "Saving makes a local copy, and the packs move to it."
    : "Saving makes a local copy.";
}

function describeConfirmation(props: LicenseBarProps): string | null {
  const { isEditing, chosenCount, isUndecided, isUnanswered, isSaveUnanswered } = props;
  if (isUnanswered) return "The last confirmation is not answered yet.";
  if (isSaveUnanswered) return SAVE_UNANSWERED;
  if (isEditing) return "Save or cancel your changes before you confirm.";
  if (isUndecided) return "Dismiss the news or select a pack before you confirm.";
  return chosenCount === 0 ? "Select the packs to confirm." : null;
}
