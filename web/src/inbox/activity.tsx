import { type ReactNode, useEffect, useId, useReducer, useState } from "react";

import type { Activity } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import type { GlyphName } from "../glyphs.ts";
import { useActivity } from "../live.ts";
import { Link } from "../navigation.tsx";
import { NOTICES } from "../notice-words.ts";
import { formatCount, formatNumber, formatTime } from "../words.ts";
import { Name } from "./item-frame.tsx";

type RunningJob = Activity["running"][number];
type RecentImport = Activity["imports"][number];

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
  const { running, waiting, imports } = activity;
  useMinutes(running.length > 0);
  const isQuiet = running.length === 0 && waiting === 0 && imports.length === 0;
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
const JOB_LABELS: ReadonlyMap<RunningJob["type"], string> = new Map([
  ["import-archive", "Importing"],
  ["apply-sidecar", "Applying the Sidecar"],
  ["save-license-copy", "Reading a License Page"],
]);

/** The clock of the server can be another one, so it is told no finer than in minutes. */
function describeAge(startedAt: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(startedAt)) / MINUTE_MS);
  return minutes < 1 ? "Just Started" : formatCount(minutes, "Minute");
}

interface SubjectProps {
  readonly glyph: GlyphName;
  readonly name: string;
  readonly to?: Address;
}

function Subject({ glyph, name, to }: SubjectProps) {
  const content: ReactNode = (
    <>
      <Glyph name={glyph} />
      <bdi className="cut">{name}</bdi>
    </>
  );
  return to === undefined ? (
    <span className="chip" title={name}>
      {content}
    </span>
  ) : (
    <Link to={to} className="chip" title={name}>
      {content}
    </Link>
  );
}

/** What became of an archive that is no pack of the library now. */
const STATE_LABELS: Readonly<Record<RecentImport["state"], string>> = {
  imported: "Imported",
  failed: NOTICES["failed-import"].title,
  held: NOTICES["possible-update"].title,
  ignored: "Ignored",
  queued: "Waiting",
};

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
        <Subject glyph="pack" name={packName} to={{ page: "pack", id: packId, filter: {} }} />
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
