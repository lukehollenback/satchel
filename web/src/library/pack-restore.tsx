import { type ReactNode, useRef, useState } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { idOfForm } from "../inbox/notice-forms.ts";
import { RestoreForm } from "../inbox/restore-form.tsx";
import { type OwnSidecar, openRestore, packRestores } from "../inbox/restore-packs.ts";
import { ignoreHeldEnter } from "../keep-enter.ts";

const KEY = "own-sidecar";

/** Restores the pack from its sidecar, also when no notice asks for it (AC-U206). */
export function PackRestore({ pack }: { readonly pack: PackDetailsView }) {
  const { id: packId, name, archives, notices } = pack;
  const toggle = useRef<HTMLButtonElement>(null);
  const [told, setTold] = useState<ReactNode>(null);
  // Not the place of the notices of this page, which would show it as one of them.
  const place = `sidecar ${packId}`;
  const id = idOfForm(place, KEY);
  const restore = packRestores.useOpen(place).get(KEY);
  const isOpen = restore !== undefined;
  const isInNotice = notices.some((item) => item.type === "sidecar-claims");
  const isImported = archives.some(({ state }) => state === "imported");
  if (!isOpen && (isInNotice || !isImported)) return null;
  const item: OwnSidecar = { key: KEY, packs: [{ id: packId, name }] };
  const cancel = (): void => {
    toggle.current?.focus();
    packRestores.close(id);
  };
  return (
    <div className="pack-restore">
      <button
        ref={toggle}
        type="button"
        className="plain"
        aria-expanded={isOpen}
        aria-disabled={restore?.attempt?.isChanging === true}
        onKeyDown={ignoreHeldEnter}
        onClick={isOpen ? cancel : () => openRestore(place, item)}
      >
        {isOpen ? "Cancel" : "Restore from Sidecar"}
      </button>
      {/* Always there, so that a screen reader says what appears in it. */}
      <p role="status">{told}</p>
      {isOpen && (
        <RestoreForm id={id} packs={item.packs} restore={restore} tell={setTold} toggle={toggle} />
      )}
    </div>
  );
}
