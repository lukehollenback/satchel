import { useRef } from "react";

import { useFocusHandedOn } from "./hand-on-focus.ts";
import { useActivity, useChanges } from "./live.ts";

/** What is told about the page as a whole, below the header (AC-U19, AC-U21). */
export function StatusLine() {
  const { isOffline } = useActivity();
  const { hasChanges, show } = useChanges();
  const canShow = hasChanges && !isOffline;
  return (
    <div className="status-line">
      {/* Always there, so that a screen reader says what appears in it. */}
      <p role="status">
        {isOffline && "Satchel cannot be reached."}
        {canShow && "The library changed."}
      </p>
      {canShow && <ShowChanges onShow={show} />}
    </div>
  );
}

/** It goes away when it is used, and also when Satchel cannot be reached any more. */
function ShowChanges({ onShow }: { readonly onShow: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  useFocusHandedOn(button);
  return (
    <button ref={button} type="button" className="plain" onClick={onShow}>
      Show Changes
    </button>
  );
}
