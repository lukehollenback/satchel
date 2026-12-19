import { useState } from "react";

import type { Settings, SidecarExportView } from "../../src/api/contract.ts";
import { packWithInfo } from "./address.ts";
import { API, ApiError, isToldAbove, sendJson } from "./api.ts";
import { describeCause, type LeftOutPack } from "./export-causes.ts";
import { Glyph } from "./glyph.tsx";
import { problemOf, useChange } from "./licenses/use-change.ts";
import { Link } from "./navigation.tsx";
import { Subject } from "./notice.tsx";
import { useRead } from "./queries.ts";
import { Group, Setting } from "./setting-rows.tsx";
import { formatCount, formatNumber, formatTime } from "./words.ts";

type Export = NonNullable<SidecarExportView>;

const PATH = "/export/sidecars";
const RUNNING_MS = 1000;
/** Another page or the command line can start one. */
const IDLE_MS = 5000;

const isRunning = (last: SidecarExportView | undefined): boolean =>
  last !== undefined && last !== null && last.finishedAt === null;

/** The backup of what people and agents added, as sidecars beside the archives (spec §6.5). */
export function ExportSettings() {
  const query = useRead<SidecarExportView>(PATH, undefined, {
    isOfServer: true,
    everyMs: (data) => (isRunning(data) ? RUNNING_MS : IDLE_MS),
  });
  const { data: last, error: unread, dataUpdatedAt: readAt } = query;
  /** When nobody could say whether the last start began. Null for every other error. */
  const [lostAt, setLostAt] = useState<number | null>(null);
  const { make, isPending, error } = useChange<void, void>({
    // It is under way until the page knows of it, or the button could start a second one (AC-U208).
    send: async () => {
      setLostAt(null);
      try {
        await sendJson("POST", PATH, {});
      } catch (error) {
        const { data: now } = await query.refetch();
        if (error instanceof ApiError && error.code === "offline") {
          // Nobody heard that it began, but it did. Without knowing the last one, nothing says so.
          if (last !== undefined && now && now.startedAt !== last?.startedAt) return;
          setLostAt(Date.now());
        }
        throw error;
      }
      await query.refetch();
    },
  });
  const settings = useRead<Settings>("/settings", undefined, { isOfServer: true });
  const isBusy = isPending || isRunning(last);
  // Satchel is read again at once when it is back, which is too soon to take the error away.
  const isOver = lostAt !== null && readAt >= lostAt + RUNNING_MS;
  return (
    <Group title="Backup">
      <dl className="rows">
        <Setting name="Sidecars">
          <button
            type="button"
            className="act"
            aria-disabled={isBusy}
            onClick={() => {
              if (!isBusy) make();
            }}
          >
            Export Sidecars
          </button>
          {last?.finishedAt && last.written + last.unchanged > 0 && (
            <a className="act" href={`${API}${PATH}/download`} download>
              <Glyph name="download" />
              Download Sidecars
            </a>
          )}
          <span role="alert" className="no">
            {/* That Satchel is gone or asks for the password is told for the whole page. */}
            {(isOver ? null : problemOf(error)) ?? (isToldAbove(unread) ? null : problemOf(unread))}
          </span>
        </Setting>
        {last === null && <Setting name="Last Export">None</Setting>}
        {last !== undefined && last !== null && <LastExport last={last} />}
        {last?.finishedAt && settings.data !== undefined && (
          <Setting name="Saved In">
            <bdi>{settings.data.downloadsDir}</bdi>
          </Setting>
        )}
      </dl>
      {last !== undefined && last !== null && last.leftOut.length > 0 && <LeftOut last={last} />}
    </Group>
  );
}

function LastExport({ last }: { readonly last: Export }) {
  const { finishedAt, done, total } = last;
  return (
    <>
      {finishedAt === null ? (
        <Setting name="Running Export">
          <span>
            {formatNumber(done)} of {formatCount(total, "Pack")}
          </span>
          <progress aria-label="Exported Packs" max={Math.max(total, 1)} value={done} />
        </Setting>
      ) : (
        <Setting name="Last Export">
          <time dateTime={finishedAt}>{formatTime(finishedAt)}</time>
        </Setting>
      )}
      <Setting name="Result">
        {describeResult(last).map((text) => (
          <span key={text}>{text}</span>
        ))}
      </Setting>
    </>
  );
}

/** What there is none of is left out, unless there is nothing else to say. */
function describeResult(last: Export): readonly string[] {
  const { written, unchanged, originals, leftOut, moreLeftOut } = last;
  const left = leftOut.length + moreLeftOut;
  const texts = [
    ...(written > 0 ? [`${formatNumber(written)} Written`] : []),
    ...(unchanged > 0 ? [`${formatNumber(unchanged)} Unchanged`] : []),
    ...(originals > 0 ? [`${formatCount(originals, "Original")} Kept`] : []),
    ...(left > 0 ? [`${formatNumber(left)} Left Out`] : []),
  ];
  return texts.length > 0 ? texts : ["0 Written"];
}

/** Packs whose sidecar an export may not replace or cannot write, below each reason. */
function LeftOut({ last: { leftOut, moreLeftOut } }: { readonly last: Export }) {
  const groups = Map.groupBy(leftOut, (pack) => describeCause(pack).label);
  return (
    <section className="left-out" aria-label="Left Out">
      <h3>Left Out</h3>
      {[...groups].map(([label, packs]) => (
        <Cause key={label} label={label} packs={packs} />
      ))}
      {moreLeftOut > 0 && <p className="quiet">{formatNumber(moreLeftOut)} More</p>}
    </section>
  );
}

interface CauseProps {
  readonly label: string;
  readonly packs: readonly LeftOutPack[];
}

function Cause({ label, packs }: CauseProps) {
  const [first] = packs;
  const to = first === undefined ? undefined : describeCause(first).to;
  return (
    <section aria-label={label}>
      <h4>{to === undefined ? label : <Link to={to}>{label}</Link>}</h4>
      <ul>
        {packs.map(({ packId, packName }) => (
          <li key={packId}>
            <Subject glyph="pack" name={packName} to={packWithInfo(packId)} />
          </li>
        ))}
      </ul>
    </section>
  );
}
