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
      {canShow && (
        <button type="button" className="plain" onClick={show}>
          Show Changes
        </button>
      )}
    </div>
  );
}
