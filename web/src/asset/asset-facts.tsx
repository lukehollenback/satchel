import type { AssetDetailsView } from "../../../src/api/contract.ts";

/** What else a person can know of an asset. */
export function AssetFacts({ asset: { style } }: { readonly asset: AssetDetailsView }) {
  if (style === null) return null;
  return (
    <dl className="rows">
      <div className="kv">
        <dt>Style</dt>
        <dd dir="auto">{style}</dd>
      </div>
    </dl>
  );
}
