import { Glyph } from "./glyph.tsx";

export interface EditButtonProps {
  /** What it says when there is nothing to edit yet, such as "Add Purchase". */
  readonly add?: string | false;
  readonly onClick: () => void;
}

/** Beside the name of what it edits. `useEditFocus` finds it by its attribute. */
export function EditButton({ add = false, onClick }: EditButtonProps) {
  return (
    <button type="button" className="plain" data-edit onClick={onClick}>
      {add === false && <Glyph name="edit" />}
      {add === false ? "Edit" : add}
    </button>
  );
}
