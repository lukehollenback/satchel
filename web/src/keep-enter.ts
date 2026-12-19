import type { KeyboardEvent } from "react";

/**
 * For the `onKeyDown` of a form. Enter on a checkbox or a radio button sends the form of its own
 * accord, while a person means the choice. Here it does nothing (AC-U150).
 */
export function keepEnterFromChoices(event: KeyboardEvent): void {
  if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
  if (["checkbox", "radio"].includes(event.target.type)) event.preventDefault();
}

/** For the `onKeyDown` of a button that is another one after each use. Enter held down uses it once. */
export function ignoreHeldEnter(event: KeyboardEvent): void {
  if (event.key === "Enter" && event.repeat) event.preventDefault();
}
