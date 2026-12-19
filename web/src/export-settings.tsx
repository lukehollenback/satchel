import type { SidecarExportView } from "../../src/api/contract.ts";
import { sendJson } from "./api.ts";
import { problemOf, useChange } from "./licenses/use-change.ts";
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
  const { data: last, error: unread } = query;
  const { make, isPending, error } = useChange<void, void>({
    send: () => sendJson("POST", PATH, {}),
    onSent: () => void query.refetch(),
  });
  const isBusy = isPending || isRunning(last);
  return (
    <Group title="Backup">
      <p className="setting-note">A full backup has the data folder too.</p>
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
          <span role="alert" className="no">
            {/* What was read stays, and that Satchel is gone is told for the whole page. */}
            {problemOf(error) ?? (last === undefined ? problemOf(unread) : null)}
          </span>
        </Setting>
        {last === null && <Setting name="Last Export">None</Setting>}
        {last !== undefined && last !== null && <LastExport last={last} />}
      </dl>
      {last !== undefined && last !== null && last.leftOut.length > 0 && <LeftOut last={last} />}
    </Group>
  );
}

function LastExport({ last }: { readonly last: Export }) {
  const { finishedAt, done, total, written, unchanged, originals, leftOut, moreLeftOut } = last;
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
        <span>{formatNumber(written)} Written</span>
        <span>{formatNumber(unchanged)} Unchanged</span>
        <span>{formatCount(originals, "Original")} Kept</span>
        <span>{formatNumber(leftOut.length + moreLeftOut)} Left Out</span>
      </Setting>
    </>
  );
}

/** Packs whose sidecar an export may not replace or cannot write. */
function LeftOut({ last: { leftOut, moreLeftOut } }: { readonly last: Export }) {
  return (
    <section className="left-out" aria-label="Left Out">
      <h3>Left Out</h3>
      <ul>
        {leftOut.map(({ packId, packName, reason }) => (
          <li key={packId}>
            <Subject glyph="pack" name={packName} to={{ page: "pack", id: packId, filter: {} }} />
            <span className="quiet">{reason}</span>
          </li>
        ))}
      </ul>
      {moreLeftOut > 0 && <p className="quiet">{formatNumber(moreLeftOut)} More</p>}
    </section>
  );
}
