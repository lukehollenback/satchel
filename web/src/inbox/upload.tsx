import {
  type ChangeEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { BarButton } from "../bar-button.tsx";
import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { formatCount, formatNumber, formatSize } from "../words.ts";
import { draggedFiles, takeChosen, takeDropped } from "./chosen-files.ts";
import { Name } from "./item-frame.tsx";
import { uploads } from "./page-uploads.ts";
import type { UnitEnd } from "./unit-upload.ts";
import type { ChangedName, DropView, Hold, SendingRow, UnitRow, UploadView } from "./uploads.ts";
import "./upload.css";

const MAX_NAMES_TOLD = 5;

/** Takes what is dropped or chosen, and shows how it arrives (spec §11.3). */
export function Upload() {
  const views = useSyncExternalStore(uploads.subscribe, uploads.get);
  const isOver = useDrop();
  const choose = useRef<HTMLButtonElement>(null);
  const parts = useRef<HTMLDivElement>(null);
  useNewInView(parts, views.length);
  return (
    <section className="upload" aria-label="Upload">
      <div className={isOver ? "glass choose over" : "glass choose"}>
        <Glyph name="upload" />
        <p>{isOver ? "Let Go to Upload" : "Drop Archives, Folders or Sidecars"}</p>
        <ChooseButton label="Choose Files" button={choose} />
        <ChooseButton label="Choose Folder" isFolder />
      </div>
      <div ref={parts}>
        {views.map((view) => (
          <UploadPart key={view.key} view={view} focusAfter={choose} />
        ))}
      </div>
    </section>
  );
}

/** Files can be dropped anywhere on the page, so what becomes of them may be far below. */
function useNewInView(parts: RefObject<HTMLElement | null>, count: number): void {
  const before = useRef(count);
  useEffect(() => {
    if (count > before.current)
      parts.current?.lastElementChild?.scrollIntoView({ block: "nearest" });
    before.current = count;
  }, [parts, count]);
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
  useFocusHandedOn(part, focusAfter);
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
    <div ref={part} className="glass card one" role="group" aria-labelledby={id} tabIndex={-1}>
      <div className="with-button">
        <h3 id={id}>
          <Title view={view} />
        </h3>
        {/* Both keep their place when they are not there, so no button appears where one was. */}
        <div className={canClose ? undefined : "unused"}>
          <BarButton className="plain" onClick={() => uploads.forget(key)}>
            Close
          </BarButton>
        </div>
        {/* Always there, so that a screen reader says what appears in it. */}
        <p role="status">{describeStatus(view)}</p>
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
      {isDrop && <Details view={view} keepFocus={keepFocus} />}
    </div>
  );
}

function Title({ view }: { readonly view: UploadView }) {
  if (view.kind === "reading") return "Reading Files";
  if (view.kind === "empty") return "Nothing to Upload";
  return <Names names={view.names} />;
}

/** Its answers are at the other side than "Cancel", so one click cannot be both (AC-U116). */
function Question({ onAnswer }: { readonly onAnswer: (isYes: boolean) => void }) {
  const question = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => question.current?.focus(), []);
  return (
    // biome-ignore lint/a11y/useSemanticElements: A fieldset is for a form.
    <div ref={question} className="asks" role="group" aria-labelledby={id} tabIndex={-1}>
      <p id={id}>Cancel what is not added yet?</p>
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
    <div className="asks" role="alert">
      <p className="no">{describeHold(hold)}</p>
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
      {/* Above what comes and goes while one of them is sent again, so it stays where it is. */}
      <NotAdded view={view} keepFocus={keepFocus} />
      {phase !== "ended" && <Progress view={view} />}
      <Sending rows={view.sending} />
      {there.length > 0 && (
        <Fact label={units.total > 1 ? "Already There" : null}>
          {units.total > 1 && <FirstNames names={there} />}
          <p>
            {isFolderThere
              ? "Only names were compared, so what is new in a folder was not added."
              : "Only names were compared."}
          </p>
        </Fact>
      )}
      {renamed.length > 0 && (
        <Fact label="Renamed">
          <Renamed names={renamed} />
        </Fact>
      )}
      {(leavesFolders || emptyFolders > 0) && (
        <Fact label="Left Out">
          {leavesFolders && <p>Folders Around Archives</p>}
          {emptyFolders > 0 && <p>{formatCount(emptyFolders, "Empty Folder")}</p>}
        </Fact>
      )}
    </>
  );
}

interface FactProps {
  /** Null when what stands above says it. */
  readonly label: string | null;
  readonly children: ReactNode;
}

/** Something to know about what was dropped, which stays until it is closed. */
function Fact({ label, children }: FactProps) {
  return (
    <div className="fact-row">
      {label !== null && <h4>{label}</h4>}
      <div>{children}</div>
    </div>
  );
}

/** One word or number for each case, which is said when it changes. */
function describeStatus(view: UploadView): string | null {
  if (view.kind !== "drop") return null;
  if (view.phase === "ended") return describeOutcome(view);
  return view.phase === "running" && view.isRetrying
    ? "No Answer, Trying Again"
    : PHASE_LABELS[view.phase];
}

const PHASE_LABELS: Readonly<Record<Exclude<DropView["phase"], "ended">, string>> = {
  waiting: "Waiting",
  running: "Uploading",
  held: "Stopped",
  cancelling: "Cancelling",
};

/** Why nothing goes on, and what to do about it. */
function describeHold({ kind, error }: Hold): string {
  switch (kind) {
    case "login":
      return "Your session has ended. Log in, and then go on.";
    case "disk":
      return `${error.message} Make room, and then go on.`;
    case "failing":
      return "Several failed one after the other, so nothing more is sent.";
  }
}

const END_LABELS: Readonly<Record<UnitEnd, string>> = {
  added: "Added",
  there: "Already There",
  refused: "Refused",
  failed: "Failed",
  unsure: "Not Certain",
  cancelled: "Cancelled",
};
const ENDS = Object.keys(END_LABELS) as readonly UnitEnd[];

/**
 * How an upload ended, for one archive or folder or for many, with how many were added and how many
 * not (AC-U117, AC-U118).
 */
function describeOutcome({ units }: DropView): string {
  const { total, added } = units;
  const others = ENDS.filter((end) => end !== "added" && units[end] > 0);
  if (total === 1) return END_LABELS[others[0] ?? "added"];
  const count =
    added === total
      ? `All ${formatNumber(total)} Added`
      : `${formatNumber(added)} of ${formatNumber(total)} Added`;
  return [count, ...others.map((end) => `${formatNumber(units[end])} ${END_LABELS[end]}`)].join(
    ", ",
  );
}

function Progress({ view: { units, files, bytes } }: { readonly view: DropView }) {
  const texts = [
    ...(units.total > 1
      ? [`${formatNumber(units.added)} of ${formatNumber(units.total)} Added`]
      : []),
    ...(files.total > 1
      ? [`${formatNumber(files.arrived)} of ${formatCount(files.total, "File")}`]
      : []),
    `${formatSize(bytes.sent)} of ${formatSize(bytes.total)}`,
  ];
  return (
    <div>
      <p className="numbers">{texts.join(", ")}</p>
      <Bar label="All Files" {...bytes} />
    </div>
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
          <span className="numbers">
            {formatSize(sent)} of {formatSize(size)}
          </span>
          <Bar label={`Progress of ${path}`} sent={sent} total={size} />
        </li>
      ))}
    </ul>
  );
}

function NotAdded({ view, keepFocus }: DetailsProps) {
  const { key, phase, units, notAdded, moreNotAdded, canSendAll } = view;
  // The name and the state of the only one are above it already, so it may have nothing to add.
  const isOnly = units.total === 1;
  const rows = isOnly ? notAdded.filter(hasMore) : notAdded;
  if (rows.length === 0) return null;
  const keepsPlace = phase !== "ended" || rows.some(({ canSend }) => canSend);
  return (
    <div className="not-added">
      <ul className="files" aria-label="Not Added">
        {rows.map((row) => (
          <NotAddedRow
            key={row.index}
            row={row}
            isOnly={isOnly}
            keepsPlace={keepsPlace}
            sendAgain={() => {
              keepFocus();
              uploads.sendAgain(key, row.index);
            }}
          />
        ))}
      </ul>
      {moreNotAdded > 0 && <p className="quiet">{formatNumber(moreNotAdded)} More Not Added</p>}
      {/* Below the rows, because it goes away when only one is left to be sent. */}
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
  );
}

/** Whether a row has something besides its name and its state. */
function hasMore({ state, error, canSend }: UnitRow): boolean {
  return canSend || state === "unsure" || (error !== null && state !== "there");
}

interface NotAddedRowProps {
  readonly row: UnitRow;
  readonly isOnly: boolean;
  /** Whether a row below it has a button, or may get one. */
  readonly keepsPlace: boolean;
  readonly sendAgain: () => void;
}

/** It stays in the list when it is sent again, so that nothing moves under the pointer (AC-U116). */
function NotAddedRow({ row, isOnly, keepsPlace, sendAgain }: NotAddedRowProps) {
  const { name, state } = row;
  const isMore = hasMore(row);
  // What it said and had before it was sent again. Unseen, that keeps the height of the row.
  const [before, setBefore] = useState(row);
  if (isMore && before !== row) setBefore(row);
  const more = isMore ? row : keepsPlace ? before : null;
  const unused = isMore ? undefined : "unused";
  return (
    <li>
      {!isOnly && (
        <>
          <Name>{name}</Name>
          <span className={isGood(state) ? "quiet" : "no"}>{UNIT_LABELS[state]}</span>
        </>
      )}
      {state === "unsure" && <p>It may have been added. Look under Recent Activity.</p>}
      {more !== null && more.error !== null && state !== "there" && (
        <p className={unused}>{more.error.message}</p>
      )}
      {more?.canSend && (
        <div className={unused}>
          <BarButton className="plain" onClick={sendAgain}>
            Send Again
          </BarButton>
        </div>
      )}
    </li>
  );
}

const UNIT_LABELS: Readonly<Record<UnitRow["state"], string>> = {
  ...END_LABELS,
  waiting: "Waiting",
  opening: "Sending Again",
  sending: "Sending Again",
  adding: "Sending Again",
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
      {others.length > 0 && ` and ${formatNumber(others.length)} More`}
    </>
  );
}

/** The first names, and how many there are besides those. */
function FirstNames({ names }: { readonly names: readonly string[] }) {
  return (
    <ul className="names">
      {names.slice(0, MAX_NAMES_TOLD).map((name) => (
        <li key={name}>
          <Name>{name}</Name>
        </li>
      ))}
      <More count={names.length - MAX_NAMES_TOLD} />
    </ul>
  );
}

/** Names that some disk cannot hold, and what they are now (AC-U81). */
function Renamed({ names }: { readonly names: readonly ChangedName[] }) {
  return (
    <ul className="names">
      {names.slice(0, MAX_NAMES_TOLD).map(({ from, to }) => (
        <li key={from}>
          <Name>{from}</Name> → <Name>{to}</Name>
        </li>
      ))}
      <More count={names.length - MAX_NAMES_TOLD} />
    </ul>
  );
}

function More({ count }: { readonly count: number }) {
  return count > 0 && <li className="quiet">{formatNumber(count)} More</li>;
}
