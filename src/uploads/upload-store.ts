import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Config } from "../config.ts";
import { formatCount, formatSize } from "../format.ts";
import { removeFolderInside } from "../library-files.ts";
import { topNameOf } from "../paths.ts";
import { InvalidInputError } from "../query/errors.ts";
import {
  bringBack,
  bringNear,
  findTaken,
  forgetReady,
  giveNames,
  HalfAddedError,
  uploadsFolderOf,
} from "./arrival.ts";
import {
  explainDiskError,
  FileBrokeOffError,
  NamesRefusedError,
  type RefusedName,
  UploadConflictError,
  UploadNotFoundError,
  UploadTooLargeError,
} from "./errors.ts";
import { type AnnouncedFile, nameExists, type PlannedFile, planNames } from "./names.ts";

/** An upload that gets nothing for this long is dropped. */
const IDLE_MS = 60 * 60 * 1000;
const MAX_OPEN_UPLOADS = 50;
/** So many that were added are known, for those whose answer to the commit was lost (AC-U111). */
const MAX_ADDED_KNOWN = 1000;

export interface UploadStoreOptions {
  readonly config: Config;
  /** Gives a ULID. */
  readonly newId: () => string;
  /** Called after something was added to `downloads/`, which has to be scanned then. */
  readonly onArrived: () => void;
  /** Told of what could not be cleaned up. The next start does that. */
  readonly onProblem: (error: unknown) => void;
}

export interface OpenedUpload {
  readonly id: string;
  /** Files that get another path than the announced one. */
  readonly renamed: readonly Pick<PlannedFile, "path" | "storedAs">[];
}

export type FileState = "missing" | "arriving" | "here";

interface UploadFile extends PlannedFile {
  state: FileState;
  /** The request that sends it, and the last one when several do. */
  arrival: Arrival | null;
  /** Why it was refused when it was sent last. */
  refusal: unknown;
}

/** A request with a file that is running. */
interface Arrival {
  readonly stop: AbortController;
  /** Resolves when its file is closed, whatever came of it. */
  readonly over: Promise<void>;
}

interface Upload {
  readonly id: string;
  readonly folder: string;
  /** By the announced path. */
  readonly files: ReadonlyMap<string, UploadFile>;
  /** The names that it gets in `downloads/`, with the first part of an announced path for each. */
  readonly names: ReadonlyMap<string, string>;
  /** Requests that send a file of it, also those that were replaced and are ending. */
  readonly arriving: Set<Arrival>;
  isDropped: boolean;
  /** Runs while it is added. */
  commit: Promise<void> | null;
  timer: NodeJS.Timeout | null;
}

/**
 * The uploads that are open (spec §11.3). Nothing of one is in `downloads/` before its commit. They
 * are only known to this process, and `finishUploads` cleans up after one that was killed.
 */
export class UploadStore {
  readonly #options: UploadStoreOptions;
  readonly #uploads = new Map<string, Upload>();
  /** Ids of uploads that were added, from the oldest one. */
  readonly #added = new Set<string>();
  /** Folders of dropped uploads that are being removed. */
  readonly #removing = new Set<Promise<void>>();
  /** Names are checked and given by one commit at a time, so no two can take the same one. */
  #naming: Promise<unknown> = Promise.resolve();

  constructor(options: UploadStoreOptions) {
    this.#options = options;
  }

  /** Checks all names and sizes before anything is sent, and opens the upload. */
  async open(announced: readonly AnnouncedFile[]): Promise<OpenedUpload> {
    const { config, newId } = this.#options;
    const bytes = announced.reduce((sum, file) => sum + file.size, 0);
    if (bytes > config.extractMaxBytes) {
      throw new UploadTooLargeError(
        `This has ${formatSize(bytes)}, and an archive or folder may have at most ${formatSize(config.extractMaxBytes)}. EXTRACT_MAX_BYTES raises the limit.`,
      );
    }
    const { files, refused } = planNames(announced);
    const names = new Map<string, string>();
    for (const { path, storedAs } of files) {
      const name = topNameOf(storedAs);
      if (!names.has(name)) names.set(name, topNameOf(path));
    }
    refuse([...refused, ...(await this.#listTaken(names))]);
    if (this.#uploads.size >= MAX_OPEN_UPLOADS) {
      throw new UploadConflictError(
        `Only ${MAX_OPEN_UPLOADS} uploads can be open at a time. Wait until one is finished.`,
      );
    }
    const id = newId();
    const upload: Upload = {
      id,
      folder: join(uploadsFolderOf(config), id),
      files: new Map(
        files.map((file) => [
          file.path,
          { ...file, state: "missing", arrival: null, refusal: null },
        ]),
      ),
      names,
      arriving: new Set(),
      isDropped: false,
      commit: null,
      timer: null,
    };
    this.#uploads.set(id, upload);
    try {
      await mkdir(upload.folder, { recursive: true });
    } catch (error) {
      this.#uploads.delete(id);
      throw explainDiskError(error);
    }
    this.#waitForMore(upload);
    const renamed = files.filter((file) => file.storedAs !== file.path);
    return { id, renamed: renamed.map(({ path, storedAs }) => ({ path, storedAs })) };
  }

  /**
   * Takes one file. `length` is what the request says about its body, if it does. A file that does
   * not arrive whole leaves nothing, and can be sent again. One that is still arriving is ended
   * first, because its connection may be gone without anybody having told so (AC-U110).
   */
  async receive(
    id: string,
    path: string,
    body: ReadableStream<Uint8Array> | null,
    length?: number,
  ): Promise<void> {
    const upload = this.#find(id);
    const file = findFile(upload, path);
    assertNotAdding(upload);
    file.refusal = null;
    try {
      if (length !== undefined) checkSize(file, length);
    } catch (error) {
      file.refusal = error;
      throw error;
    }
    const before = file.arrival;
    before?.stop.abort();
    const stop = new AbortController();
    const arriving = (async () => {
      // Two that write the same file would leave a mixture of both.
      await before?.over;
      stop.signal.throwIfAborted();
      await this.#write(upload, file, body, stop.signal);
    })();
    const arrival: Arrival = { stop, over: arriving.catch(() => {}) };
    file.arrival = arrival;
    file.state = "arriving";
    upload.arriving.add(arrival);
    const isReplaced = (): boolean => file.arrival !== arrival;
    try {
      await arriving;
      if (isReplaced()) throw new Error("A newer request sends this file.");
      file.state = "here";
    } catch (cause) {
      if (upload.isDropped) throw new UploadNotFoundError();
      if (isReplaced()) throw new UploadConflictError("This file was sent again meanwhile.");
      const error = explainDiskError(cause);
      file.state = "missing";
      if (!(error instanceof FileBrokeOffError)) file.refusal = error;
      throw error;
    } finally {
      if (!isReplaced()) file.arrival = null;
      upload.arriving.delete(arrival);
      this.#waitForMore(upload);
    }
  }

  /**
   * How a file ended, for those who did not get the answer (AC-U123). It throws why the file was
   * refused, as `receive` did.
   */
  async check(id: string, path: string): Promise<FileState> {
    const { state, refusal } = findFile(this.#find(id), path);
    if (state === "missing" && refusal !== null) throw refusal;
    return state;
  }

  /**
   * Adds everything to `downloads/`, or nothing. After a failure the upload is open as before. It
   * can be asked for again, and then gives the same answer and adds nothing twice (AC-U111).
   */
  async commit(id: string): Promise<void> {
    if (this.#added.has(id)) return;
    const upload = this.#find(id);
    upload.commit ??= this.#commit(upload).finally(() => {
      upload.commit = null;
    });
    await upload.commit;
  }

  async #commit(upload: Upload): Promise<void> {
    const missing = [...upload.files.values()].filter((file) => file.state !== "here").length;
    if (missing > 0) {
      const what = missing === 1 ? "1 file" : `${missing} files`;
      throw new UploadConflictError(`The upload still waits for ${what}.`);
    }
    stopTimer(upload);
    try {
      await this.#add(upload);
    } catch (error) {
      if (error instanceof HalfAddedError) {
        await this.#forget(upload);
        throw error;
      }
      this.#startTime(upload);
      throw explainDiskError(error);
    }
    this.#rememberAdded(upload.id);
    this.#options.onArrived();
    await this.#forget(upload);
  }

  #rememberAdded(id: string): void {
    this.#added.add(id);
    for (const oldest of this.#added) {
      if (this.#added.size <= MAX_ADDED_KNOWN) return;
      this.#added.delete(oldest);
    }
  }

  async drop(id: string): Promise<void> {
    const upload = this.#find(id);
    assertNotAdding(upload);
    await this.#forget(upload);
  }

  /** Drops what is open. Call it when no request is running any more. */
  async close(): Promise<void> {
    for (const upload of this.#uploads.values()) void this.#forget(upload);
    await Promise.all(this.#removing);
  }

  #find(id: string): Upload {
    const upload = this.#uploads.get(id);
    if (upload === undefined) throw new UploadNotFoundError();
    return upload;
  }

  /** Starts the time again after which the upload is dropped, unless it is being added. */
  #waitForMore(upload: Upload): void {
    if (upload.commit === null && !upload.isDropped) this.#startTime(upload);
  }

  #startTime(upload: Upload): void {
    stopTimer(upload);
    upload.timer = setTimeout(() => void this.#forget(upload), IDLE_MS).unref();
  }

  /** Never rejects, because what stays behind is removed by the next start. */
  #forget(upload: Upload): Promise<void> {
    const { config, onProblem } = this.#options;
    this.#uploads.delete(upload.id);
    stopTimer(upload);
    upload.isDropped = true;
    for (const { stop } of upload.arriving) stop.abort();
    const removing = (async () => {
      await Promise.all([...upload.arriving].map(({ over }) => over));
      try {
        await removeFolderInside(uploadsFolderOf(config), upload.folder);
      } catch (error) {
        onProblem(error);
      }
    })();
    this.#removing.add(removing);
    return removing.finally(() => this.#removing.delete(removing));
  }

  async #write(
    upload: Upload,
    file: UploadFile,
    body: ReadableStream<Uint8Array> | null,
    signal: AbortSignal,
  ): Promise<void> {
    const target = join(upload.folder, file.storedAs);
    await mkdir(dirname(target), { recursive: true });
    const handle = await open(target, "w");
    try {
      let size = 0;
      for await (const chunk of readChunks(body, signal)) {
        size += chunk.length;
        if (size > file.size) checkSize(file, size);
        await handle.writeFile(chunk);
        this.#waitForMore(upload);
      }
      checkSize(file, size);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      await rm(target, { force: true });
      throw error;
    }
  }

  async #add(upload: Upload): Promise<void> {
    const { config, onProblem } = this.#options;
    const { downloadsDir } = config;
    const whole = {
      id: upload.id,
      folder: upload.folder,
      paths: [...upload.files.values()].map((file) => file.storedAs),
    };
    // Checked here too, because what comes next can copy many gigabytes.
    refuse(await this.#listTaken(upload.names));
    const ready = await bringNear(downloadsDir, whole);
    try {
      await this.#oneAtATime(async () => {
        refuse(await this.#listTaken(upload.names));
        await giveNames(downloadsDir, ready, [...upload.names.keys()]);
      });
    } catch (error) {
      if (!(error instanceof HalfAddedError)) await bringBack(downloadsDir, ready, whole);
      throw error;
    }
    try {
      await forgetReady(downloadsDir, ready);
    } catch (error) {
      // Everything is there, so the commit is no failure.
      onProblem(error);
    }
  }

  async #oneAtATime(work: () => Promise<void>): Promise<void> {
    const turn = this.#naming.then(work);
    this.#naming = turn.catch(() => {});
    await turn;
  }

  async #listTaken(names: ReadonlyMap<string, string>): Promise<readonly RefusedName[]> {
    const { downloadsDir } = this.#options.config;
    try {
      const taken = await findTaken(downloadsDir, [...names.keys()]);
      return taken.map((name) => nameExists(names.get(name) ?? name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // It is never created, because an unmounted disk looks the same.
      throw new UploadConflictError(
        `The folder "${downloadsDir}" does not exist. Create it, or check that LIBRARY_ROOT is available.`,
      );
    }
  }
}

function refuse(names: readonly RefusedName[]): void {
  const [first, ...others] = names;
  if (first !== undefined) throw new NamesRefusedError([first, ...others]);
}

function findFile(upload: Upload, path: string): UploadFile {
  const file = upload.files.get(path);
  if (file === undefined) throw new InvalidInputError("The upload has no file with this path.");
  return file;
}

function assertNotAdding(upload: Upload): void {
  if (upload.commit !== null) throw new UploadConflictError("The upload is being added already.");
}

function stopTimer(upload: Upload): void {
  if (upload.timer !== null) clearTimeout(upload.timer);
  upload.timer = null;
}

function checkSize({ size }: UploadFile, arrived: number): void {
  if (arrived > size) {
    throw new UploadTooLargeError(
      `The file has more than the ${formatCount(size, "byte")} that were announced.`,
    );
  }
  if (arrived < size) {
    throw new InvalidInputError(
      `Only ${arrived} of the ${size} bytes of the file arrived. Send it again.`,
    );
  }
}

/**
 * Reads a body until its end or until `signal` is aborted. The rest of a body that is not wanted is
 * left to the server, because cancelling it would close the connection before the answer is sent.
 */
async function* readChunks(
  body: ReadableStream<Uint8Array> | null,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (body === null) return;
  const reader = body.getReader();
  // Rejects the read that is waiting.
  const letGo = (): void => reader.releaseLock();
  signal.addEventListener("abort", letGo, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (cause) {
        throw new FileBrokeOffError({ cause });
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", letGo);
    letGo();
  }
}
