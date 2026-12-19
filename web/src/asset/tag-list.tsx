import type { AssetDetailsView } from "../../../src/api/contract.ts";

export function TagList({ tags }: { readonly tags: AssetDetailsView["tags"] }) {
  return (
    <ul className="tags" aria-label="Tags">
      {tags.map(({ name }) => (
        <li key={name} dir="auto">
          {name}
        </li>
      ))}
    </ul>
  );
}
