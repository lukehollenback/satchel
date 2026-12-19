import { Glyph } from "./glyph.tsx";

/** Beside the name of what it edits. `useEditFocus` finds it by its attribute. */
export function EditButton({ onClick }: { readonly onClick: () => void }) {
  return (
    <button type="button" className="plain" data-edit onClick={onClick}>
      <Glyph name="edit" />
      Edit
    </button>
  );
}
