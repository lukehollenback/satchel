import { type ReactNode, useRef, useState } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { LicenseTerms } from "../asset/applied-license.tsx";
import { TagList } from "../asset/tag-list.tsx";
import { EditButton } from "../edit-button.tsx";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { LicenseStateLabel } from "../license-state.tsx";
import { DocumentLinks } from "../licenses/document-links.tsx";
import { Link } from "../navigation.tsx";
import { blockedByOf, type Judged, PolicyResult } from "../policies/policy-result.tsx";
import { TermMarks } from "../term-marks.tsx";
import { useEditState } from "../use-edit.ts";
import { useEditFocus } from "../use-edit-focus.ts";
import { formatSize, STATUS_LABELS } from "../words.ts";
import { PackEdit } from "./pack-edit.tsx";
import { PackRestore } from "./pack-restore.tsx";
import { PackReview, ReviewState } from "./pack-review.tsx";
import { Purchase, purchaseIdOf } from "./purchase.tsx";

type Archive = PackDetailsView["archives"][number];

const ARCHIVE_STATE_LABELS: Readonly<Record<Archive["state"], string>> = {
  queued: "Waiting",
  held: "Waiting for a Decision",
  imported: "Imported",
  ignored: "Ignored",
  failed: "Failed",
};

export interface PackHeadProps {
  readonly pack: PackDetailsView;
  readonly policy: Judged;
  /** Why the pack could not be read again, with what asks once more. */
  readonly problem: ReactNode;
  /** The link to where it was opened from. */
  readonly back: ReactNode;
}

/** What is known about a pack, or its fields. What is needed less often opens (AC-U95). */
export function PackHead({ pack, policy, problem, back }: PackHeadProps) {
  const { id, name } = pack;
  const place = useRef<HTMLDivElement>(null);
  const { isOpen: isEditing, open } = useEditState(id);
  useEditFocus(place, ".pack-head", id, isEditing);
  return (
    <div ref={place} className="pack-head">
      {back}
      <div className="pack-title">
        <h1 dir="auto">{name}</h1>
        {!isEditing && (
          <PackReview pack={pack}>
            <EditButton onClick={open} />
          </PackReview>
        )}
      </div>
      {isEditing ? <PackEdit key={id} pack={pack} /> : <Facts pack={pack} policy={policy} />}
      {problem}
      <ItemNotices
        items={pack.notices}
        on={{ type: "pack", id, reviewRevision: pack.reviewRevision }}
      />
      {!isEditing && <About pack={pack} policy={policy} />}
    </div>
  );
}

type PartProps = Pick<PackHeadProps, "pack" | "policy">;

function Facts({ pack, policy }: PartProps) {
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
          to={{ page: "library", filter: { collectionId: collection.id } }}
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

function About({ pack, policy }: PartProps) {
  // What was typed there before a look at another page is seen again.
  const [isOpen] = useState(useEditState(purchaseIdOf(pack.id)).isOpen);
  return (
    <details open={isOpen}>
      <summary>About This Pack</summary>
      <Details pack={pack} policy={policy} />
    </details>
  );
}

function Details({ pack, policy }: PartProps) {
  const { description, license, documents, moreDocuments, archives, tags } = pack;
  return (
    <div className="glass about-pack">
      {description !== null && (
        <section>
          <h2>Description</h2>
          <p className="prose" dir="auto">
            {description}
          </p>
        </section>
      )}
      {license !== null && (
        <section>
          <h2>License Terms</h2>
          <LicenseTerms terms={license.terms} hasNotes blockedBy={blockedByOf(policy)} />
        </section>
      )}
      {documents.length > 0 && (
        <section>
          <h2>License Files and Readmes</h2>
          <div className="facts">
            <DocumentLinks documents={documents} moreDocuments={moreDocuments} />
          </div>
        </section>
      )}
      {archives.length > 0 && (
        <section>
          <h2>{archives.length === 1 ? "Archive" : "Archives"}</h2>
          <ul className="file-list">
            {archives.map(({ id, path, size, state }) => (
              <li key={id}>
                <bdi>{path}</bdi>
                <span className="quiet">{formatSize(size)}</span>
                <span className="quiet">{ARCHIVE_STATE_LABELS[state]}</span>
              </li>
            ))}
          </ul>
          <PackRestore pack={pack} />
        </section>
      )}
      {license !== null && <Purchase pack={pack} license={license} />}
      {tags.length > 0 && (
        <section>
          <h2>Tags</h2>
          <TagList tags={tags} />
        </section>
      )}
      <ReviewState pack={pack} />
    </div>
  );
}
