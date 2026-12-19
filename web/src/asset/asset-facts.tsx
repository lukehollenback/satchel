import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { STATUS_LABELS } from "../words.ts";

/** What else a person can know and edit of an asset. */
export function AssetFacts({ asset: { style, status } }: { readonly asset: AssetDetailsView }) {
  return (
    <dl className="rows">
      {style !== null && (
        <div className="kv">
          <dt>Style</dt>
          <dd dir="auto">{style}</dd>
        </div>
      )}
      <div className="kv">
        <dt>Status</dt>
        <dd>{STATUS_LABELS[status]}</dd>
      </div>
    </dl>
  );
}
