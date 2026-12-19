import { type RefObject, useState } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { Glyph } from "../glyph.tsx";
import { CopyMissing } from "../license-state.tsx";
import { formatTime } from "../words.ts";
import { AddCopy } from "./add-copy.tsx";
import { Comparison } from "./comparison.tsx";
import { fileAddress } from "./file-address.ts";
import type { LicenseDraft } from "./license-draft.ts";
import { PlainText } from "./plain-text.tsx";
import { Problem } from "./problem.tsx";
import { problemOf, useChange } from "./use-change.ts";

type Copy = LicenseDetailsView["copies"][number];
type Visit = NonNullable<LicenseDetailsView["lastVisit"]>;

/** Which copy is shown. It holds until there is a newer one. */
interface View {
  readonly newestId: string | undefined;
  /** Null for the newest one. */
  readonly copyId: string | null;
  readonly isCompared: boolean;
}

/** A text that the person does not know yet is shown with what is different in it. */
function viewOf(newest: Copy | undefined, knownIds: ReadonlySet<string>): View {
  const isNews = newest !== undefined && !knownIds.has(newest.id);
  return { newestId: newest?.id, copyId: null, isCompared: isNews };
}

/** What came of adding a text. It is over when there is a newer copy than that one. */
interface Result {
  readonly copyId: string;
  readonly text: string;
}

export interface CopySectionProps {
  readonly license: LicenseDetailsView;
  readonly draft: LicenseDraft;
  /** Takes the field for a text while there is one, for who leads a person there. */
  readonly field: RefObject<HTMLTextAreaElement | null>;
  readonly onSaved: (copyId: string) => void;
}

/** The text of the license, in the same two fields on every page (spec §7.1, AC-L17). */
export function CopySection({ license, draft, field, onSaved }: CopySectionProps) {
  const { copies } = license;
  const newest = copies[0];
  const [view, setView] = useState(() => viewOf(newest, draft.known.copyIds));
  const [isAdding, setIsAdding] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  // Another text is what the person waited for, whatever they looked at before (AC-U34).
  if (view.newestId !== newest?.id) setView(viewOf(newest, draft.known.copyIds));

  const index = Math.max(
    copies.findIndex((copy) => copy.id === view.copyId),
    0,
  );
  const copy = copies[index];
  const older = copies[index + 1];
  const isResultOld = result !== null && copies.findIndex(({ id }) => id === result.copyId) > 0;
  // What was typed stays, also when a copy came from elsewhere meanwhile (AC-U33).
  const isAddShown = copy === undefined || isAdding || draft.text !== "";

  const saved = (copyId: string, isNew: boolean): void => {
    if (isNew) onSaved(copyId);
    setView({ ...view, copyId: null, isCompared: false });
    setIsAdding(false);
    setResult({
      copyId,
      text: isNew ? "Copy Saved" : "The newest copy has this text already.",
    });
  };

  return (
    <section className="glass card copy-section" aria-labelledby="copy" tabIndex={-1}>
      <h2 id="copy">Copy</h2>
      <dl className="rows">
        <div className="kv">
          <dt>Source</dt>
          <dd>
            <Source license={license} copy={copy} />
          </dd>
        </div>
        <div className="kv">
          <dt>Saved</dt>
          <dd>
            {copy === undefined ? (
              <CopyMissing />
            ) : (
              <Versions
                copies={copies}
                shownId={copy.id}
                onChoose={(copyId) => setView({ ...view, copyId, isCompared: false })}
              />
            )}
          </dd>
          {copy !== undefined && <dd className="end">{ORIGINS[copy.source]}</dd>}
        </div>
        {license.url !== null && <Visits license={license} onCheck={() => setResult(null)} />}
      </dl>
      {copy !== undefined && <CopyText copy={copy} />}
      <div className="copy-acts">
        {typeof copy?.text === "string" && typeof older?.text === "string" && (
          <button
            type="button"
            className="plain unfolds"
            aria-expanded={view.isCompared}
            onClick={() => setView({ ...view, isCompared: !view.isCompared })}
          >
            Compare with Previous
          </button>
        )}
        {!isAddShown && (
          <button
            type="button"
            className="plain"
            onClick={() => {
              setResult(null);
              setIsAdding(true);
            }}
          >
            Add Copy
          </button>
        )}
        <p role="status" className="ok">
          {isResultOld ? null : result?.text}
        </p>
      </div>
      {view.isCompared && typeof copy?.text === "string" && typeof older?.text === "string" && (
        <Comparison
          before={older.text}
          after={copy.text}
          title={`Changes Since ${formatTime(older.takenAt)}`}
        />
      )}
      {isAddShown && (
        <AddCopy
          licenseId={license.id}
          draft={draft}
          field={field}
          takesFocus={isAdding}
          onStart={() => setResult(null)}
          onSaved={saved}
        />
      )}
    </section>
  );
}

/** Where the text that is shown is from, or where one can be found when there is none. */
function Source({
  license: { url, uses },
  copy,
}: {
  readonly license: LicenseDetailsView;
  readonly copy: Copy | undefined;
}) {
  const address = copy === undefined ? url : copy.url;
  const fileId = copy?.fileId ?? null;
  // The address of the license is none of the text, which can be from anywhere (AC-U76).
  if (fileId === null && address === null) {
    return <span className="quiet">{copy === undefined ? "None" : ORIGINS[copy.source]}</span>;
  }
  const pack = uses.find(({ documents }) => documents.some((file) => file.fileId === fileId));
  const path = pack?.documents.find((file) => file.fileId === fileId)?.path;
  return (
    <>
      {fileId !== null && (
        <span className="facts">
          <a href={fileAddress(fileId)} download dir="auto">
            {path ?? "Pack File"}
          </a>
          {pack !== undefined && (
            <span className="chip">
              <Glyph name="pack" />
              <bdi>{pack.name}</bdi>
            </span>
          )}
        </span>
      )}
      {address !== null && (
        <a href={address} target="_blank" rel="noreferrer">
          {address}
        </a>
      )}
    </>
  );
}

/** How a copy came here. */
const ORIGINS: Readonly<Record<Copy["source"], string>> = {
  web_page: "Web Page",
  pack_file: "Pack File",
  person: "Added by Hand",
  sidecar: "Sidecar",
};

interface VersionsProps {
  readonly copies: readonly Copy[];
  readonly shownId: string;
  readonly onChoose: (copyId: string) => void;
}

/** When the text was taken. With several copies, each can be chosen by that. */
function Versions({ copies, shownId, onChoose }: VersionsProps) {
  const [newest, ...others] = copies;
  if (others.length === 0) return newest && formatTime(newest.takenAt);
  return (
    <select aria-label="Copy" value={shownId} onChange={(event) => onChoose(event.target.value)}>
      {copies.map((copy) => (
        <option key={copy.id} value={copy.id}>
          {formatTime(copy.takenAt)}
          {copy === newest && " (Newest)"}
        </option>
      ))}
    </select>
  );
}

function CopyText({ copy: { text } }: { readonly copy: Copy }) {
  // The file itself is the source above.
  if (text === null) return <p className="copy-note">This copy is a file that holds no text.</p>;
  return <PlainText label="Copy" text={text} />;
}

const OUTCOMES: Readonly<Record<Visit["outcome"], string>> = {
  saved: "New Copy",
  unchanged: "Same Text",
  refused: "Refused",
  failed: "Failed",
};

/** When the page at the address was last read, and what came of it (AC-L30, AC-U34). */
function Visits({
  license: { id, isVisitPending, lastVisit },
  onCheck,
}: {
  readonly license: LicenseDetailsView;
  readonly onCheck: () => void;
}) {
  const check = useChange({ send: () => sendJson("POST", `/licenses/${id}/check`, {}) });
  const isChecking = isVisitPending || check.isPending;
  return (
    <div className="kv">
      <dt>Last Check</dt>
      <dd>
        <div role="status" className="facts">
          {isVisitPending ? "Checking…" : <LastVisit visit={lastVisit} />}
        </div>
        <Problem text={problemOf(check.error)} />
      </dd>
      <dd className="end">
        <button
          type="button"
          className="plain"
          // A button that is disabled loses the focus, and it can be needed again.
          aria-disabled={isChecking}
          onClick={() => {
            if (isChecking) return;
            onCheck();
            check.make(undefined);
          }}
        >
          Check for Changes
        </button>
      </dd>
    </div>
  );
}

function LastVisit({ visit }: { readonly visit: Visit | null }) {
  if (visit === null) return "Never";
  const { at, outcome, reason } = visit;
  return (
    <>
      <time dateTime={at}>{formatTime(at)}</time>
      <strong>{OUTCOMES[outcome]}</strong>
      {reason !== null && <span className="quiet">{reason}</span>}
    </>
  );
}
