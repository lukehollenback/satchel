import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { Config } from "../config.ts";
import { removeFolderInside } from "../library-files.ts";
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
  NamesRefusedError,
  type RefusedName,
  UploadConflictError,
  UploadNotFoundError,
  UploadTooLargeError,
} from "./errors.ts";
import { type AnnouncedFile, nameExists, type PlannedFile, planNames, topNameOf } from "./names.ts";

/** An upload that gets nothing for this long is dropped. */
const IDLE_MS = 60 * 60 * 1000;
const MAX_OPEN_UPLOADS = 50;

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

interface UploadFile extends PlannedFile {
  state: "missing" | "arriving" | "here";
}

interface Upload {
  readonly id: string;
  readonly folder: string;
  /** By the announced path. */
  readonly files: ReadonlyMap<string, UploadFile>;
  /** The names that it gets in `downloads/`, with the first part of an announced path for each. */
  readonly names: ReadonlyMap<string, string>;
  /** Aborted when the upload is dropped. */
  readonly dropped: AbortController;
  readonly arriving: Set<Promise<void>>;
  isCommitting: boolean;
  timer: NodeJS.Timeout | null;
}

/**
 * The uploads that are open (spec §11.3). Nothing of one is in `downloads/` before its commit. They
 * are only known to this process, and `finishUploads` cleans up after one that was killed.
 */
export class UploadStore {
  readonly #options: UploadStoreOptions;
  readonly #uploads = new Map<string, Upload>();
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
        `The upload has ${bytes} bytes, which is more than the limit of ${config.extractMaxBytes}. EXTRACT_MAX_BYTES raises it.`,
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
      files: new Map(files.map((file) => [file.path, { ...file, state: "missing" }])),
      names,
      dropped: new AbortController(),
      arriving: new Set(),
      isCommitting: false,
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
   * not arrive whole leaves nothing, and can be sent again.
   */
  async receive(
    id: string,
    path: string,
    body: ReadableStream<Uint8Array> | null,
    length?: number,
  ): Promise<void> {
    const upload = this.#find(id);
    const file = upload.files.get(path);
    if (file === undefined) throw new InvalidInputError("The upload has no file with this path.");
    if (upload.isCommitting) throw new UploadConflictError("The upload is being added already.");
    if (file.state === "arriving") throw new UploadConflictError("The file is arriving already.");
    if (length !== undefined) checkSize(file, length);
    file.state = "arriving";
    const arriving = this.#write(upload, file, body);
    // Only for those who wait until it is over, whatever came of it.
    const over = arriving.catch(() => {});
    upload.arriving.add(over);
    try {
      await arriving;
      file.state = "here";
    } catch (error) {
      file.state = "missing";
      throw upload.dropped.signal.aborted ? new UploadNotFoundError() : explainDiskError(error);
    } finally {
      upload.arriving.delete(over);
      this.#waitForMore(upload);
    }
  }

  /** Adds everything to `downloads/`, or nothing. After a failure the upload is open as before. */
  async commit(id: string): Promise<void> {
    const upload = this.#find(id);
    if (upload.isCommitting) throw new UploadConflictError("The upload is being added already.");
    const missing = [...upload.files.values()].filter((file) => file.state !== "here").length;
    if (missing > 0) {
      const what = missing === 1 ? "1 file" : `${missing} files`;
      throw new UploadConflictError(`The upload still waits for ${what}.`);
    }
    upload.isCommitting = true;
    stopTimer(upload);
    try {
      await this.#add(upload);
    } catch (error) {
      if (error instanceof HalfAddedError) {
        await this.#forget(upload);
        throw error;
      }
      upload.isCommitting = false;
      this.#waitForMore(upload);
      throw explainDiskError(error);
    }
    this.#options.onArrived();
    await this.#forget(upload);
  }

  async drop(id: string): Promise<void> {
    const upload = this.#find(id);
    if (upload.isCommitting) throw new UploadConflictError("The upload is being added already.");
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

  /** Starts the time again after which the upload is dropped. */
  #waitForMore(upload: Upload): void {
    stopTimer(upload);
    if (upload.dropped.signal.aborted || upload.isCommitting) return;
    upload.timer = setTimeout(() => void this.#forget(upload), IDLE_MS).unref();
  }

  /** Never rejects, because what stays behind is removed by the next start. */
  #forget(upload: Upload): Promise<void> {
    const { config, onProblem } = this.#options;
    this.#uploads.delete(upload.id);
    stopTimer(upload);
    upload.dropped.abort();
    const removing = (async () => {
      await Promise.all(upload.arriving);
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
  ): Promise<void> {
    const target = join(upload.folder, file.storedAs);
    await mkdir(dirname(target), { recursive: true });
    const handle = await open(target, "w");
    try {
      let size = 0;
      for await (const chunk of readChunks(body, upload.dropped.signal)) {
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

function stopTimer(upload: Upload): void {
  if (upload.timer !== null) clearTimeout(upload.timer);
  upload.timer = null;
}

function checkSize({ size }: UploadFile, arrived: number): void {
  if (arrived > size) {
    throw new UploadTooLargeError(`The file has more than the ${size} bytes that were announced.`);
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
      } catch {
        throw new InvalidInputError("The file broke off before all of it arrived. Send it again.");
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", letGo);
    letGo();
  }
}
