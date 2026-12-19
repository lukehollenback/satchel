import type { KeyboardEvent } from "react";

/**
 * For the `onKeyDown` of a form. Enter on a checkbox or a radio button sends the form of its own
 * accord, while a person means the choice. Here it does nothing (AC-U150).
 */
export function keepEnterFromChoices(event: KeyboardEvent): void {
  if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
  if (["checkbox", "radio"].includes(event.target.type)) event.preventDefault();
}
