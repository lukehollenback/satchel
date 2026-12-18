import { memo, useMemo } from "react";

import { Link } from "../navigation.tsx";
import { formatCount, formatSize } from "../words.ts";
import { fileAddress } from "./file-address.ts";
import type { LicenseUse } from "./pack-choices.ts";

interface Group {
  readonly evidence: LicenseUse["evidence"];
  readonly title: string;
  readonly meaning: string;
}

/** The surest first (spec §7). */
const GROUPS: readonly Group[] = [
  {
    evidence: "same",
    title: "The Same License File",
    meaning: "A license file in each of these packs belongs to this license.",
  },
  {
    evidence: "mentioned",
    title: "Only Mentioned",
    meaning:
      "These packs have no license file, but the address of this license is somewhere in them or in their sidecar. Read what is said beside it.",
  },
  {
    evidence: "different",
    title: "Another License File",
    meaning:
      "Something in these packs belongs to another license, or a license file has a text that this license does not have. Read it before you confirm.",
  },
  {
    evidence: "none",
    title: "No Evidence",
    meaning: "Nothing in these packs says which license they have.",
  },
];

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
    <section aria-labelledby="packs">
      <h2 id="packs">Packs</h2>
      {uses.length === 0 && <p className="quiet">No pack has this license.</p>}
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
  readonly group: Group;
  readonly uses: readonly LicenseUse[];
  readonly chosenIds: ReadonlySet<string>;
  readonly onChoose: OnChoose;
}

function PackGroup({ group, uses, chosenIds, onChoose }: PackGroupProps) {
  const { evidence, title, meaning } = group;
  const open = uses.filter((use) => use.state === "proposed");
  const isAllChosen = open.every((use) => chosenIds.has(use.packId));
  const action = isAllChosen ? "Select None" : "Select All";
  return (
    <section className="pack-group" aria-labelledby={`packs-${evidence}`}>
      <div className="pack-group-head">
        <h3 id={`packs-${evidence}`}>{title}</h3>
        <span className="quiet">{formatCount(uses.length, "pack")}</span>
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
      <p className="quiet">{meaning}</p>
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
        <input
          type="checkbox"
          aria-label={name}
          checked={isChosen}
          onChange={(event) => onChoose([use], event.target.checked)}
        />
      ) : (
        <span className="good">Confirmed</span>
      )}
      <div>
        <Link to={{ page: "pack", id: packId, filter: {} }} dir="auto">
          {name}
        </Link>
        {part !== null && <span className="quiet">{part}</span>}
        {documents.map(({ fileId, path, size }) => (
          <span key={fileId} className="file">
            <a href={fileAddress(fileId)} download dir="auto">
              {path}
            </a>{" "}
            <span className="quiet">{formatSize(size)}</span>
          </span>
        ))}
        {moreDocuments > 0 && (
          <span className="quiet">and {formatCount(moreDocuments, "more file")}</span>
        )}
      </div>
    </li>
  );
});

/** Null when the license is that of the whole pack and nothing else. */
function describePart({ isPackLicense, assetOverrides }: LicenseUse): string | null {
  const assets = formatCount(assetOverrides, "asset");
  if (!isPackLicense) return `Only ${assets} in it`;
  return assetOverrides === 0 ? null : `Also given to ${assets} in it`;
}
