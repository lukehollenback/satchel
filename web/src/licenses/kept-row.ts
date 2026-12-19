import { type RefObject, useLayoutEffect, useRef } from "react";

import { mainOf, spanInView } from "../library/view.ts";

/** What the page has with its fields and without them. A term is another element then. */
const LASTING = "h1, h2, .term-name > [id]";

interface KeptRow {
  readonly element: Element;
  readonly top: number;
}

/** The term whose field has the focus, or else the first heading or term in view. */
function rowInView(main: HTMLElement): KeptRow | null {
  const rows = [...main.querySelectorAll(LASTING)];
  const inView = rows.filter((row) => spanInView(row).top <= 0);
  const focused = document.activeElement?.closest(".terms > li");
  const element = inView.find((row) => focused?.contains(row)) ?? inView[0];
  return element === undefined ? null : { element, top: element.getBoundingClientRect().top };
}

/**
 * Keeps what a person looks at where it is when the fields go away, which take more room than the
 * texts (AC-U194). `inside` is something in the page.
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
