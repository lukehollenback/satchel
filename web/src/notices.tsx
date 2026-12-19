import { useRef } from "react";

import { useFocusHandedOn } from "./hand-on-focus.ts";
import { useActivity, useChanges } from "./live.ts";

/** What is told about the page as a whole, in the place below the header. */
export function Notices() {
  const { isOffline } = useActivity();
  const { hasChanges, show } = useChanges();
  const canShow = hasChanges && !isOffline;
  return (
    <div className="notices">
      {/* Always there, so that a screen reader says what appears in it. */}
      <p role="status">
        {isOffline && "Satchel cannot be reached. This page tries again by itself."}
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
