import type { ItemAction, ItemActions } from "./item-actions.tsx";

/** A name, path or address from outside. It cannot turn the words around it, whatever it is. */
export function Name({ children }: { readonly children: string }) {
  return <bdi>{children}</bdi>;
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
