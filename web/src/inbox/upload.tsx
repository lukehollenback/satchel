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

import type { ApiError } from "../api.ts";
import { formatCount, formatNumber, formatSize } from "../words.ts";
import { draggedFiles, takeChosen, takeDropped } from "./chosen-files.ts";
import type { Tell } from "./item-actions.tsx";
import { Name } from "./item-frame.tsx";
import { uploads } from "./page-uploads.ts";
import type { ChangedName, UploadProblem, UploadRow, UploadState } from "./upload-queue.ts";
import type { UploadView } from "./uploads.ts";
import "./upload.css";

const MAX_NAMES_TOLD = 5;

type RunningView = Extract<UploadView, { readonly kind: "upload" }>;

/** Takes what is dropped or chosen, and shows how it arrives (spec §11.3). */
export function Upload({ tell }: { readonly tell: Tell }) {
  const views = useSyncExternalStore(uploads.subscribe, uploads.get);
  const isOver = useDrop();
  const choose = useRef<HTMLButtonElement>(null);
  useOutcomes(views, tell);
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

/** Tells how uploads ended, also those that ended while another page was shown. */
function useOutcomes(views: readonly UploadView[], tell: Tell): void {
  useEffect(() => {
    const ended = views.filter(hasEnded);
    if (ended.length === 0) return;
    tell(ended.map((view) => <Outcome key={view.key} view={view} />));
    for (const { key } of ended) uploads.forget(key);
  }, [views, tell]);
}

function hasEnded(view: UploadView): view is RunningView {
  return view.kind === "upload" && ["added", "cancelled"].includes(view.state.phase);
}

function Outcome({ view: { state, emptyFolders } }: { readonly view: RunningView }) {
  const { phase, names, renamed } = state;
  if (phase === "cancelled") {
    return (
      <span className="outcome">
        The upload of <Names names={names} /> was cancelled, so nothing was added.
      </span>
    );
  }
  return (
    <span className="outcome">
      <Names names={names} /> {names.length === 1 ? "was" : "were"} uploaded. The import goes on by
      itself and shows under Recent Activity. <Renamed names={renamed} />{" "}
      {emptyFolders > 0 &&
        `${formatCount(emptyFolders, "empty folder")} ${emptyFolders === 1 ? "was" : "were"} left out.`}
    </span>
  );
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

function UploadPart({ view, focusAfter }: UploadPartProps) {
  const part = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const leaving = part.current;
    const next = focusAfter.current;
    return () => {
      if (leaving?.contains(document.activeElement)) next?.focus();
    };
  }, [focusAfter]);
  const id = useId();
  const { title, body, actions } = describe(view, () => part.current?.focus());
  return (
    // biome-ignore lint/a11y/useSemanticElements: A fieldset is for a form.
    <div ref={part} className="one" role="group" aria-labelledby={id} tabIndex={-1}>
      <h3 id={id}>{title}</h3>
      {body}
      <div className="acts">{actions}</div>
    </div>
  );
}

interface Description {
  readonly title: ReactNode;
  readonly body: ReactNode;
  readonly actions: ReactNode;
}

/** `keepFocus` is for a button that goes away when it is used. */
function describe(view: UploadView, keepFocus: () => void): Description {
  const { key } = view;
  const close = <Button label="Close" onClick={() => uploads.forget(key)} />;
  const cancel = <Button label="Cancel" onClick={() => uploads.cancel(key)} />;
  switch (view.kind) {
    case "reading":
      return { title: "Reading what you chose", body: null, actions: cancel };
    case "empty":
      return {
        title: "There is nothing to upload",
        body: <p>Only files can be uploaded, and the folder has none.</p>,
        actions: close,
      };
    case "unreadable":
      return {
        title: "Nothing was uploaded",
        body: <Unreadable paths={view.folders} />,
        actions: close,
      };
    case "upload":
      return describeUpload(view, { keepFocus, close, cancel });
  }
}

interface Actions {
  readonly keepFocus: () => void;
  readonly close: ReactNode;
  readonly cancel: ReactNode;
}

function describeUpload(view: RunningView, { keepFocus, close, cancel }: Actions): Description {
  const { key, state, emptyFolders, isInLine } = view;
  const { phase, problem, files, renamed } = state;
  const goOn = (index?: number): void => {
    keepFocus();
    uploads.goOn(key, index);
  };
  const isRefused = problem?.kind === "refused";
  const label = isInLine ? null : labelOfGoOn(state);
  const listed = state.rows.filter((row) => row.state === "failed").length;
  return {
    title: <Title view={view} />,
    body: (
      <>
        {problem !== null && <Problem problem={problem} />}
        {!isRefused && <Progress state={state} />}
        {emptyFolders > 0 && (
          <p className="quiet">
            {formatCount(emptyFolders, "empty folder")} {emptyFolders === 1 ? "is" : "are"} left
            out, because only files can be uploaded.
          </p>
        )}
        {renamed.length > 0 && (
          <p className="quiet">
            <Renamed names={renamed} />
          </p>
        )}
        {!isRefused && phase !== "new" && phase !== "opening" && (
          <Rows state={state} canSend={!isInLine} sendAgain={goOn} />
        )}
        {files.failed > listed && (
          <p className="quiet">
            {formatCount(files.failed, "file")} failed. Only the first {listed} are listed.
          </p>
        )}
      </>
    ),
    actions: (
      <>
        {label !== null && <Button label={label} isMain onClick={() => goOn()} />}
        {isRefused ? close : phase !== "adding" && cancel}
      </>
    ),
  };
}

/** What the main button says, or null when there is nothing for a person to start. */
function labelOfGoOn({ phase, problem, files }: UploadState): string | null {
  switch (problem?.kind) {
    case "refused":
    case "not-added":
      return "Try Again";
    case "held":
    case "failing":
      return "Go On";
    case "lost":
      return "Start Over";
    default:
      return phase === "stopped" && files.failed > 1 ? "Send All Again" : null;
  }
}

function Title({ view: { state, isInLine } }: { readonly view: RunningView }) {
  const { phase, problem } = state;
  const names = <Names names={state.names} />;
  if (isInLine || phase === "new") return <>{names} waits for another upload</>;
  if (problem?.kind === "refused") {
    return (
      <>
        {names} {state.names.length === 1 ? "was" : "were"} not uploaded
      </>
    );
  }
  if (phase === "opening") return <>Checking the names of {names}</>;
  if (phase === "adding") return <>Adding {names}</>;
  if (phase === "sending") return <>Uploading {names}</>;
  return <>The upload of {names} needs you</>;
}

function Problem({ problem: { kind, error } }: { readonly problem: UploadProblem }) {
  return (
    <div role="alert">
      <p className="bad">{describeProblem(kind, error)}</p>
      {error.names !== undefined && (
        <ul className="refused">
          {error.names.items.map(({ path, message }) => (
            <li key={path}>{message}</li>
          ))}
          {error.names.more > 0 && <li>and {formatNumber(error.names.more)} more</li>}
        </ul>
      )}
      {error.code === "too_large" && (
        <p>Upload less at a time, or make an archive of a folder with many files.</p>
      )}
    </div>
  );
}

function describeProblem(kind: UploadProblem["kind"], error: ApiError): string {
  if (error.code === "login_required") {
    return "Your session has ended. What has arrived stays for an hour. Log in and go on.";
  }
  if (kind === "held") return `${error.message} What has arrived stays for an hour. Then go on.`;
  if (kind === "failing") {
    return "Several files failed in a row, so no further file is sent. The reasons are below.";
  }
  if (error.names === undefined) return error.message;
  const isOne = error.names.items.length === 1;
  const what = isOne ? "This name" : "These names";
  return kind === "refused"
    ? `${what} cannot be taken, so nothing was sent.`
    : `${what} cannot be taken any more, so nothing was added.`;
}

function Progress({ state: { phase, files, bytes } }: { readonly state: UploadState }) {
  if (phase === "new" || phase === "opening") {
    return <p className="quiet">{describeAmount(files.total, bytes.total)}</p>;
  }
  return (
    <>
      <p className="quiet">
        {formatNumber(files.arrived)} of {formatCount(files.total, "file")} arrived,{" "}
        {formatSize(bytes.sent)} of {formatSize(bytes.total)} sent
      </p>
      {files.total > 1 && <Bar label="The whole upload" {...bytes} />}
    </>
  );
}

function describeAmount(files: number, bytes: number): string {
  return `${formatCount(files, "file")}, ${formatSize(bytes)}`;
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

interface RowsProps {
  readonly state: UploadState;
  readonly canSend: boolean;
  readonly sendAgain: (index: number) => void;
}

function Rows({ state: { rows }, canSend, sendAgain }: RowsProps) {
  if (rows.length === 0) return null;
  return (
    <ul className="files" aria-label="Files">
      {rows.map((row) => (
        <li key={row.index}>
          <Name>{row.path}</Name>
          <span className={row.state === "failed" ? "bad" : "quiet"}>{describeRow(row)}</span>
          {row.state === "sending" && (
            <Bar label={`Progress of ${row.path}`} sent={row.sent} total={row.size} />
          )}
          {row.error !== null && (
            <p>
              {row.error.message}{" "}
              {canSend && (
                <button type="button" className="plain" onClick={() => sendAgain(row.index)}>
                  Send Again
                </button>
              )}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

function describeRow({ state, sent, size }: UploadRow): string {
  switch (state) {
    case "waiting":
      return `Waiting, ${formatSize(size)}`;
    case "sending":
      return `${formatSize(sent)} of ${formatSize(size)}`;
    case "arrived":
      return `Arrived, ${formatSize(size)}`;
    case "failed":
      return "Failed";
  }
}

function Unreadable({ paths }: { readonly paths: readonly string[] }) {
  return (
    <div role="alert">
      <p className="bad">
        The browser cannot read {paths.length === 1 ? "this" : "these"}, so nothing was sent. Check
        who may read it, and drop everything again.
      </p>
      <ul className="refused">
        {paths.slice(0, MAX_NAMES_TOLD).map((path) => (
          <li key={path}>
            <Name>{path}</Name>
          </li>
        ))}
        {paths.length > MAX_NAMES_TOLD && (
          <li>and {formatNumber(paths.length - MAX_NAMES_TOLD)} more</li>
        )}
      </ul>
    </div>
  );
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

interface ButtonProps {
  readonly label: string;
  readonly isMain?: boolean;
  readonly onClick: () => void;
}

function Button({ label, isMain = false, onClick }: ButtonProps) {
  return (
    <button type="button" className={isMain ? "act" : "plain"} onClick={onClick}>
      {label}
    </button>
  );
}
