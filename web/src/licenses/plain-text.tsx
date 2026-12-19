import { markDirections } from "./direction-marks.ts";

export interface PlainTextProps {
  readonly label: string;
  readonly text: string;
}

/** A whole text from outside as it was written, and never as a page (AC-L15, AC-U74). */
export function PlainText({ label, text }: PlainTextProps) {
  const marked = markDirections(text);
  return (
    <>
      {marked !== text && (
        <p className="warn">
          This text has characters that change its direction. They are written as codes, such as
          [U+202E].
        </p>
      )}
      {/* It scrolls, so the keyboard has to reach it. */}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: See above. */}
      <div className="plain-text" role="document" aria-label={label} tabIndex={0} dir="auto">
        {marked}
      </div>
    </>
  );
}
