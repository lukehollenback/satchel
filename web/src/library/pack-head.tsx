import { type ReactNode, useRef } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { LicenseTerms } from "../asset/applied-license.tsx";
import { TagList } from "../asset/tag-list.tsx";
import { EditButton } from "../edit-button.tsx";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { LicenseStateLabel } from "../license-state.tsx";
import { DocumentLinks } from "../licenses/document-links.tsx";
import { Link } from "../navigation.tsx";
import { PolicyResult } from "../policies/policy-result.tsx";
import { TermMarks } from "../term-marks.tsx";
import { useEditState } from "../use-edit.ts";
import { useEditFocus } from "../use-edit-focus.ts";
import { formatSize, STATUS_LABELS } from "../words.ts";
import { PackEdit } from "./pack-edit.tsx";

type Entitlement = NonNullable<PackDetailsView["entitlement"]>;
type Archive = PackDetailsView["archives"][number];

type EntitlementField = Exclude<keyof Entitlement, "revision" | "licenseId" | "licenseName">;

const ENTITLEMENT_LABELS: Readonly<Record<EntitlementField, string>> = {
  store: "Seller",
  account: "Account",
  orderRef: "Order",
  purchasedAt: "Bought",
  seats: "Seats",
  receipt: "Receipt",
  notes: "Notes",
};

const ARCHIVE_STATE_LABELS: Readonly<Record<Archive["state"], string>> = {
  queued: "Waiting",
  held: "Waiting for a Decision",
  imported: "Imported",
  ignored: "Ignored",
  failed: "Failed",
};

export interface PackHeadProps {
  readonly pack: PackDetailsView;
  /** The link to where it was opened from. */
  readonly back: ReactNode;
}

/** What is known about a pack, or its fields. What is needed less often opens (AC-U95). */
export function PackHead({ pack, back }: PackHeadProps) {
  const { id, name } = pack;
  const place = useRef<HTMLDivElement>(null);
  const { isOpen: isEditing, open } = useEditState(id);
  useEditFocus(place, ".pack-head", id, isEditing);
  return (
    <div ref={place} className="pack-head">
      {back}
      <div className="pack-title">
        <h1 dir="auto">{name}</h1>
        {!isEditing && <EditButton onClick={open} />}
      </div>
      {isEditing ? <PackEdit key={id} pack={pack} /> : <Facts pack={pack} />}
      <ItemNotices items={pack.notices} on={{ type: "pack", id }} />
      {!isEditing && (
        <details>
          <summary>About This Pack</summary>
          <About pack={pack} />
        </details>
      )}
    </div>
  );
}

function Facts({ pack }: { readonly pack: PackDetailsView }) {
  const { vendor, version, collection, sourceUrl, license, status, policy } = pack;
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

function About({ pack }: { readonly pack: PackDetailsView }) {
  const { description, license, documents, moreDocuments, archives, entitlement, tags } = pack;
  const { policy } = pack;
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
          <LicenseTerms terms={license.terms} hasNotes blockedBy={policy?.blockedBy} />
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
        </section>
      )}
      {entitlement !== null && <Purchase entitlement={entitlement} />}
      {tags.length > 0 && (
        <section>
          <h2>Tags</h2>
          <TagList tags={tags} />
        </section>
      )}
    </div>
  );
}

function Purchase({ entitlement }: { readonly entitlement: Entitlement }) {
  const fields = Object.keys(ENTITLEMENT_LABELS) as EntitlementField[];
  return (
    <section>
      <h2>Purchase</h2>
      <dl className="purchase">
        {fields
          .filter((field) => entitlement[field] !== null)
          .map((field) => (
            <div key={field}>
              <dt>{ENTITLEMENT_LABELS[field]}</dt>
              <dd dir="auto">{entitlement[field]}</dd>
            </div>
          ))}
      </dl>
    </section>
  );
}
