import { type RefObject, useLayoutEffect } from "react";

/** What can have the focus in the form of a new policy and in that of a saved one, in the same order. */
const SHARED = "input, [type='submit']";

interface Left {
  readonly index: number;
  /** Where the next letter goes, in a field for text. */
  readonly start: number | null;
  readonly end: number | null;
}

let left: Left | null = null;

/**
 * A new policy that was saved goes on with a form of its own page. That one takes the place of the
 * first one in one step, and this gives it the focus at the same place, so that who goes on typing
 * loses nothing (AC-U193). `inside` is something in the form.
 */
export function useTakenOverFocus(inside: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const form = inside.current?.closest("form");
    if (!form) return;
    const all = () => [...form.querySelectorAll<HTMLElement>(SHARED)];
    const field = left === null ? undefined : all()[left.index];
    field?.focus({ preventScroll: true });
    if (left !== null && left.start !== null && field instanceof HTMLInputElement) {
      field.setSelectionRange(left.start, left.end);
    }
    return () => {
      const index = all().indexOf(document.activeElement as HTMLElement);
      if (index < 0) return;
      const { activeElement } = document;
      const isText = activeElement instanceof HTMLInputElement && activeElement.type === "text";
      left = {
        index,
        start: isText ? activeElement.selectionStart : null,
        end: isText ? activeElement.selectionEnd : null,
      };
      // Only for a form that comes in the same step.
      queueMicrotask(() => {
        left = null;
      });
    };
  }, [inside]);
}
