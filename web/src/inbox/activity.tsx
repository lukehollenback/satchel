import { useEffect, useId, useReducer, useState } from "react";
import type { Activity } from "../../../src/api/contract.ts";
import { packWithInfo } from "../address.ts";
import { useActivity } from "../live.ts";
import { Subject } from "../notice.tsx";
import { NOTICES } from "../notice-words.ts";
import { formatCount, formatNumber, formatTime } from "../words.ts";
import { Name } from "./item-frame.tsx";

type RunningJob = Activity["running"][number];
type RecentImport = Activity["imports"][number];
type FailedRestore = Activity["failedRestores"][number];

const MINUTE_MS = 60_000;

/** What Satchel does now and did lately (AC-U40). It follows by itself. */
export function RecentActivity() {
  const id = useId();
  const { activity } = useActivity();
  return (
    <section className="glass card" aria-labelledby={id}>
      <h2 id={id}>Recent Activity</h2>
      {activity !== null && <ActivityLists activity={activity} />}
    </section>
  );
}

function ActivityLists({ activity }: { readonly activity: Activity }) {
  const { running, waiting } = activity;
  const ended = listEnded(activity);
  useMinutes(running.length > 0);
  const isQuiet = running.length === 0 && waiting === 0 && ended.length === 0;
  if (isQuiet) return <p className="quiet nothing-to-do">No Imports Yet</p>;
  return (
    <ul className="log">
      {running.map((job) => (
        <li key={job.id}>
          {job.archive !== null && <Subject glyph="archive" name={job.archive.path} />}
          <span>{JOB_LABELS.get(job.type) ?? "Working"}</span>
          <span className="numbers">{describeAge(job.startedAt)}</span>
        </li>
      ))}
      {waiting > 0 && <li>{formatNumber(waiting)} Waiting</li>}
      {ended.map((entry) =>
        "archiveId" in entry ? (
          <ImportLine key={entry.archiveId} entry={entry} />
        ) : (
          <FailedRestoreLine key={`restore ${entry.packId}`} entry={entry} />
        ),
      )}
    </ul>
  );
}

/** Imports and failed restores in one list, the newest first. */
function listEnded({
  imports,
  failedRestores,
}: Activity): readonly (RecentImport | FailedRestore)[] {
  const endOf = (entry: RecentImport | FailedRestore): string =>
    "archiveId" in entry ? entry.finishedAt : entry.failedAt;
  return [...imports, ...failedRestores].sort(
    (a, b) => Date.parse(endOf(b)) - Date.parse(endOf(a)),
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
const JOB_LABELS: ReadonlyMap<RunningJob["type"], string> = new Map([
  ["import-archive", "Importing"],
  ["apply-sidecar", "Applying the Sidecar"],
  ["restore-sidecar", "Restoring"],
  ["export-sidecars", "Exporting Sidecars"],
  ["save-license-copy", "Reading a License Page"],
]);

/** The clock of the server can be another one, so it is told no finer than in minutes. */
function describeAge(startedAt: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(startedAt)) / MINUTE_MS);
  return minutes < 1 ? "Just Started" : formatCount(minutes, "Minute");
}

/** What became of an archive that is no pack of the library now. */
const STATE_LABELS: Readonly<Record<RecentImport["state"], string>> = {
  imported: "Imported",
  failed: NOTICES["failed-import"].title,
  held: NOTICES["possible-update"].title,
  ignored: "Ignored",
  queued: "Waiting",
};

function FailedRestoreLine({ entry }: { readonly entry: FailedRestore }) {
  const { packId, packName, failedAt, error } = entry;
  return (
    <li>
      <Subject glyph="pack" name={packName} to={packWithInfo(packId)} />
      <span className="no">Restore Failed</span>
      <span className="numbers">
        <time dateTime={failedAt}>{formatTime(failedAt)}</time>
      </span>
      <p>{error}</p>
    </li>
  );
}

function ImportLine({ entry }: { readonly entry: RecentImport }) {
  const id = useId();
  const [isOpen, setOpen] = useState(false);
  const { archiveId, state, path, packId, packName, error, finishedAt, assets } = entry;
  const { warnings, warningCount } = entry;
  const more = warningCount - warnings.length;
  const isPack = state === "imported" && packId !== null && packName !== null;
  return (
    <li>
      {isPack ? (
        <Subject glyph="pack" name={packName} to={packWithInfo(packId)} />
      ) : (
        <Subject glyph="archive" name={path} />
      )}
      <span className={state === "failed" ? "no" : undefined}>{STATE_LABELS[state]}</span>
      <span className="numbers">
        {warningCount > 0 && (
          <button
            type="button"
            className="plain"
            aria-expanded={isOpen}
            aria-controls={id}
            onClick={() => setOpen(!isOpen)}
          >
            {formatCount(warningCount, "Warning")}
          </button>
        )}
        {assets !== null && <span>{formatCount(assets, "Asset")}</span>}
        <time dateTime={finishedAt}>{formatTime(finishedAt)}</time>
      </span>
      {error !== null && <p>{error}</p>}
      {warningCount > 0 && (
        <div id={id} className="warnings" hidden={!isOpen}>
          <ul>
            {warnings.map((warning) => (
              <li key={warning}>
                <Name>{warning}</Name>
              </li>
            ))}
          </ul>
          {more > 0 && (
            <p>
              {formatNumber(more)} more are shown by <code>satchel status {archiveId}</code>.
            </p>
          )}
        </div>
      )}
    </li>
  );
}
