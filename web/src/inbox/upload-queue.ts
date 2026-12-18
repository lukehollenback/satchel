import type { OpenedUploadView, OpenUploadRequest } from "../../../src/api/contract.ts";
import { normalizeRelPath } from "../../../src/paths.ts";
import { ApiError } from "../api.ts";

// One upload, from the announcement to the commit (spec §11.3). It knows neither React nor the DOM.

const MAX_SENDING = 2;
/** Up to this many files have a line each. Of more, so many that failed have one (AC-U88). */
const MAX_ROWS = 20;
/** After so many the reason is hardly the files, for example when the disk is full. */
const MAX_FAILURES_IN_A_ROW = 5;

export interface UploadFile {
  /** Its path in the upload, with the name of the folder that was chosen first. */
  readonly path: string;
  readonly data: Blob;
}

export interface SendOptions {
  readonly signal: AbortSignal;
  /** Told how many bytes are on their way so far. */
  readonly onProgress: (bytes: number) => void;
}

export type SendFile = (id: string, file: UploadFile, options: SendOptions) => Promise<void>;

/** What the server is asked for. Each one fails with an `ApiError`. */
export interface UploadRequests {
  readonly open: (files: OpenUploadRequest["files"]) => Promise<OpenedUploadView>;
  readonly send: SendFile;
  readonly commit: (id: string) => Promise<void>;
  readonly drop: (id: string) => Promise<void>;
}

/** `stopped` waits for the person, and `new` for its turn. */
export type UploadPhase =
  "new" | "opening" | "sending" | "stopped" | "adding" | "added" | "cancelled";

/**
 * Why the upload as a whole does not go on. `refused` → nothing was sent. `held` → the session
 * ended or there was no answer. `failing` → one file after the other failed. `lost` → the server
 * does not have it any more. `not-added` → all is there and the commit was refused.
 */
export interface UploadProblem {
  readonly kind: "refused" | "held" | "failing" | "lost" | "not-added";
  readonly error: ApiError;
}

export interface UploadRow {
  /** The place of the file in the upload, by which it can be sent again. */
  readonly index: number;
  readonly path: string;
  readonly size: number;
  readonly sent: number;
  readonly state: "waiting" | "sending" | "arrived" | "failed";
  readonly error: ApiError | null;
}

export interface ChangedName {
  readonly from: string;
  readonly to: string;
}

export interface UploadState {
  readonly phase: UploadPhase;
  /** Only while it is stopped, or while the last files are under way before it stops. */
  readonly problem: UploadProblem | null;
  /** What it adds to `downloads/`, by the names that were chosen. */
  readonly names: readonly string[];
  readonly renamed: readonly ChangedName[];
  readonly files: { readonly arrived: number; readonly failed: number; readonly total: number };
  readonly bytes: { readonly sent: number; readonly total: number };
  readonly rows: readonly UploadRow[];
}

export interface UploadQueue {
  readonly state: () => UploadState;
  /** Begins, or goes on with every file that waits. */
  readonly start: () => void;
  /** Lets a file that failed wait again, or all of them. `start` sends it. */
  readonly retry: (index?: number) => void;
  /** Ends when the server was told. It does nothing while the files are being added. */
  readonly cancel: () => Promise<void>;
}

export function createUploadQueue(
  files: readonly UploadFile[],
  requests: UploadRequests,
  notify: (state: UploadState) => void,
): UploadQueue {
  return new Queue(files, requests, notify);
}

interface QueuedFile extends UploadFile {
  readonly index: number;
  state: UploadRow["state"];
  sent: number;
  error: ApiError | null;
}

class Queue implements UploadQueue {
  readonly #files: readonly QueuedFile[];
  readonly #requests: UploadRequests;
  readonly #notify: (state: UploadState) => void;
  readonly #names: readonly string[];
  readonly #size: number;
  #phase: UploadPhase = "new";
  #problem: UploadProblem | null = null;
  #id: string | null = null;
  #opening: Promise<void> | null = null;
  #renamed: readonly ChangedName[] = [];
  readonly #waiting: Set<QueuedFile>;
  readonly #sending = new Map<QueuedFile, AbortController>();
  readonly #failed = new Set<QueuedFile>();
  #arrived = { files: 0, bytes: 0 };
  #failuresInARow = 0;

  constructor(
    files: readonly UploadFile[],
    requests: UploadRequests,
    notify: (state: UploadState) => void,
  ) {
    this.#files = files.map(({ path, data }, index) => ({
      path,
      data,
      index,
      state: "waiting",
      sent: 0,
      error: null,
    }));
    this.#waiting = new Set(this.#files);
    this.#names = [...new Set(files.map(({ path }) => path.split("/", 1)[0] ?? path))];
    this.#size = files.reduce((sum, { data }) => sum + data.size, 0);
    this.#requests = requests;
    this.#notify = notify;
  }

  readonly state = (): UploadState => ({
    phase: this.#phase,
    problem: this.#problem,
    names: this.#names,
    renamed: this.#renamed,
    files: { arrived: this.#arrived.files, failed: this.#failed.size, total: this.#files.length },
    bytes: { sent: this.#countSent(), total: this.#size },
    rows: this.#listRows(),
  });

  readonly start = (): void => {
    if (this.#phase !== "new" && this.#phase !== "stopped" && this.#phase !== "sending") return;
    this.#problem = null;
    this.#failuresInARow = 0;
    if (this.#id === null) this.#opening = this.#open();
    else this.#goOn(this.#id);
  };

  readonly retry = (index?: number): void => {
    for (const file of [...this.#failed]) {
      if (index === undefined || file.index === index) this.#letWait(file);
    }
    this.#tell();
  };

  readonly cancel = async (): Promise<void> => {
    if (["adding", "added", "cancelled"].includes(this.#phase)) return;
    this.#phase = "cancelled";
    this.#problem = null;
    this.#stopSending();
    this.#tell();
    // The id comes with the answer. Without one to wait for, this has to ask at once, because the
    // page may be closing.
    if (this.#opening !== null) await this.#opening;
    if (this.#id === null) return;
    try {
      await this.#requests.drop(this.#id);
    } catch (error) {
      // The server drops it by itself when it hears nothing for an hour.
      if (!(error instanceof ApiError)) throw error;
    }
  };

  async #open(): Promise<void> {
    this.#phase = "opening";
    this.#tell();
    try {
      const { id, renamed } = await this.#requests.open(
        this.#files.map(({ path, data }) => ({ path, size: data.size })),
      );
      this.#id = id;
      this.#renamed = listChanges(renamed);
    } catch (error) {
      if (!this.#isCancelled()) this.#stop(error, "refused");
      return;
    } finally {
      this.#opening = null;
    }
    if (!this.#isCancelled()) this.#goOn(this.#id);
  }

  /** Starts what can be started, and otherwise adds the upload or waits for the person. */
  #goOn(id: string): void {
    while (this.#problem === null && this.#sending.size < MAX_SENDING) {
      const [next] = this.#waiting;
      if (next === undefined) break;
      void this.#send(id, next);
    }
    if (this.#sending.size > 0) this.#phase = "sending";
    else if (this.#arrived.files < this.#files.length) this.#phase = "stopped";
    else {
      void this.#add(id);
      return;
    }
    this.#tell();
  }

  async #send(id: string, file: QueuedFile): Promise<void> {
    const stopping = new AbortController();
    this.#waiting.delete(file);
    this.#sending.set(file, stopping);
    file.state = "sending";
    const { signal } = stopping;
    const onProgress = (bytes: number): void => {
      if (signal.aborted) return;
      // What is sent around the file is counted too.
      file.sent = Math.min(bytes, file.data.size);
      this.#tell();
    };
    try {
      await this.#requests.send(id, file, { signal, onProgress });
      if (signal.aborted) return;
      this.#takeArrived(file);
    } catch (error) {
      if (signal.aborted) return;
      this.#takeFailure(file, error);
    }
    if (this.#id !== null) this.#goOn(this.#id);
  }

  #takeArrived(file: QueuedFile): void {
    this.#sending.delete(file);
    file.state = "arrived";
    file.sent = file.data.size;
    this.#arrived = {
      files: this.#arrived.files + 1,
      bytes: this.#arrived.bytes + file.data.size,
    };
    this.#failuresInARow = 0;
  }

  #takeFailure(file: QueuedFile, error: unknown): void {
    if (!(error instanceof ApiError)) throw error;
    this.#sending.delete(file);
    if (isLost(error)) {
      this.#lose(error);
      return;
    }
    if (isAboutAll(error)) {
      this.#letWait(file);
      this.#problem = { kind: "held", error };
      return;
    }
    file.state = "failed";
    file.sent = 0;
    file.error = error;
    this.#failed.add(file);
    this.#failuresInARow += 1;
    if (this.#problem === null && this.#failuresInARow >= MAX_FAILURES_IN_A_ROW) {
      this.#problem = { kind: "failing", error };
    }
  }

  /** Nothing of it is on the server any more, so all files have to be sent anew. */
  #lose(error: ApiError): void {
    this.#id = null;
    this.#stopSending();
    for (const file of this.#files) {
      if (file.state !== "waiting") this.#letWait(file);
    }
    this.#arrived = { files: 0, bytes: 0 };
    this.#phase = "stopped";
    this.#problem = { kind: "lost", error };
    this.#tell();
  }

  async #add(id: string): Promise<void> {
    this.#phase = "adding";
    this.#tell();
    try {
      await this.#requests.commit(id);
    } catch (error) {
      if (error instanceof ApiError && isLost(error)) this.#lose(error);
      else this.#stop(error, "not-added");
      return;
    }
    this.#phase = "added";
    this.#tell();
  }

  #stop(error: unknown, kind: "refused" | "not-added"): void {
    if (!(error instanceof ApiError)) throw error;
    this.#phase = "stopped";
    this.#problem = { kind: isAboutAll(error) ? "held" : kind, error };
    this.#tell();
  }

  #letWait(file: QueuedFile): void {
    this.#failed.delete(file);
    file.state = "waiting";
    file.sent = 0;
    file.error = null;
    this.#waiting.add(file);
  }

  #stopSending(): void {
    const sending = [...this.#sending.values()];
    this.#sending.clear();
    for (const stopping of sending) stopping.abort();
  }

  #isCancelled(): boolean {
    return this.#phase === "cancelled";
  }

  #countSent(): number {
    let sent = this.#arrived.bytes;
    for (const file of this.#sending.keys()) sent += file.sent;
    return sent;
  }

  #listRows(): readonly UploadRow[] {
    const isShort = this.#files.length <= MAX_ROWS;
    const files = isShort
      ? this.#files
      : [...this.#sending.keys(), ...[...this.#failed].slice(0, MAX_ROWS)];
    return files.map(({ index, path, data, sent, state, error }) => ({
      index,
      path,
      size: data.size,
      sent,
      state,
      error,
    }));
  }

  #tell(): void {
    this.#notify(this.state());
  }
}

function isLost(error: ApiError): boolean {
  return error.code === "not_found";
}

/** Whether every other file would fail in the same way until a person did something. */
function isAboutAll(error: ApiError): boolean {
  return error.code === "login_required" || error.code === "offline";
}

/** Each name that got another one, once, however many files are in that folder (AC-U81). */
function listChanges(renamed: OpenedUploadView["renamed"]): readonly ChangedName[] {
  const changes = new Map<string, string>();
  for (const { path, storedAs } of renamed) {
    const before = normalizeRelPath(path).split("/");
    for (const [depth, name] of storedAs.split("/").entries()) {
      if (before[depth] !== name) changes.set(before.slice(0, depth + 1).join("/"), name);
    }
  }
  return [...changes].map(([from, to]) => ({ from, to }));
}
