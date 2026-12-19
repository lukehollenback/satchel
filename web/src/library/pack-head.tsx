import type { ReactNode } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { AppliedLicense, LicenseTerms } from "../asset/applied-license.tsx";
import { Download } from "../asset/download.tsx";
import { TagList } from "../asset/tag-list.tsx";
import { formatCount, formatSize, nameOfFile } from "../words.ts";

type Entitlement = NonNullable<PackDetailsView["entitlement"]>;
type Archive = PackDetailsView["archives"][number];

const ENTITLEMENT_LABELS: Readonly<Record<keyof Entitlement, string>> = {
  store: "Store",
  account: "Account",
  orderRef: "Order",
  purchasedAt: "Bought",
  seats: "Seats",
  receipt: "Receipt",
  notes: "Notes",
};

const ARCHIVE_STATE_LABELS: Readonly<Record<Archive["state"], string>> = {
  queued: "Waiting",
  held: "Waiting for a decision",
  imported: "Imported",
  ignored: "Ignored",
  failed: "Failed",
};

export interface PackHeadProps {
  readonly pack: PackDetailsView;
  /** The link to where it was opened from. */
  readonly back: ReactNode;
}

/** What is known about a pack. What is needed less often opens (AC-U95). */
export function PackHead({ pack, back }: PackHeadProps) {
  const { name, vendor, version, collection, sourceUrl, license } = pack;
  return (
    <div className="pack-head">
      {back}
      <h1 dir="auto">{name}</h1>
      <p className="quiet facts">
        {vendor !== null && <bdi>{vendor}</bdi>}
        {collection !== null && <bdi>{collection.name}</bdi>}
        {version !== null && (
          <span>
            Version <bdi>{version}</bdi>
          </span>
        )}
        {sourceUrl !== null && (
          <a href={sourceUrl} target="_blank" rel="noreferrer">
            Open the Store Page
          </a>
        )}
      </p>
      <AppliedLicense license={license} />
      <details>
        <summary>About This Pack</summary>
        <About pack={pack} />
      </details>
    </div>
  );
}

function About({ pack }: { readonly pack: PackDetailsView }) {
  const { description, license, documents, moreDocuments, archives, entitlement, tags } = pack;
  return (
    <div className="about-pack">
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
          <LicenseTerms terms={license.terms} />
        </section>
      )}
      {documents.length > 0 && (
        <section>
          <h2>License Files and Readmes</h2>
          <ul className="files">
            {documents.map(({ fileId, path, size }) => (
              <li key={fileId}>
                <bdi>{path}</bdi>
                <span className="quiet">{formatSize(size)}</span>
                <Download fileId={fileId} name={nameOfFile(path)} />
              </li>
            ))}
          </ul>
          {moreDocuments > 0 && (
            <p className="quiet">And {formatCount(moreDocuments, "other file")}.</p>
          )}
        </section>
      )}
      {archives.length > 0 && (
        <section>
          <h2>{archives.length === 1 ? "Archive" : "Archives"}</h2>
          <ul className="files">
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
  const fields = Object.keys(ENTITLEMENT_LABELS) as (keyof Entitlement)[];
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
