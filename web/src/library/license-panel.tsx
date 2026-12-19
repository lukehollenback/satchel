import type { FacetsView, LicenseDetailsView } from "../../../src/api/contract.ts";
import { filterParams } from "../address.ts";
import { LicenseTerms } from "../asset/applied-license.tsx";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { LicenseStateLabel } from "../license-state.tsx";
import { describePacks, stateOf } from "../licenses/pack-counts.ts";
import { Link } from "../navigation.tsx";
import { Failed, Loaded } from "../page.tsx";
import { useRead } from "../queries.ts";
import { type OpenPanel, SidePanel } from "../side-panel.tsx";
import { INFO_LABELS } from "../words.ts";
import { InfoTitle } from "./info-title.tsx";

export interface LicensePanelProps extends OpenPanel {
  readonly id: string;
}

/** What is known about a license. It is confirmed and edited on its own page (AC-U232). */
export function LicensePanel({ id, ...open }: LicensePanelProps) {
  const query = useRead<LicenseDetailsView>(`/licenses/${id}`);
  const found = useRead<FacetsView>("/facets", filterParams({ licenseId: [id] }));
  const { data } = query;
  return (
    <SidePanel
      {...open}
      label={INFO_LABELS.license}
      edits={[]}
      title={
        data !== undefined && (
          <InfoTitle
            info={{ kind: "license", value: id }}
            name={data.name}
            assets={found.data?.total ?? null}
          >
            <span>{describePacks(data.packs)}</span>
          </InfoTitle>
        )
      }
      isEditing={false}
      onEdit={null}
    >
      {data !== undefined && <Failed query={query} />}
      <Loaded query={query}>{(license) => <LicenseInfo license={license} />}</Loaded>
    </SidePanel>
  );
}

function LicenseInfo({ license }: { readonly license: LicenseDetailsView }) {
  const { id, url, terms, packs, notices } = license;
  const state = stateOf(packs);
  // The notice says it already.
  const isTold = notices.some(({ type }) => type === "confirm-license");
  return (
    <>
      {state !== null && !isTold && <LicenseStateLabel state={state} hasCopy={null} />}
      <ItemNotices items={notices} on={{ type: "license", id, onAddCopy: null }} />
      <section>
        <h2>License Terms</h2>
        <LicenseTerms terms={terms} hasNotes />
      </section>
      <div className="panel-links">
        <Link to={{ page: "license", id, filter: {} }} className="plain">
          <Glyph name="license" />
          Open License
        </Link>
        {url !== null && <SourceLink url={url} />}
      </div>
    </>
  );
}

/** To where the license or the pack comes from, outside of Satchel. */
export function SourceLink({ url }: { readonly url: string }) {
  return (
    <a className="plain" href={url} target="_blank" rel="noreferrer">
      <Glyph name="external" />
      Source
    </a>
  );
}
