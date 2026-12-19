import type { OpenedUploadView } from "../../../src/api/contract.ts";
import type { ApiError } from "../api.ts";
import type { Unit, UploadFile } from "./units.ts";

/**
 * How a unit ended. `there` → its names are in `downloads/` already. `refused` → Satchel or the
 * browser does not take it. `unsure` → nobody can tell whether it was added.
 */
export type UnitEnd = "added" | "there" | "refused" | "failed" | "unsure" | "cancelled";
export type UnitState = "waiting" | "opening" | "sending" | "adding" | UnitEnd;

export interface QueuedFile extends UploadFile {
  /** Bytes that are on their way. */
  sent: number;
  /** Whether it was sent and the answer did not come, so that it can be there already. */
  isUnsure: boolean;
  /** How often it was sent without an answer, and was not there. */
  breaks: number;
}

/** One unit on its way to `downloads/`. It only knows how far it got, and asks for nothing. */
export class UnitUpload {
  readonly name: string;
  readonly unit: Unit;
  readonly size: number;
  state: UnitState = "waiting";
  /** Why it ended, for a person. */
  error: ApiError | null = null;
  /** What the server calls it while it is open there. */
  id: string | null = null;
  /** Runs while the server is asked to open it. Ends after it was dropped, when nobody wants it. */
  opening: Promise<void> | null = null;
  isCommitRunning = false;
  /** Whether a commit got no answer, so that it can be added already. */
  isCommitUnsure = false;
  /** Whether the person cancelled it while it was being added. */
  isLeaving = false;
  /** How often it began anew since a file arrived. */
  restarts = 0;
  readonly sending = new Map<QueuedFile, AbortController>();
  arrived = { files: 0, bytes: 0 };
  #waiting: Set<QueuedFile>;
  readonly #files: readonly QueuedFile[];

  constructor(unit: Unit) {
    this.unit = unit;
    this.name = unit.name;
    this.size = unit.files.reduce((sum, { data }) => sum + data.size, 0);
    this.#files = unit.files.map((file) => ({ ...file, sent: 0, isUnsure: false, breaks: 0 }));
    this.#waiting = new Set(this.#files);
  }

  get isFinished(): boolean {
    return !["waiting", "opening", "sending", "adding"].includes(this.state);
  }

  get bytesSent(): number {
    let sent = this.arrived.bytes;
    for (const { sent: bytes } of this.sending.keys()) sent += bytes;
    return sent;
  }

  opened({ id }: OpenedUploadView): void {
    this.id = id;
    this.state = "sending";
  }

  /** Takes the next file that waits, or gives null. */
  startFile(): readonly [QueuedFile, AbortSignal] | null {
    const [file] = this.#waiting;
    if (this.state !== "sending" || file === undefined) return null;
    const stopping = new AbortController();
    this.#waiting.delete(file);
    this.sending.set(file, stopping);
    return [file, stopping.signal];
  }

  fileArrived(file: QueuedFile): void {
    this.sending.delete(file);
    this.arrived = {
      files: this.arrived.files + 1,
      bytes: this.arrived.bytes + file.data.size,
    };
    this.restarts = 0;
    if (this.arrived.files === this.#files.length) this.state = "adding";
  }

  putBack(file: QueuedFile): void {
    this.sending.delete(file);
    file.sent = 0;
    this.#waiting.add(file);
  }

  /** The server does not have it any more, so all of it is sent again. */
  beginAnew(): void {
    this.#forgetProgress();
    this.restarts += 1;
    this.state = "opening";
  }

  /** A person wants it tried again, whatever happened to it. */
  wait(): void {
    this.#forgetProgress();
    for (const file of this.#files) file.breaks = 0;
    this.restarts = 0;
    this.error = null;
    this.state = "waiting";
  }

  end(state: UnitEnd, error: ApiError | null): void {
    this.state = state;
    this.error = error;
    this.id = null;
    this.#stopSending();
  }

  #forgetProgress(): void {
    this.#stopSending();
    for (const file of this.#files) {
      file.sent = 0;
      file.isUnsure = false;
    }
    this.#waiting = new Set(this.#files);
    this.arrived = { files: 0, bytes: 0 };
    this.isCommitUnsure = false;
    this.id = null;
  }

  #stopSending(): void {
    const sending = [...this.sending.values()];
    this.sending.clear();
    for (const stopping of sending) stopping.abort();
  }
}
