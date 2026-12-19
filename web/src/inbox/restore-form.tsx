import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, type RefObject, type SubmitEvent, useRef } from "react";

import { MAX_RESTORED_PACKS } from "../../../src/rules/restores.ts";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { formatCount } from "../words.ts";
import { refreshInbox, type Tell } from "./item-actions.tsx";
import { Name } from "./item-frame.tsx";
import { PackChoices } from "./pack-choices.tsx";
import {
  canRestore,
  type PackRestore,
  packRestores,
  selectPacks,
  sendRestore,
  showChangesOf,
  shownFor,
} from "./restore-packs.ts";
import { RestorePreview } from "./restore-preview.tsx";

export interface RestoreFormProps {
  /** Under which the form is kept. */
  readonly id: string;
  /** Those that can be restored now. */
  readonly packs: PackRestore["item"]["packs"];
  readonly restore: PackRestore;
  readonly tell: Tell;
  /** What gets the focus when the form is closed with the focus in it. */
  readonly toggle: RefObject<HTMLButtonElement | null>;
}

/** Restores packs from their sidecars, only as it was shown before (spec §6.4, AC-U184). */
export function RestoreForm({ id, packs, restore, tell, toggle }: RestoreFormProps) {
  const { selected, changed, attempt, problem } = restore;
  const form = useRef<HTMLFormElement>(null);
  useFocusHandedOn(form, toggle);
  const result = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const chosen = packs.filter((pack) => selected.has(pack.id));
  const shown = shownFor(restore, chosen);
  const restorable = shown?.filter(canRestore) ?? [];
  const personal = restorable.reduce((sum, pack) => sum + pack.personal, 0);
  const isRestoring = attempt?.isChanging === true;
  const isLooking = attempt !== null && !isRestoring && shown === null;

  const send = (): Promise<void> =>
    packRestores.attempt(id, async ({ change }) => {
      tell(null);
      const answer = await change(() => sendRestore(restorable)).catch((error: unknown) => {
        // Whatever came of it, the packs may be others by now than those that were shown.
        packRestores.change(id, { shown: null });
        void refreshInbox(client);
        throw error;
      });
      const left = new Set(answer.changed.map((pack) => pack.packId));
      if (left.size > 0) packRestores.change(id, { selected: left, changed: left, shown: null });
      else packRestores.close(id);
      await refreshInbox(client);
      if (answer.queued > 0) tell(describeQueued(restorable.filter((p) => !left.has(p.packId))));
      if (left.size > 0) {
        const packsLeft = formatCount(left.size, "pack");
        throw new Error(`${packsLeft} changed meanwhile, so nothing was done there.`);
      }
    });
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (chosen.length === 0) return;
    void (shown === null ? showChangesOf(id, chosen) : send());
  };

  return (
    <form
      ref={form}
      className="notice-form"
      onKeyDown={keepEnterFromChoices}
      onSubmit={submit}
      aria-busy={attempt !== null}
    >
      {packs.length > 1 && (
        <PackChoices
          packs={packs}
          hasLinks
          most={MAX_RESTORED_PACKS}
          isLocked={isRestoring}
          isSelected={(pack) => selected.has(pack.id)}
          onSelect={(some, isSelected) => selectPacks(id, restore, some, isSelected)}
          noteOf={(pack) => changed.has(pack.id) && <span className="quiet">Changed</span>}
        />
      )}
      {/* Takes the focus of a button that goes away, and never gives it to the next one. */}
      <div ref={result} className="restore-shown" tabIndex={-1}>
        {shown !== null && <RestorePreview packs={shown} hasNames={packs.length > 1} />}
        <p className="no" role="alert">
          {problem}
        </p>
      </div>
      {shown === null ? (
        <SubmitButton key="show" next={result} isDisabled={isLooking || chosen.length === 0}>
          {isLooking ? "Looking for Changes…" : "Show What Changes"}
        </SubmitButton>
      ) : (
        restorable.length > 0 && (
          <div className="restore-end">
            {personal > 0 && <p>{describePersonal(personal)}</p>}
            <SubmitButton key="restore" next={result} isDisabled={attempt !== null}>
              Restore {formatCount(restorable.length, "Pack")}
            </SubmitButton>
          </div>
        )
      )}
    </form>
  );
}

interface SubmitButtonProps {
  /** What gets the focus when the button goes away with it. */
  readonly next: RefObject<HTMLElement | null>;
  readonly isDisabled: boolean;
  readonly children: ReactNode;
}

function SubmitButton({ next, isDisabled, children }: SubmitButtonProps) {
  const button = useRef<HTMLButtonElement>(null);
  useFocusHandedOn(button, next);
  return (
    <button ref={button} type="submit" className="act" aria-disabled={isDisabled}>
      {children}
    </button>
  );
}

function describeQueued(packs: readonly { readonly packName: string }[]) {
  const [first] = packs;
  return first !== undefined && packs.length === 1 ? (
    <>
      <Name>{first.packName}</Name> will be restored.
    </>
  ) : (
    `${formatCount(packs.length, "pack")} will be restored.`
  );
}

const describePersonal = (count: number): string =>
  count === 1
    ? "1 value that a person set or accepted is replaced."
    : `${formatCount(count, "value")} that a person set or accepted are replaced.`;
