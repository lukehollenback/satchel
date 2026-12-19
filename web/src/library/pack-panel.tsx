import type { PackDetailsView } from "../../../src/api/contract.ts";
import { LicenseTerms } from "../asset/applied-license.tsx";
import { TagList } from "../asset/tag-list.tsx";
import { DocumentLinks } from "../licenses/document-links.tsx";
import { blockedByOf, type Judged } from "../policies/policy-result.tsx";
import { type OpenPanel, SidePanel } from "../side-panel.tsx";
import { formatSize } from "../words.ts";
import { PackEdit } from "./pack-edit.tsx";
import { editPack, HEAD_EDIT, useFormInPanel } from "./pack-panel-steps.ts";
import { PackRestore } from "./pack-restore.tsx";
import { ReviewState } from "./pack-review.tsx";
import { Purchase } from "./purchase.tsx";
import type { ShownPanel } from "./shown-panel.ts";

type Archive = PackDetailsView["archives"][number];

const ARCHIVE_STATE_LABELS: Readonly<Record<Archive["state"], string>> = {
  queued: "Waiting",
  held: "Waiting for a Decision",
  imported: "Imported",
  ignored: "Ignored",
  failed: "Failed",
};

/** A pack as its page read it. */
export interface JudgedPack {
  readonly pack: PackDetailsView;
  readonly policy: Judged;
}

export interface PackPanelProps extends JudgedPack, OpenPanel {
  readonly panel: ShownPanel;
}

/** What is needed less often about a pack, or its fields (spec §11, AC-U212). */
export function PackPanel({ pack, policy, panel, ...open }: PackPanelProps) {
  const { id, name } = pack;
  const isEditing = useFormInPanel(id, panel.shown.edit === true);
  return (
    <SidePanel
      {...open}
      label="Pack"
      id={id}
      title={isEditing ? <h1>Edit Pack</h1> : <h1 dir="auto">{name}</h1>}
      isEditing={isEditing}
      onEdit={() => editPack(panel, id)}
      editFrom={HEAD_EDIT}
    >
      {isEditing ? <PackEdit pack={pack} /> : <PackInfo pack={pack} policy={policy} />}
    </SidePanel>
  );
}

function PackInfo({ pack, policy }: JudgedPack) {
  const { description, license, documents, moreDocuments, archives, tags } = pack;
  return (
    <>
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
