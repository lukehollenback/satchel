import { useEffect } from "react";

const listeners = new Set<() => void>();

/** Tells when the keyboard covers more or less than before, and the page has made room for it. */
export function onRoomForKeys(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The keyboard of a phone lies over the bottom of the page, so what is there moves up by as much. */
export function useRoomForKeys(): void {
  useEffect(() => {
    const view = window.visualViewport;
    if (view === null) return;
    const { style } = document.documentElement;
    const make = (): void => {
      // A page that a person enlarged has a smaller view too, and no keyboard.
      const covered = view.scale > 1 ? 0 : innerHeight - view.height - view.offsetTop;
      const keys = `${Math.max(0, Math.round(covered))}px`;
      if (style.getPropertyValue("--keys") === keys) return;
      style.setProperty("--keys", keys);
      for (const listener of listeners) listener();
    };
    make();
    view.addEventListener("resize", make);
    view.addEventListener("scroll", make);
    return () => {
      view.removeEventListener("resize", make);
      view.removeEventListener("scroll", make);
      style.removeProperty("--keys");
    };
  }, []);
}
