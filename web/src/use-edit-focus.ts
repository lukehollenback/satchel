import { type RefObject, useEffect, useRef } from "react";

/**
 * The first field when a person begins to edit, and "Edit" again when they are done. `inside` is in
 * the part of the page that has both, and `around` is the selector of that part. A change of `id`
 * gives the focus to nothing, because something else is shown then.
 */
export function useEditFocus(
  inside: RefObject<HTMLElement | null>,
  around: string,
  id: string,
  isEditing: boolean,
): void {
  const before = useRef({ id, isEditing });
  useEffect(() => {
    const last = before.current;
    before.current = { id, isEditing };
    if (last.id !== id || last.isEditing === isEditing) return;
    const part = inside.current?.closest(around);
    const focused = document.activeElement;
    // Who went on elsewhere while it was saved stays there.
    if (focused !== document.body && !part?.contains(focused)) return;
    part?.querySelector<HTMLElement>(isEditing ? "form input" : "[data-edit]")?.focus();
  }, [inside, around, id, isEditing]);
}
