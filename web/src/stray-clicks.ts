/** What a click does something on. */
const CONTROL = "a, button, input, select, textarea, summary, label";

/**
 * What a click opens can move other things under the pointer. The second click of a double-click
 * would then do something that nobody meant. So it counts only on what the first one was on
 * (AC-U91). Returns what ends it.
 */
export function ignoreStrayClicks(page: Document = document): () => void {
  let first: Element | null = null;
  const look = (event: MouseEvent): void => {
    const control = event.target instanceof Element ? event.target.closest(CONTROL) : null;
    if (event.detail <= 1) {
      first = control;
    } else if (control !== first) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  page.addEventListener("click", look, { capture: true });
  return () => page.removeEventListener("click", look, { capture: true });
}

/** For what must not answer to the second click either, such as a button that opens a form. */
export function onSingleClick(act: () => void): (event: { readonly detail: number }) => void {
  return ({ detail }) => {
    if (detail <= 1) act();
  };
}
