import { memo, useMemo } from "react";

import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { formatCount, formatNumber, LICENSE_STATE_LABELS } from "../words.ts";
import { DocumentLinks } from "./document-links.tsx";
import type { LicenseUse } from "./pack-choices.ts";

/** The surest first (spec §7). */
const GROUPS = [
  { evidence: "same", title: "Same License File" },
  { evidence: "mentioned", title: "Only Linked" },
  { evidence: "different", title: "Other License File" },
  { evidence: "none", title: "No Evidence" },
] as const satisfies readonly {
  readonly evidence: LicenseUse["evidence"];
  readonly title: string;
}[];

type OnChoose = (uses: readonly LicenseUse[], isWanted: boolean) => void;

export interface PackListProps {
  readonly uses: readonly LicenseUse[];
  /** Those that are to be confirmed. */
  readonly chosen: readonly LicenseUse[];
  readonly onChoose: OnChoose;
}

/** The packs that have the license, by what speaks for it (AC-L9, AC-U35). */
export const PackList = memo(function PackList({ uses, chosen, onChoose }: PackListProps) {
  const chosenIds = useMemo(() => new Set(chosen.map((use) => use.packId)), [chosen]);
  const groups = useMemo(() => Map.groupBy(uses, (use) => use.evidence), [uses]);
  return (
    <section className="glass card" aria-labelledby="packs">
      <h2 id="packs">{uses.length === 0 ? "No Packs" : "Packs"}</h2>
      {GROUPS.map((group) => {
        const members = groups.get(group.evidence);
        if (members === undefined) return null;
        return (
          <PackGroup
            key={group.evidence}
            group={group}
            uses={members}
            chosenIds={chosenIds}
            onChoose={onChoose}
          />
        );
      })}
    </section>
  );
});

interface PackGroupProps {
  readonly group: (typeof GROUPS)[number];
  readonly uses: readonly LicenseUse[];
  readonly chosenIds: ReadonlySet<string>;
  readonly onChoose: OnChoose;
}

function PackGroup({ group, uses, chosenIds, onChoose }: PackGroupProps) {
  const { evidence, title } = group;
  const open = uses.filter((use) => use.state === "proposed");
  const isAllChosen = open.every((use) => chosenIds.has(use.packId));
  const action = isAllChosen ? "Select None" : "Select All";
  return (
    <section className="pack-group" aria-labelledby={`packs-${evidence}`}>
      <div className="pack-group-head">
        <h3 id={`packs-${evidence}`} className={evidence === "same" ? "mark ok" : "mark warn"}>
          <Glyph name="license" />
          {title}
        </h3>
        <span className="quiet mono">{formatNumber(uses.length)}</span>
        {open.length > 1 && (
          <button
            type="button"
            className="plain"
            aria-label={`${action}: ${title}`}
            onClick={() => onChoose(open, !isAllChosen)}
          >
            {action}
          </button>
        )}
      </div>
      <ul className="packs">
        {uses.map((use) => (
          <PackRow
            key={use.packId}
            use={use}
            isChosen={chosenIds.has(use.packId)}
            onChoose={onChoose}
          />
        ))}
      </ul>
    </section>
  );
}

interface PackRowProps {
  readonly use: LicenseUse;
  readonly isChosen: boolean;
  readonly onChoose: OnChoose;
}

/** There can be thousands, so a row is only drawn again when it is another one. */
const PackRow = memo(function PackRow({ use, isChosen, onChoose }: PackRowProps) {
  const { packId, name, state, documents, moreDocuments } = use;
  const part = describePart(use);
  return (
    <li>
      {state === "proposed" ? (
        <label className="pack-choice">
          <input
            type="checkbox"
            aria-label={name}
            checked={isChosen}
            onChange={(event) => onChoose([use], event.target.checked)}
          />
        </label>
      ) : (
        <span className="pack-choice ok">
          <Glyph name="confirmed" label={LICENSE_STATE_LABELS.confirmed} />
        </span>
      )}
      <div className="pack-facts">
        <Link to={{ page: "library", filter: { packId: [packId] } }} dir="auto">
          {name}
        </Link>
        {part !== null && <span className="quiet">{part}</span>}
        <DocumentLinks documents={documents} moreDocuments={moreDocuments} />
      </div>
    </li>
  );
});

/** Null when the license is that of the whole pack and nothing else. */
function describePart({ isPackLicense, assetOverrides }: LicenseUse): string | null {
  const assets = formatCount(assetOverrides, "Asset");
  if (!isPackLicense) return `Only ${assets}`;
  return assetOverrides === 0 ? null : `Also on ${assets}`;
}
