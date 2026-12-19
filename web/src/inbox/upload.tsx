import {
  type ChangeEvent,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { BarButton } from "../bar-button.tsx";
import { formatCount, formatNumber, formatSize } from "../words.ts";
import { draggedFiles, takeChosen, takeDropped } from "./chosen-files.ts";
import { Name } from "./item-frame.tsx";
import { uploads } from "./page-uploads.ts";
import type { ChangedName, DropView, Hold, SendingRow, UnitRow, UploadView } from "./uploads.ts";
import "./upload.css";

const MAX_NAMES_TOLD = 5;
const LIST = new Intl.ListFormat("en");
const IMPORT_GOES_ON = "The import goes on by itself and shows under Recent Activity.";

/** Takes what is dropped or chosen, and shows how it arrives (spec §11.3). */
export function Upload() {
  const views = useSyncExternalStore(uploads.subscribe, uploads.get);
  const isOver = useDrop();
  const choose = useRef<HTMLButtonElement>(null);
  return (
    <section className={isOver ? "upload over" : "upload"} aria-label="Upload">
      <div className="choose">
        <p>
          {isOver
            ? "Let go to upload it."
            : "Drop archives, sidecars or folders anywhere on this page."}
        </p>
        <ChooseButton label="Choose Files" button={choose} />
        <ChooseButton label="Choose Folder" isFolder />
      </div>
      {views.map((view) => (
        <UploadPart key={view.key} view={view} focusAfter={choose} />
      ))}
    </section>
  );
}

/** Takes files that are dropped anywhere, and says whether some are held over the page. */
function useDrop(): boolean {
  const [isOver, setOver] = useState(false);
  useEffect(() => {
    const listening = new AbortController();
    const { signal } = listening;
    const hold = (event: DragEvent): void => {
      const dragged = draggedFiles(event);
      if (dragged === null) return;
      // Without this the browser would open the file in place of Satchel.
      event.preventDefault();
      dragged.dropEffect = "copy";
      setOver(true);
    };
    const leave = ({ relatedTarget }: DragEvent): void => {
      // It also comes between two elements of the page, and then names the next one.
      if (relatedTarget === null) setOver(false);
    };
    const drop = (event: DragEvent): void => {
      const dragged = draggedFiles(event);
      if (dragged === null) return;
      event.preventDefault();
      setOver(false);
      uploads.add(takeDropped(dragged));
    };
    addEventListener("dragover", hold, { signal });
    addEventListener("dragleave", leave, { signal });
    addEventListener("drop", drop, { signal });
    return () => listening.abort();
  }, []);
  return isOver;
}

interface ChooseButtonProps {
  readonly label: string;
  readonly isFolder?: boolean;
  readonly button?: RefObject<HTMLButtonElement | null>;
}

/** A button like the others, in place of the one that each browser draws in its own way. */
function ChooseButton({ label, isFolder = false, button }: ChooseButtonProps) {
  const input = useRef<HTMLInputElement>(null);
  const take = ({ currentTarget }: ChangeEvent<HTMLInputElement>): void => {
    if (currentTarget.files !== null) uploads.add(takeChosen(currentTarget.files));
    // So that the same files can be chosen again.
    currentTarget.value = "";
  };
  return (
    <>
      <button ref={button} type="button" className="plain" onClick={() => input.current?.click()}>
        {label}
      </button>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        // React leaves it out when it is `true`.
        webkitdirectory={isFolder ? "" : undefined}
        onChange={take}
      />
    </>
  );
}

interface UploadPartProps {
  readonly view: UploadView;
  /** Gets the focus when this goes away with it. */
  readonly focusAfter: RefObject<HTMLElement | null>;
}

/** What was dropped together, until the person closes it (AC-U118). */
function UploadPart({ view, focusAfter }: UploadPartProps) {
  const part = useRef<HTMLDivElement>(null);
  const [isAsking, setAsking] = useState(false);
  const { key } = view;
  const isDrop = view.kind === "drop";
  const canClose = view.kind === "empty" || (isDrop && view.phase === "ended");
  const canCancel = view.kind === "reading" || (isDrop && !canClose && !view.isCancelled);
  const isAsked = isAsking && canCancel;
  useLayoutEffect(() => {
    const leaving = part.current;
    const next = focusAfter.current;
    return () => {
      if (leaving?.contains(document.activeElement)) next?.focus();
    };
  }, [focusAfter]);
  // The button with the focus may be gone then, and the keyboard goes on from here.
  const keepFocus = (): void => part.current?.focus();
  useLayoutEffect(() => {
    if (!canCancel && part.current?.contains(document.activeElement)) part.current.focus();
  }, [canCancel]);

  const cancel = (): void => {
    if (isDrop && view.hasSent) setAsking(true);
    else uploads.cancel(key);
  };
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: A fieldset is for a form.
    <div ref={part} className="one" role="group" aria-labelledby={id} tabIndex={-1}>
      <div className="with-button">
        <h3 id={id}>
          <Title view={view} />
        </h3>
        {/* It keeps its place when it is not there, so no other button appears where it was. */}
        <div className={canCancel ? undefined : "unused"}>
          <BarButton className="plain" onClick={cancel}>
            Cancel
          </BarButton>
        </div>
      </div>
      {isAsked && (
        <Question
          onAnswer={(isYes) => {
            keepFocus();
            setAsking(false);
            if (isYes) uploads.cancel(key);
          }}
        />
      )}
      {isDrop && view.hold !== null && <HoldProblem hold={view.hold} keepFocus={keepFocus} />}
      {/* Always there, so that a screen reader says what appears in it. */}
      <div className="with-button">
        <p role="status">{describeStatus(view)}</p>
        {canClose && (
          <BarButton className="plain" onClick={() => uploads.forget(key)}>
            Close
          </BarButton>
        )}
      </div>
      {isDrop && <Details view={view} keepFocus={keepFocus} />}
    </div>
  );
}

function Title({ view }: { readonly view: UploadView }) {
  if (view.kind === "reading") return "Reading what you chose";
  if (view.kind === "empty") return "There is nothing to upload";
  const names = <Names names={view.names} />;
  switch (view.phase) {
    case "waiting":
      return (
        <>
          {names} {view.names.length === 1 ? "waits" : "wait"} for another upload
        </>
      );
    case "running":
      return <>Uploading {names}</>;
    case "held":
      return <>The upload of {names} needs you</>;
    case "cancelling":
      return <>Cancelling the upload of {names}</>;
    case "ended":
      return <>Upload of {names}</>;
  }
}

/** Its answers are at the other side than "Cancel", so one click cannot be both (AC-U116). */
function Question({ onAnswer }: { readonly onAnswer: (isYes: boolean) => void }) {
  const question = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => question.current?.focus(), []);
  return (
    // biome-ignore lint/a11y/useSemanticElements: A fieldset is for a form.
    <div ref={question} className="asks" role="group" aria-labelledby={id} tabIndex={-1}>
      <p id={id}>Cancel what is not added yet? What was added stays.</p>
      <BarButton className="act" onClick={() => onAnswer(true)}>
        Cancel Upload
      </BarButton>
      <BarButton className="plain" onClick={() => onAnswer(false)}>
        Keep Going
      </BarButton>
    </div>
  );
}

interface HoldProblemProps {
  readonly hold: Hold;
  readonly keepFocus: () => void;
}

function HoldProblem({ hold, keepFocus }: HoldProblemProps) {
  return (
    <div role="alert">
      <p className="bad">{describeHold(hold)}</p>
      <BarButton
        className="act"
        onClick={() => {
          keepFocus();
          uploads.goOn();
        }}
      >
        Go On
      </BarButton>
    </div>
  );
}

interface DetailsProps {
  readonly view: DropView;
  /** For a button that goes away when it is used. */
  readonly keepFocus: () => void;
}

function Details({ view, keepFocus }: DetailsProps) {
  const { phase, leavesFolders, emptyFolders, renamed, there, isFolderThere, units } = view;
  return (
    <>
      {phase !== "ended" && <Progress view={view} />}
      {leavesFolders && (
        <p className="quiet">
          The archives go to the top of downloads, without the folders that they were in.
        </p>
      )}
      {there.length > 0 && units.total > 1 && (
        <p className="quiet">
          {formatCount(there.length, "name")} {wasOrWere(there.length)} in downloads already:{" "}
          <ListedNames names={there} /> Only names were compared
          {isFolderThere && ", so what is new in a folder was not added"}.
        </p>
      )}
      <NotAdded view={view} keepFocus={keepFocus} />
      <Sending rows={view.sending} />
      {emptyFolders > 0 && (
        <p className="quiet">
          {formatCount(emptyFolders, "empty folder")} {wasOrWere(emptyFolders)} left out, because
          only files can be uploaded.
        </p>
      )}
      {renamed.length > 0 && (
        <p className="quiet">
          <Renamed names={renamed} />
        </p>
      )}
    </>
  );
}

function describeStatus(view: UploadView): string | null {
  if (view.kind === "reading") return null;
  if (view.kind === "empty") return "It has no file that Satchel would import.";
  if (view.phase === "ended") return describeOutcome(view);
  return view.isRetrying ? "There was no answer. The page tries again by itself." : null;
}

function describeHold({ kind, error }: Hold): string {
  switch (kind) {
    case "login":
      return "Your session has ended. Log in, and then go on. What has arrived is not sent again.";
    case "disk":
      return `${error.message} Make room, and then go on.`;
    case "failing":
      return "Several failed one after the other, so nothing more is sent. The reasons are below.";
  }
}

/** How an upload ended, for one archive or folder or for many (AC-U117, AC-U118). */
function describeOutcome({ units, isFolderThere, isCancelled }: DropView): string {
  const { total, added, there, refused, failed, unsure } = units;
  if (total === 1) {
    if (added === 1) return `It was added. ${IMPORT_GOES_ON}`;
    if (there === 1) {
      const loss = isFolderThere ? ", so what is new in the folder was not added" : "";
      return `It was not added, because its name is in downloads already. Only the name was compared${loss}.`;
    }
    if (unsure === 1) return "Nobody can tell whether it was added.";
    return isCancelled ? "It was cancelled, so nothing was added." : "It was not added.";
  }
  const others = [
    ...(there > 0 ? [`${formatNumber(there)} ${wasOrWere(there)} there already`] : []),
    ...(refused > 0 ? [`${formatNumber(refused)} ${wasOrWere(refused)} refused`] : []),
    ...(failed > 0 ? [`${formatNumber(failed)} failed`] : []),
    ...(unsure > 0 ? [`${formatNumber(unsure)} may have been added`] : []),
  ];
  const rest = total - added;
  const count =
    rest === 0
      ? `All ${formatNumber(total)} were added.`
      : `${formatNumber(added)} of ${formatNumber(total)} ${wasOrWere(added)} added, and ${formatNumber(rest)} ${wasOrWere(rest)} not.`;
  return [
    ...(isCancelled ? ["It was cancelled."] : []),
    count,
    ...(others.length > 0 ? [`Of those, ${LIST.format(others)}.`] : []),
    ...(added > 0 ? [IMPORT_GOES_ON] : []),
  ].join(" ");
}

function wasOrWere(count: number): string {
  return count === 1 ? "was" : "were";
}

function Progress({ view: { units, files, bytes } }: { readonly view: DropView }) {
  const texts = [
    ...(units.total > 1
      ? [`${formatNumber(units.added)} of ${formatNumber(units.total)} added`]
      : []),
    ...(files.total > 1
      ? [`${formatNumber(files.arrived)} of ${formatCount(files.total, "file")} arrived`]
      : []),
    `${formatSize(bytes.sent)} of ${formatSize(bytes.total)} sent`,
  ];
  return (
    <>
      <p className="quiet">{texts.join(", ")}</p>
      <Bar label="The whole upload" {...bytes} />
    </>
  );
}

interface BarProps {
  readonly label: string;
  readonly sent: number;
  readonly total: number;
}

function Bar({ label, sent, total }: BarProps) {
  // An empty file has nothing to send, and a bar without a length would never end.
  return <progress aria-label={label} max={Math.max(total, 1)} value={total === 0 ? 1 : sent} />;
}

/** The files that are on their way, of which there are two at most (AC-U88). */
function Sending({ rows }: { readonly rows: readonly SendingRow[] }) {
  if (rows.length === 0) return null;
  return (
    <ul className="files" aria-label="Files">
      {rows.map(({ path, sent, size }) => (
        <li key={path}>
          <Name>{path}</Name>
          <span className="quiet">
            {formatSize(sent)} of {formatSize(size)}
          </span>
          <Bar label={`Progress of ${path}`} sent={sent} total={size} />
        </li>
      ))}
    </ul>
  );
}

function NotAdded({ view, keepFocus }: DetailsProps) {
  const { key, notAdded, moreNotAdded, canSendAll } = view;
  if (notAdded.length === 0) return null;
  return (
    <div className="not-added">
      <div className="with-button">
        <p className="quiet">These were not added at first.</p>
        {canSendAll && (
          <BarButton
            className="plain"
            onClick={() => {
              keepFocus();
              uploads.sendAgain(key);
            }}
          >
            Send All Again
          </BarButton>
        )}
      </div>
      <ul className="files" aria-label="Not Added">
        {notAdded.map((row) => (
          <NotAddedRow
            key={row.index}
            row={row}
            sendAgain={() => {
              keepFocus();
              uploads.sendAgain(key, row.index);
            }}
          />
        ))}
      </ul>
      {moreNotAdded > 0 && (
        <p className="quiet">
          {formatNumber(moreNotAdded)} more {wasOrWere(moreNotAdded)} not added. Only the first{" "}
          {notAdded.length} are listed.
        </p>
      )}
    </div>
  );
}

interface NotAddedRowProps {
  readonly row: UnitRow;
  readonly sendAgain: () => void;
}

function NotAddedRow({ row, sendAgain }: NotAddedRowProps) {
  const { name, state, error, canSend } = row;
  return (
    <li>
      <Name>{name}</Name>
      <span className={isGood(state) ? "quiet" : "bad"}>{UNIT_LABELS[state]}</span>
      {state === "unsure" && <p>It may have been added. Look under Recent Activity.</p>}
      {error !== null && state !== "there" && (
        <p>
          {error.message}{" "}
          {canSend && (
            <BarButton className="plain" onClick={sendAgain}>
              Send Again
            </BarButton>
          )}
        </p>
      )}
    </li>
  );
}

const UNIT_LABELS: Readonly<Record<UnitRow["state"], string>> = {
  waiting: "Waits to be sent again",
  opening: "Sent again",
  sending: "Sent again",
  adding: "Sent again",
  added: "Added",
  there: "There already",
  refused: "Refused",
  failed: "Failed",
  unsure: "Not certain",
  cancelled: "Cancelled",
};

function isGood(state: UnitRow["state"]): boolean {
  return state !== "refused" && state !== "failed" && state !== "unsure";
}

/** The first name, and how many there are besides it. */
function Names({ names }: { readonly names: readonly string[] }) {
  const [first = "", ...others] = names;
  return (
    <>
      <Name>{first}</Name>
      {others.length > 0 && ` and ${formatNumber(others.length)} more`}
    </>
  );
}

/** The first names with commas, and how many there are besides those. */
function ListedNames({ names }: { readonly names: readonly string[] }) {
  const more = names.length - MAX_NAMES_TOLD;
  return (
    <>
      {names.slice(0, MAX_NAMES_TOLD).map((name, index) => (
        <span key={name}>
          {index > 0 && ", "}
          <Name>{name}</Name>
        </span>
      ))}
      {more > 0 && ` and ${formatNumber(more)} more`}.
    </>
  );
}

/** Says which names some disk cannot hold, and what they are now (AC-U81). */
function Renamed({ names }: { readonly names: readonly ChangedName[] }) {
  if (names.length === 0) return null;
  const more = names.length - MAX_NAMES_TOLD;
  return (
    <>
      Some disks cannot hold every name, so{" "}
      {names.slice(0, MAX_NAMES_TOLD).map(({ from, to }, index) => (
        <span key={from}>
          {index > 0 && ", "}
          <Name>{from}</Name> is now <Name>{to}</Name>
        </span>
      ))}
      {more > 0 && ` and ${formatNumber(more)} more were changed`}.
    </>
  );
}
