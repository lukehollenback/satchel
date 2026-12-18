import { useState } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { formatTime } from "../words.ts";
import { AddCopy } from "./add-copy.tsx";
import { Comparison } from "./comparison.tsx";
import { fileAddress } from "./file-address.ts";
import type { LicenseDraft } from "./license-draft.ts";
import { Problem } from "./problem.tsx";
import { problemOf, useChange } from "./use-change.ts";

type Copy = LicenseDetailsView["copies"][number];

export interface CopySectionProps {
  readonly license: LicenseDetailsView;
  readonly draft: LicenseDraft;
  readonly onSaved: (copyId: string) => void;
}

/** The text of the license, in the same two fields on every page (spec §7.1, AC-L17). */
export function CopySection({ license, draft, onSaved }: CopySectionProps) {
  const { copies } = license;
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [firstId] = useState(copies[0]?.id);
  const [isCompared, setIsCompared] = useState<boolean | null>(null);
  const [isAdding, setIsAdding] = useState(false);
  const [result, setResult] = useState<string | null>(null);

  const index = Math.max(
    copies.findIndex((copy) => copy.id === chosenId),
    0,
  );
  const copy = copies[index];
  const older = copies[index + 1];
  // Another text that came while the page is open is what the person waited for (AC-U34).
  const isNews = index === 0 && firstId !== undefined && copy?.id !== firstId;
  const isComparing = isCompared ?? isNews;
  // What was typed stays, also when a copy came from elsewhere meanwhile (AC-U33).
  const isAddShown = copy === undefined || isAdding || draft.text !== "";

  const saved = (copyId: string, isNew: boolean): void => {
    if (isNew) onSaved(copyId);
    setChosenId(null);
    setIsCompared(null);
    setIsAdding(false);
    setResult(
      isNew ? "The copy is saved." : "The newest copy has this text already, so nothing was added.",
    );
  };

  return (
    <section aria-labelledby="copy">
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
              <span className="warn">Copy missing</span>{" "}
              <span className="quiet">{adviceFor(license)}</span>
            </p>
          ) : (
            <>
              {copies.length > 1 && (
                <label className="versions">
                  Show the Copy of
                  <select
                    value={copy.id}
                    onChange={(event) => {
                      setChosenId(event.target.value);
                      setIsCompared(false);
                    }}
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
                    aria-expanded={isComparing}
                    onClick={() => setIsCompared(!isComparing)}
                  >
                    {isComparing ? "Hide the Comparison" : "Compare With the Copy Before"}
                  </button>
                  {isComparing && (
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
          <p role="status" className="good">
            {result}
          </p>
          {license.url !== null && <Visits license={license} />}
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

/** Where the text that is shown is from, or where one can be found. */
function Source({
  license: { url, uses },
  copy,
}: {
  readonly license: LicenseDetailsView;
  readonly copy: Copy | undefined;
}) {
  const address = copy?.url ?? url;
  const fileId = copy?.fileId ?? null;
  const pack = uses.find(({ documents }) => documents.some((file) => file.fileId === fileId));
  const path = pack?.documents.find((file) => file.fileId === fileId)?.path;
  if (fileId === null && address === null) {
    return <span className="quiet">No address is known for this license.</span>;
  }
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

/** The whole text as it was saved, and never as a page (AC-L15). */
function CopyText({ copy: { text } }: { readonly copy: Copy }) {
  if (text === null) {
    return (
      <p>
        This copy is a file that Satchel cannot show as text. Save it from the source above to read
        it.
      </p>
    );
  }
  return (
    // It scrolls, so the keyboard has to reach it.
    // biome-ignore lint/a11y/noNoninteractiveTabindex: See above.
    <div className="copy-text" role="document" aria-label="Copy" tabIndex={0} dir="auto">
      {text}
    </div>
  );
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
function Visits({ license }: { readonly license: LicenseDetailsView }) {
  const { id, isVisitPending, lastVisit } = license;
  const check = useChange({ send: () => sendJson("POST", `/licenses/${id}/check`, {}) });
  return (
    <div className="visits">
      <button
        type="button"
        className="plain"
        disabled={isVisitPending || check.isPending}
        onClick={() => check.mutate(undefined)}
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
