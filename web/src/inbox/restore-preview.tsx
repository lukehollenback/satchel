import type { ReactNode } from "react";

import { LicenseTerms } from "../asset/applied-license.tsx";
import { markDirections } from "../licenses/direction-marks.ts";
import { Subject } from "../notice.tsx";
import { formatCount, formatNumber } from "../words.ts";
import { Name } from "./item-frame.tsx";
import {
  type ForetoldChange,
  type ForetoldPack,
  LEFT_OUT_LABELS,
  wordChange,
} from "./restore-words.ts";

export interface RestorePreviewProps {
  readonly packs: readonly ForetoldPack[];
  /** Whether each has its name. A single one is named above. */
  readonly hasNames: boolean;
}

/** What a restore would change, pack by pack (AC-U204). */
export function RestorePreview({ packs, hasNames }: RestorePreviewProps) {
  return (
    <section className="restore-preview" aria-label="What Changes">
      {packs.map((pack) => (
        <section key={pack.packId} className="inset" aria-label={pack.packName}>
          {hasNames && (
            <h3>
              <Subject glyph="pack" name={pack.packName} />
            </h3>
          )}
          {pack.problem === null ? <Foretold pack={pack} /> : <p className="no">{pack.problem}</p>}
        </section>
      ))}
    </section>
  );
}

function Foretold({ pack }: { readonly pack: ForetoldPack }) {
  const { changes, moreChanges, otherPacks, confirmed, leftOut, moreLeftOut, isOtherArchive } =
    pack;
  return (
    <>
      {isOtherArchive && <p>The sidecar was made for an archive with other content.</p>}
      {otherPacks > 0 && (
        <p>
          {formatCount(otherPacks, "other pack")} {otherPacks === 1 ? "has" : "have"} a license that
          changes.
        </p>
      )}
      {confirmed.map(({ id, name, terms }) => (
        <Part key={id ?? name} title="License Becomes Confirmed">
          <Subject glyph="license" name={name} />
          <LicenseTerms terms={terms} hasNotes hasQuotes />
        </Part>
      ))}
      <Changes title="Set by a Person" changes={changes.filter((change) => change.isPersonal)} />
      <Changes title="Other Changes" changes={changes.filter((change) => !change.isPersonal)} />
      {moreChanges > 0 && <p className="quiet">{formatNumber(moreChanges)} More Changes</p>}
      {changes.length === 0 && confirmed.length === 0 && <p className="quiet">No Changes</p>}
      {leftOut.length > 0 && (
        <Part title="Left Out of the Sidecar">
          <ul>
            {leftOut.map(({ path, reason }, index) => (
              // One path can be there for several reasons, and the list never changes.
              // biome-ignore lint/suspicious/noArrayIndexKey: The place is all that tells them apart.
              <li key={index} className="change">
                <Name>{path}</Name>
                <span className="quiet">{LEFT_OUT_LABELS[reason]}</span>
              </li>
            ))}
          </ul>
          {moreLeftOut > 0 && <p className="quiet">{formatNumber(moreLeftOut)} More</p>}
        </Part>
      )}
    </>
  );
}

function Part({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section>
      <h4>{title}</h4>
      {children}
    </section>
  );
}

interface ChangesProps {
  readonly title: string;
  readonly changes: readonly ForetoldChange[];
}

function Changes({ title, changes }: ChangesProps) {
  if (changes.length === 0) return null;
  return (
    <Part title={title}>
      <ul>
        {changes.map((change, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: The list never changes.
          <ChangeRow key={index} change={change} />
        ))}
      </ul>
    </Part>
  );
}

function ChangeRow({ change }: { readonly change: ForetoldChange }) {
  const { subject, label, from, to, isList } = wordChange(change);
  return (
    <li className="change">
      <span className="change-of">
        {label}
        {subject !== null && (
          <span className="quiet">
            <Name>{subject}</Name>
          </span>
        )}
      </span>
      <span className={isList ? "change-values" : "change-values change-step"}>
        {isList ? (
          <>
            {from !== null && <Value label="Removed" text={from} />}
            {to !== null && <Value label="Added" text={to} />}
          </>
        ) : (
          <>
            <Value text={from} />{" "}
            <span className="change-to">
              <span aria-hidden="true">→</span>
              <span className="unseen"> Becomes </span>
              <Value text={to} />
            </span>
          </>
        )}
      </span>
    </li>
  );
}

/** The text comes from outside, so what would turn it around is written out (AC-U75). */
function Value({ label, text }: { readonly label?: string; readonly text: string | null }) {
  return (
    <span className="change-value">
      {label !== undefined && <span className="quiet">{label} </span>}
      {text === null ? <span className="quiet">None</span> : <Name>{markDirections(text)}</Name>}
    </span>
  );
}
