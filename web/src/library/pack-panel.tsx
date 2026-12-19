import "../styles/pack.css";

import { useLayoutEffect, useState } from "react";

import type { PackDetailsView } from "../../../src/api/contract.ts";
import { type LibraryFilter, policyParams } from "../address.ts";
import { LicenseTerms } from "../asset/applied-license.tsx";
import { TagList } from "../asset/tag-list.tsx";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { DocumentLinks } from "../licenses/document-links.tsx";
import { Failed, Loaded } from "../page.tsx";
import { blockedByOf, type Judged, judgedOf, PolicyResult } from "../policies/policy-result.tsx";
import { useRead } from "../queries.ts";
import { type OpenPanel, SidePanel } from "../side-panel.tsx";
import {
  discardEdit,
  dropEdit,
  endUntouchedEdit,
  isBeingEdited,
  useEditState,
  useHasTyped,
} from "../use-edit.ts";
import { formatSize, INFO_LABELS, STATUS_LABELS } from "../words.ts";
import { InfoTitle } from "./info-title.tsx";
import { SourceLink } from "./license-panel.tsx";
import { PackEdit } from "./pack-edit.tsx";
import { PackFacts } from "./pack-facts.tsx";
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

export interface PackPanelProps extends OpenPanel {
  readonly id: string;
  /** Of the library, whose policy judges the pack. */
  readonly filter: LibraryFilter;
}

/** All that is known about a pack, or its fields (spec §11, AC-U230). */
export function PackPanel({ id, filter, ...open }: PackPanelProps) {
  const query = useRead<PackDetailsView>(`/packs/${id}`, policyParams(filter), { keepsLast: true });
  const { data } = query;
  const { isOpen: isEditing, open: startEditing } = useEditState(id);
  const purchaseId = purchaseIdOf(id);
  useLayoutEffect(() => {
    // Without a license nothing can be said about a purchase, so nobody would see it (spec §7).
    if (data?.license === null) dropEdit(purchaseId);
  }, [data, purchaseId]);
  const form = usePackForm(id, startEditing);
  return (
    <SidePanel
      {...open}
      unsaved={open.unsaved ?? form.question}
      label={INFO_LABELS.pack}
      edits={[id, purchaseId]}
      title={
        data !== undefined && (
          <InfoTitle
            info={{ kind: "pack", value: id }}
            name={data.name}
            assets={data.status === "ignored" ? null : data.assets}
            isEditing={isEditing}
          >
            {data.status === "ignored" && (
              <span className="chip">
                <Glyph name="status" />
                {STATUS_LABELS.ignored}
              </span>
            )}
          </InfoTitle>
        )
      }
      isEditing={isEditing}
      onEdit={data === undefined ? null : form.ask}
    >
      {data !== undefined && <Failed query={query} />}
      <Loaded query={query}>
        {(pack) =>
          isEditing ? (
            <PackEdit key={id} pack={pack} />
          ) : (
            <PackInfo key={id} pack={pack} policy={judgedOf(filter, query)} />
          )
        }
      </Loaded>
    </SidePanel>
  );
}

/**
 * The form takes the place of the purchase, so it begins only when the person has said what becomes of
 * what was typed there (AC-U213).
 */
function usePackForm(id: string, begin: () => void) {
  const purchaseId = purchaseIdOf(id);
  const isTyped = useHasTyped([purchaseId]);
  const [askedFor, setAskedFor] = useState<string | null>(null);
  // It was about another pack, or there is nothing left to ask about.
  if (askedFor !== null && (askedFor !== id || !isTyped)) setAskedFor(null);
  const start = (): void => {
    endUntouchedEdit(purchaseId);
    begin();
  };
  const question = {
    onKeep: () => setAskedFor(null),
    onDiscard: () => {
      discardEdit(purchaseId);
      // While it is being saved it cannot be taken back.
      if (!isBeingEdited(purchaseId)) start();
    },
  };
  return {
    ask: () => (isTyped ? setAskedFor(id) : start()),
    question: askedFor === id && isTyped ? question : null,
  };
}

interface PackInfoProps {
  readonly pack: PackDetailsView;
  readonly policy: Judged;
}

function PackInfo({ pack, policy }: PackInfoProps) {
  const { id, description, license, documents, moreDocuments, archives, tags, sourceUrl } = pack;
  return (
    <>
      {policy !== null && (
        <p className="facts">
          <PolicyResult policy={policy} />
        </p>
      )}
      <ItemNotices
        items={pack.notices}
        on={{ type: "pack", id, reviewRevision: pack.reviewRevision }}
      />
      <PackReview pack={pack} />
      <PackFacts pack={pack} />
      {sourceUrl !== null && (
        <div className="panel-links">
          <SourceLink url={sourceUrl} />
        </div>
      )}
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
          <div className="facts pack-documents">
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
    </>
  );
}
