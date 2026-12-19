/** What a click does something on. */
const CONTROL = "a, button, input, select, textarea, summary, label";

/** The browser passes a click on a label on to what it names, so both are the same. */
function findControl(target: Element): Element | null {
  const control = target.closest(CONTROL);
  return control instanceof HTMLLabelElement ? (control.control ?? control) : control;
}

/**
 * What a click opens can move other things under the pointer. The second click of a double-click
 * would then do something that nobody meant. So it counts only on what the first one was on
 * (AC-U91). Returns what ends it.
 */
export function ignoreStrayClicks(page: Document = document): () => void {
  let first: Element | null = null;
  const look = (event: MouseEvent): void => {
    const control = event.target instanceof Element ? findControl(event.target) : null;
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
