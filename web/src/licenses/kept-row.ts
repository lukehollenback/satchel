import { type RefObject, useLayoutEffect, useRef } from "react";

import { mainOf, spanInView } from "../library/view.ts";

/** What the page has with its fields and without them. The line of a term is another element then. */
const LASTING = "h1, h2, .term-name > [id^='term-']";
/** The line that has the name of a term with its answer. */
const LINE = ":is(.terms, .rules) > li";

interface KeptRow {
  readonly element: Element;
  readonly top: number;
}

/**
 * The term whose field has the focus, or else the first heading or term that can be seen whole. A
 * line that the bars cut does not count, also when its name is in view, because the one below it
 * would move by what its fields take more.
 */
function rowInView(main: HTMLElement): KeptRow | null {
  const rows = [...main.querySelectorAll(LASTING)];
  const whole = rows.filter((row) => spanInView(row.closest(LINE) ?? row).top <= 0);
  const focused = document.activeElement?.closest(LINE);
  const element = whole.find((row) => focused?.contains(row)) ?? whole[0];
  return element === undefined ? null : { element, top: element.getBoundingClientRect().top };
}

/**
 * Keeps what a person looks at where it is when the fields go away, which take more room than the
 * texts (AC-U194). On the page of a license and of a policy. `inside` is something in the page.
 */
export function useKeptRow(inside: RefObject<HTMLElement | null>, isEditing: boolean): void {
  const wasEditing = useRef(isEditing);
  const kept = useRef<KeptRow | null>(null);
  if (wasEditing.current && !isEditing && inside.current !== null) {
    // The fields are still in the page now, and no effect comes before they are taken out.
    kept.current ??= rowInView(mainOf(inside.current));
  }
  useLayoutEffect(() => {
    wasEditing.current = isEditing;
    const row = kept.current;
    kept.current = null;
    if (isEditing || row === null || inside.current === null) return;
    const { element, top } = row;
    const now = element.isConnected ? element : document.getElementById(element.id);
    if (now !== null) mainOf(inside.current).scrollTop += now.getBoundingClientRect().top - top;
  }, [inside, isEditing]);
}
