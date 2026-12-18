import { useEffect, useId, useReducer, useState } from "react";

import type { Activity } from "../../../src/api/contract.ts";
import { useActivity } from "../live.ts";
import { Link } from "../navigation.tsx";
import { formatCount, formatNumber } from "../words.ts";
import { Name } from "./item-frame.tsx";

type RunningJob = Activity["running"][number];
type RecentImport = Activity["imports"][number];

const MINUTE_MS = 60_000;
const TIMES = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

/** What Satchel does now and did lately (AC-U40). It follows by itself. */
export function RecentActivity() {
  const id = useId();
  const { activity } = useActivity();
  return (
    <section aria-labelledby={id}>
      <h2 id={id}>Recent Activity</h2>
      {activity !== null && <ActivityLists activity={activity} />}
    </section>
  );
}

function ActivityLists({ activity }: { readonly activity: Activity }) {
  const { running, waiting, imports } = activity;
  useMinutes(running.length > 0);
  const isQuiet = running.length === 0 && waiting === 0 && imports.length === 0;
  if (isQuiet) return <p className="quiet">Nothing was imported yet.</p>;
  return (
    <ul className="log">
      {running.map((job) => (
        <li key={job.id}>
          <span>{describeJob(job)}</span>
          <span className="quiet">{describeAge(job.startedAt)}</span>
        </li>
      ))}
      {waiting > 0 && (
        <li className="quiet">
          {formatNumber(waiting)} {running.length > 0 && "more "}
          {waiting === 1 ? "is" : "are"} waiting.
        </li>
      )}
      {imports.map((entry) => (
        <ImportLine key={entry.archiveId} entry={entry} />
      ))}
    </ul>
  );
}

/** Renders again each minute, because the time goes on when the activity stays the same (AC-U62). */
function useMinutes(isNeeded: boolean): void {
  const [, renderAgain] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!isNeeded) return;
    const timer = setInterval(renderAgain, MINUTE_MS);
    return () => clearInterval(timer);
  }, [isNeeded]);
}

/** The types are those of the server, which can have more than a person needs to tell apart. */
function describeJob({ type, archive }: RunningJob) {
  const path = archive && <Name>{archive.path}</Name>;
  if (type === "import-archive") return <>Importing {path}</>;
  if (type === "apply-sidecar") return <>Applying the sidecar of {path}</>;
  if (type === "save-license-copy") return "Reading a license page";
  return <>Working {path && <>on {path}</>}</>;
}

/** The clock of the server can be another one, so it is told no finer than in minutes. */
function describeAge(startedAt: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(startedAt)) / MINUTE_MS);
  return minutes < 1 ? "just started" : `for ${formatCount(minutes, "minute")}`;
}

function ImportLine({ entry }: { readonly entry: RecentImport }) {
  const id = useId();
  const [isOpen, setOpen] = useState(false);
  const { archiveId, error, finishedAt, assets, warnings, warningCount } = entry;
  const more = warningCount - warnings.length;
  return (
    <li>
      <span>{describeImport(entry)}</span>
      <span className="quiet">
        {assets !== null && formatCount(assets, "asset")}
        {assets !== null && warningCount === 0 && ", no warnings"}
        {warningCount > 0 && (
          <button
            type="button"
            className="plain"
            aria-expanded={isOpen}
            aria-controls={id}
            onClick={() => setOpen(!isOpen)}
          >
            {formatCount(warningCount, "warning")}
          </button>
        )}
        <time dateTime={finishedAt}>{TIMES.format(new Date(finishedAt))}</time>
      </span>
      {error !== null && <p className="quiet">{error}</p>}
      {warningCount > 0 && (
        <div id={id} className="warnings" hidden={!isOpen}>
          <ul>
            {warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
          {more > 0 && (
            <p>
              and {formatNumber(more)} more. The command <code>satchel status {archiveId}</code>{" "}
              shows all of them.
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function describeImport({ state, path, packId, packName }: RecentImport) {
  const archive = <Name>{path}</Name>;
  switch (state) {
    case "imported":
      return packId === null || packName === null ? (
        <>Imported {archive}</>
      ) : (
        <>
          Imported{" "}
          <Link to={{ page: "pack", id: packId, filter: {} }}>
            <Name>{packName}</Name>
          </Link>
        </>
      );
    case "failed":
      return <>{archive} could not be imported</>;
    case "held":
      return <>{archive} waits for your decision</>;
    case "ignored":
      return <>{archive} was ignored</>;
    case "queued":
      return <>{archive} is to be imported again</>;
  }
}
