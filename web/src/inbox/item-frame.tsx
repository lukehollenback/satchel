import { type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";

import type { ItemAction, ItemActions } from "./item-actions.tsx";

/** A name, path or address from outside. It cannot turn the words around it, whatever it is. */
export function Name({ children }: { readonly children: string }) {
  return <bdi>{children}</bdi>;
}

export interface ItemFrameProps {
  readonly title: ReactNode;
  /** What to know before deciding. */
  readonly children: ReactNode;
  /** One main action, and at most one other (spec §11.1). */
  readonly actions: ReactNode;
  readonly problem?: string | null;
  /** Opens below the item. */
  readonly form?: ReactNode;
}

export function ItemFrame({ title, children, actions, problem, form }: ItemFrameProps) {
  const item = useRef<HTMLLIElement>(null);
  useFocusHandedOn(item);
  return (
    <li ref={item} tabIndex={-1}>
      <div className="about">
        <h3>{title}</h3>
        {children}
        {/* Always there, so that a screen reader says what appears in it. */}
        <p className="bad" role="alert">
          {problem}
        </p>
      </div>
      <div className="acts">{actions}</div>
      {form}
    </li>
  );
}

/** An item that leaves with the focus in it gives that to the next one on the page (AC-U41). */
function useFocusHandedOn(item: RefObject<HTMLLIElement | null>): void {
  useLayoutEffect(() => {
    const leaving = item.current;
    // Runs before the item is taken out, so it still has its place and the focus.
    return () => {
      if (!leaving?.contains(document.activeElement)) return;
      const main = leaving.closest("main");
      const items = [...(main?.querySelectorAll<HTMLElement>(".todo > li") ?? [])];
      const next = items[items.indexOf(leaving) + 1] ?? main;
      next?.focus();
    };
  }, [item]);
}

export interface ActionButtonProps {
  readonly label: string;
  readonly isMain?: boolean;
  readonly actions: ItemActions;
  readonly action: ItemAction;
}

export function ActionButton({ label, isMain = false, actions, action }: ActionButtonProps) {
  return (
    <button
      type="button"
      className={isMain ? "act" : "plain"}
      // A button that is disabled loses the focus, and it may be needed again.
      aria-disabled={actions.isPending}
      onClick={() => actions.act(action)}
    >
      {label}
    </button>
  );
}
