import type { UseQueryResult } from "@tanstack/react-query";

import type { PolicyEffectView } from "../../../src/api/contract.ts";
import type { BlockReason } from "../../../src/rules/policy.ts";
import { Glyph } from "../glyph.tsx";
import type { GlyphName } from "../glyphs.ts";
import { GLYPHS_OF_STATES } from "../license-state.tsx";
import { Failed } from "../page.tsx";
import { BLOCK_REASON_LABELS, formatCount, formatNumber } from "../words.ts";

type Passing = Pick<PolicyEffectView, "passing" | "total">;

/** "12 of 20 Assets Allowed". */
export const describeAllowed = ({ passing, total }: Passing): string =>
  `${formatNumber(passing)} of ${formatCount(total, "Asset")} Allowed`;

const glyphOf = (reason: BlockReason): GlyphName => {
  if (reason === "license_missing") return GLYPHS_OF_STATES.unknown;
  return reason === "license_unconfirmed" ? GLYPHS_OF_STATES.proposed : reason;
};

/** Each reason with its number of assets, the largest first, as the server gives them. */
export function BlockedBy({ effect }: { readonly effect: PolicyEffectView | undefined }) {
  if (effect === undefined || effect.blockedBy.length === 0) return null;
  const { passing, total, blockedBy } = effect;
  return (
    <section className="glass card blocked-by" aria-labelledby="blocked">
      <h2 id="blocked">{formatCount(total - passing, "Asset")} Blocked</h2>
      <dl className="rows">
        {blockedBy.map(({ reason, assets }) => (
          <div key={reason} className="kv">
            <dt>
              <Glyph name={glyphOf(reason)} />
              {BLOCK_REASON_LABELS[reason]}
            </dt>
            <dd>{formatCount(assets, "Asset")}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export interface CountedProps {
  readonly effect: PolicyEffectView | undefined;
  readonly count: Pick<UseQueryResult, "isFetching" | "error" | "refetch">;
}

/** What the rules in the form would allow, beside the button that saves them (AC-U181). */
export function Counted({ effect, count }: CountedProps) {
  const { isFetching, error } = count;
  return (
    <>
      <span className="counted" role="status">
        {effect !== undefined && <strong>{describeAllowed(effect)}</strong>}
        {isFetching && <span className="quiet counting">Counting…</span>}
        {!isFetching && error !== null && <span className="no">Not Counted</span>}
      </span>
      {!isFetching && <Failed query={count} />}
    </>
  );
}
