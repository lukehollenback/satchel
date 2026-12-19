import { useState } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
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
  readonly onSaved: (copyId: string) => void;
}

/** The text of the license, in the same two fields on every page (spec §7.1, AC-L17). */
export function CopySection({ license, draft, onSaved }: CopySectionProps) {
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
      text: isNew
        ? "The copy is saved."
        : "The newest copy has this text already, so nothing was added.",
    });
  };

  return (
    <section aria-labelledby="copy" tabIndex={-1}>
      <h2 id="copy">Copy</h2>
      <dl className="fields">
        <dt>Source</dt>
        <dd>
          <Source license={license} copy={copy} />
        </dd>
        <dt>Copy</dt>
        <dd>
          {copy === undefined ? (
            <p>
              <CopyMissing /> <span className="quiet">{adviceFor(license)}</span>
            </p>
          ) : (
            <>
              {copies.length > 1 && (
                <label className="versions">
                  Show the Copy of
                  <select
                    value={copy.id}
                    onChange={(event) =>
                      setView({ ...view, copyId: event.target.value, isCompared: false })
                    }
                  >
                    {copies.map((each, place) => (
                      <option key={each.id} value={each.id}>
                        {formatTime(each.takenAt)}
                        {place === 0 && " (the newest)"}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <CopyText copy={copy} />
              <p className="quiet">{describeOrigin(copy)}.</p>
              {typeof copy.text === "string" && typeof older?.text === "string" && (
                <>
                  <button
                    type="button"
                    className="plain"
                    aria-expanded={view.isCompared}
                    onClick={() => setView({ ...view, isCompared: !view.isCompared })}
                  >
                    {view.isCompared ? "Hide the Comparison" : "Compare With the Copy Before"}
                  </button>
                  {view.isCompared && (
                    <Comparison
                      before={older.text}
                      after={copy.text}
                      title={`What Changed Since ${formatTime(older.takenAt)}`}
                    />
                  )}
                </>
              )}
            </>
          )}
          {isAddShown ? (
            <AddCopy
              licenseId={license.id}
              draft={draft}
              takesFocus={isAdding}
              onStart={() => setResult(null)}
              onSaved={saved}
            />
          ) : (
            <p>
              <button
                type="button"
                className="plain"
                onClick={() => {
                  setResult(null);
                  setIsAdding(true);
                }}
              >
                Add Another Text
              </button>
            </p>
          )}
          <p role="status" className="ok">
            {isResultOld ? null : result?.text}
          </p>
          {license.url !== null && <Visits license={license} onCheck={() => setResult(null)} />}
        </dd>
      </dl>
    </section>
  );
}

function adviceFor({ url, isVisitPending }: LicenseDetailsView): string {
  if (isVisitPending)
    return "Satchel is about to read the page. You can also add the text yourself.";
  if (url === null) return "Paste the text here, or choose a file that has it.";
  return "Open the source, copy its text and paste it here.";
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
  if (fileId === null && address === null) {
    return <span className="quiet">{describeNoAddress(copy)}</span>;
  }
  const pack = uses.find(({ documents }) => documents.some((file) => file.fileId === fileId));
  const path = pack?.documents.find((file) => file.fileId === fileId)?.path;
  return (
    <>
      {fileId !== null && (
        <p>
          <a href={fileAddress(fileId)} download dir="auto">
            {path ?? "A file of a pack"}
          </a>
          {pack !== undefined && (
            <span className="quiet">
              {" "}
              in <bdi>{pack.name}</bdi>
            </span>
          )}
        </p>
      )}
      {address !== null && (
        <p>
          <a href={address} target="_blank" rel="noreferrer">
            {address}
          </a>
        </p>
      )}
    </>
  );
}

/** The address of the license is none of the text, which can be from anywhere (AC-U76). */
function describeNoAddress(copy: Copy | undefined): string {
  switch (copy?.source) {
    case undefined:
      return "No address is known for this license.";
    case "person":
      return "Added by hand";
    case "sidecar":
      return "Came with a sidecar, without an address";
    case "pack_file":
      return "A file of a pack that is not there any more";
    case "web_page":
      return "A web page";
  }
}

function CopyText({ copy: { text } }: { readonly copy: Copy }) {
  if (text === null) {
    return (
      <p>
        This copy is a file that Satchel cannot show as text. Save it from the source above to read
        it.
      </p>
    );
  }
  return <PlainText label="Copy" text={text} />;
}

function describeOrigin({ source, takenAt }: Copy): string {
  const time = formatTime(takenAt);
  switch (source) {
    case "web_page":
      return `Saved from the web page on ${time}`;
    case "pack_file":
      return `Saved from a file of a pack on ${time}`;
    case "person":
      return `Added by hand on ${time}`;
    case "sidecar":
      return `Came with a sidecar, which has it from ${time}`;
  }
}

/** When the page at the address was last read, and what came of it (AC-L30, AC-U34). */
function Visits({
  license,
  onCheck,
}: {
  readonly license: LicenseDetailsView;
  readonly onCheck: () => void;
}) {
  const { id, isVisitPending, lastVisit } = license;
  const check = useChange({ send: () => sendJson("POST", `/licenses/${id}/check`, {}) });
  const isChecking = isVisitPending || check.isPending;
  return (
    <div className="visits">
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
      <p role="status" className="quiet">
        {isVisitPending ? "Checking…" : describeVisit(lastVisit)}
      </p>
      <Problem text={problemOf(check.error)} />
    </div>
  );
}

function describeVisit(visit: LicenseDetailsView["lastVisit"]): string {
  if (visit === null) return "The page was not checked yet.";
  const start = `Last checked on ${formatTime(visit.at)}.`;
  switch (visit.outcome) {
    case "saved":
      return `${start} A new copy was saved.`;
    case "unchanged":
      return `${start} The text is the same as that of the newest copy.`;
    case "refused":
      return `${start} The site refused. ${visit.reason ?? ""}`;
    case "failed":
      return `${start} That failed. ${visit.reason ?? ""}`;
  }
}
