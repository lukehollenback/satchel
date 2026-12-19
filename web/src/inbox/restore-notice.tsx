import { useRef } from "react";

import { ignoreHeldEnter } from "../keep-enter.ts";
import { Notice, type NoticeSubject } from "../notice.tsx";
import { formatCount } from "../words.ts";
import { type Tell, useItemActions } from "./item-actions.tsx";
import { ActionButton } from "./item-frame.tsx";
import { dismissal } from "./item-requests.ts";
import { idOfForm } from "./notice-forms.ts";
import { RestoreForm } from "./restore-form.tsx";
import { type ClaimsItem, openRestore, packRestores } from "./restore-packs.ts";

export interface RestoreNoticeProps {
  readonly item: ClaimsItem;
  readonly place: string;
  readonly subject: NoticeSubject | undefined;
  /** Whether it is in the panel of a pack or an asset, where it is about that pack alone. */
  readonly isHere: boolean;
  readonly tell: Tell;
}

/** Packs whose sidecars claim what only a person can say. The restore opens in the notice. */
export function RestoreNotice({ item, place, subject, isHere, tell }: RestoreNoticeProps) {
  const toggle = useRef<HTMLButtonElement>(null);
  const id = idOfForm(place, item.key);
  const restore = packRestores.useOpen(place).get(item.key);
  const actions = useItemActions(item, "The notice", tell);
  const isOpen = restore !== undefined;
  const isSettled = item.packs.length === 0;
  const cancel = (): void => {
    toggle.current?.focus();
    packRestores.close(id);
  };
  return (
    <Notice
      type={item.type}
      subject={subject}
      fact={
        isSettled
          ? "None of these packs waits for a restore any more."
          : isHere
            ? undefined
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
            aria-disabled={restore?.attempt?.isChanging === true}
            onKeyDown={ignoreHeldEnter}
            onClick={isOpen ? cancel : () => openRestore(place, item)}
          >
            {isOpen ? "Cancel" : "Restore"}
          </button>
          {/* On the page of one pack, nobody expects to dismiss it for the others too. */}
          {!isOpen && (!isHere || item.packCount === 1) && (
            <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
          )}
        </>
      }
      form={
        isOpen && (
          <RestoreForm id={id} packs={item.packs} restore={restore} tell={tell} toggle={toggle} />
        )
      }
    />
  );
}
