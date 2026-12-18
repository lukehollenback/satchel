import { type RefObject, useEffect } from "react";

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
export function WhatChanged({ box, refusal, changes, onDismiss }: WhatChangedProps) {
  // After a refusal a person has to look here first. News that comes by itself moves nothing.
  useEffect(() => {
    if (refusal !== null) box.current?.focus();
  }, [box, refusal]);
  return (
    <div role="status">
      {(refusal !== null || changes.length > 0) && (
        <section ref={box} className="what-changed" aria-labelledby="what-changed" tabIndex={-1}>
          <h2 id="what-changed">What Changed</h2>
          {refusal !== null && (
            <p>{refusal} What you chose and typed is still on this page, as far as it applies.</p>
          )}
          {changes.length > 0 && (
            <ul>
              {changes.map(({ text, packs = [] }) => (
                <li key={text}>
                  {text} <PackNames names={packs} />
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="plain" onClick={onDismiss}>
            Dismiss
          </button>
        </section>
      )}
    </div>
  );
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
      {more > 0 && ` and ${formatNumber(more)} more`}
    </>
  );
}
