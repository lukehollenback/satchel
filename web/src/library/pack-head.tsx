import type { ReactNode } from "react";

import { inPanel } from "../address.ts";
import { EditButton } from "../edit-button.tsx";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { PolicyResult } from "../policies/policy-result.tsx";
import { TermMarks } from "../term-marks.tsx";
import { useEditState } from "../use-edit.ts";
import { STATUS_LABELS } from "../words.ts";
import type { JudgedPack } from "./pack-panel.tsx";
import { editPack, toggleInfo } from "./pack-panel-steps.ts";
import { PackReview } from "./pack-review.tsx";
import type { ShownPanel } from "./shown-panel.ts";

export interface PackHeadProps extends JudgedPack {
  readonly panel: ShownPanel;
  /** Why the pack could not be read again, with what asks once more. */
  readonly problem: ReactNode;
  /** The link to where it was opened from. */
  readonly back: ReactNode;
}

/** What is known about a pack. What is needed less often is in its panel (AC-U95, AC-U212). */
export function PackHead({ pack, policy, panel, problem, back }: PackHeadProps) {
  const { id, name } = pack;
  const { isOpen: isEditing } = useEditState(id);
  return (
    <div className="pack-head">
      {back}
      <div className="pack-title">
        <h1 dir="auto">{name}</h1>
        <PackReview pack={pack} isEditing={isEditing}>
          <EditButton onClick={() => editPack(panel, id)} />
          <button
            type="button"
            className="plain"
            aria-expanded={inPanel(panel.shown)?.value === id}
            onClick={() => toggleInfo(panel, id)}
          >
            <Glyph name="info" />
            Info
          </button>
        </PackReview>
      </div>
      <Facts pack={pack} policy={policy} />
      {problem}
      <ItemNotices
        items={pack.notices}
        on={{ type: "pack", id, reviewRevision: pack.reviewRevision }}
      />
    </div>
  );
}

function Facts({ pack, policy }: JudgedPack) {
  const { vendor, version, collection, sourceUrl, license, status } = pack;
  return (
    <div className="facts">
      {status === "ignored" && (
        <span className="chip">
          <Glyph name="status" />
          {STATUS_LABELS.ignored}
        </span>
      )}
      {vendor !== null && (
        <span className="chip">
          <Glyph name="vendor" />
          <bdi>{vendor}</bdi>
        </span>
      )}
      {collection !== null && (
        <Link
          to={{ page: "library", filter: { collectionId: [collection.id] } }}
          className="chip"
          title="Show This Collection"
        >
          <Glyph name="collection" />
          <bdi>{collection.name}</bdi>
        </Link>
      )}
      {version !== null && (
        <span className="chip">
          <span>
            Version <bdi>{version}</bdi>
          </span>
        </span>
      )}
      {license !== null && (
        <Link to={{ page: "license", id: license.id, filter: {} }} className="chip">
          <Glyph name="license" />
          <bdi>{license.name}</bdi>
        </Link>
      )}
      {/* The notice about a missing copy is right below. */}
      <LicenseStateLabel state={license?.state ?? "unknown"} hasCopy={null} />
      {license !== null && <TermMarks terms={license.terms} />}
      {policy !== null && <PolicyResult policy={policy} />}
      {sourceUrl !== null && (
        <a className="chip" href={sourceUrl} target="_blank" rel="noreferrer">
          <Glyph name="external" />
          Source
        </a>
      )}
    </div>
  );
}
