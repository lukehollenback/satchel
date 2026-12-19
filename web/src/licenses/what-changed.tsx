import { type RefObject, useEffect } from "react";

import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { formatNumber } from "../words.ts";
import type { Change } from "./license-changes.ts";

const MAX_NAMED = 3;

export interface WhatChangedProps {
  /** Takes the focus when a person should read it. */
  readonly box: RefObject<HTMLElement | null>;
  /** Why the last change was refused, when that was because the page was out of date. */
  readonly refusal: string | null;
  readonly changes: readonly Change[];
  readonly onDismiss: () => void;
}

/** What is not as the person knew it, until they have seen it (AC-L18, AC-U32). */
export function WhatChanged(props: WhatChangedProps) {
  const isShown = props.refusal !== null || props.changes.length > 0;
  return <div role="status">{isShown && <News {...props} />}</div>;
}

function News({ box, refusal, changes, onDismiss }: WhatChangedProps) {
  useFocusHandedOn(box);
  // After a refusal a person has to look here first. News that comes by itself moves nothing.
  useEffect(() => {
    if (refusal !== null && !isElsewhere()) box.current?.focus();
  }, [box, refusal]);
  return (
    <section
      ref={box}
      className="glass card what-changed"
      aria-labelledby="what-changed"
      tabIndex={-1}
    >
      <div className="what-changed-head">
        <span className="tile info">
          <Glyph name="info" />
        </span>
        <h2 id="what-changed">What Changed</h2>
        <button type="button" className="plain" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {refusal !== null && <p>{refusal}</p>}
      {changes.length > 0 && (
        <dl className="rows">
          {changes.map(({ glyph, label, value, packs = [] }) => (
            <div key={label} className="kv">
              <dt>
                <Glyph name={glyph} />
                {label}
              </dt>
              <dd>{value === undefined ? <PackNames names={packs} /> : <bdi>{value}</bdi>}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** Whether a person has gone on from what was refused, and so stays where they are (AC-U130). */
function isElsewhere(): boolean {
  const focused = document.activeElement;
  if (focused === null || focused.matches("body, main")) return false;
  return focused.closest('.license-bar, form[aria-label="License"]') === null;
}

function PackNames({ names }: { readonly names: readonly string[] }) {
  const more = names.length - MAX_NAMED;
  return (
    <>
      {names.slice(0, MAX_NAMED).map((name, index) => (
        // Two packs can have the same name, and the list is never changed in place.
        // biome-ignore lint/suspicious/noArrayIndexKey: The place is all that tells them apart.
        <span key={index}>
          {index > 0 && ", "}
          <bdi>{name}</bdi>
        </span>
      ))}
      {more > 0 && `, ${formatNumber(more)} More`}
    </>
  );
}
