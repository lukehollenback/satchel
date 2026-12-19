import "./licenses.css";

import type { Licenses } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { Link } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { PoliciesSection } from "../policies/policies-section.tsx";
import { useRead } from "../queries.ts";
import { TermMarks } from "../term-marks.tsx";
import { formatCount, formatNumber } from "../words.ts";
import { AddLicense } from "./add-license.tsx";
import { countPacks } from "./pack-counts.ts";

export function LicensesPage() {
  const licenses = useRead<Licenses>("/licenses");
  return (
    <Page title="Licenses">
      <AddLicense />
      <Loaded query={licenses}>
        {({ items }) => (
          <ul className="glass card license-list" aria-label="Licenses">
            {items.map((license) => (
              <LicenseRow key={license.id} license={license} />
            ))}
          </ul>
        )}
      </Loaded>
      <PoliciesSection />
    </Page>
  );
}

/** The whole row is the link, so its marks and numbers are read out with the name (AC-U30). */
function LicenseRow({ license }: { readonly license: Licenses["items"][number] }) {
  const { id, name, packs, notices, terms } = license;
  const noticeCount = formatCount(notices, "Notice");
  return (
    <li>
      <Link to={{ page: "license", id, filter: {} }} className="row-link">
        <span className="tile license-tile">
          <Glyph name="license" />
        </span>
        <div className="license-text">
          <h2 className="cut" dir="auto" title={name}>
            {name}
          </h2>
          <span className="chip">
            <Glyph name="pack" />
            {countPacks(packs)}
          </span>
        </div>
        <TermMarks terms={terms} />
        <span className="state warn notice-count">
          {notices > 0 && (
            <>
              <Glyph name="action" />
              <span title={noticeCount}>
                {formatNumber(notices)}
                <span className="unseen"> {notices === 1 ? "Notice" : "Notices"}</span>
              </span>
            </>
          )}
        </span>
      </Link>
    </li>
  );
}
