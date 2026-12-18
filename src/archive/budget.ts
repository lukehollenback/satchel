import { ArchiveError } from "./source.ts";

export interface ExtractLimits {
  readonly maxBytes: number;
  readonly maxFiles: number;
}

/** Work on files that are thrown away again may cost as much as the largest allowed pack. */
const WORK_FACTOR = 2;
/** Room for the files, one leftover for each, and the folders of both. */
const LISTED_FACTOR = 4;

interface Counts {
  files: number;
  bytes: number;
}

/**
 * What one extraction has used, across the archive and everything nested in it. Kept files stay
 * within the limits. All work, including on files that are discarded or rolled back, stays within
 * twice the limits and is never given back, so that archives made to fail cannot run for free.
 */
export class Budget {
  readonly #limits: ExtractLimits;
  #kept: Counts = { files: 0, bytes: 0 };
  readonly #work: Counts = { files: 0, bytes: 0 };
  #listed = 0;

  constructor(limits: ExtractLimits) {
    this.#limits = limits;
  }

  /** Counts an entry that a listing named, folders included, to bound the memory it takes. */
  listEntry(): void {
    this.#listed += 1;
    if (this.#listed > this.#limits.maxFiles * LISTED_FACTOR) throw this.#tooManyFiles();
  }

  /** Fails when a listing alone already promises more than may still be kept. */
  checkListed(files: number, bytes: number): void {
    if (this.#kept.files + files > this.#limits.maxFiles) throw this.#tooManyFiles();
    if (this.#kept.bytes + bytes > this.#limits.maxBytes) throw this.#tooLarge();
  }

  /** Counts a file that is about to be staged or discarded. */
  startWork(): void {
    this.#work.files += 1;
    if (this.#work.files > this.#limits.maxFiles * WORK_FACTOR) {
      throw new ArchiveError(
        "too_many_files",
        `Unpacking takes more than ${WORK_FACTOR} times the limit of ${this.#limits.maxFiles} files.`,
      );
    }
  }

  /** Counts bytes that were staged or discarded. */
  spendWork(bytes: number): void {
    this.#work.bytes += bytes;
    if (this.#work.bytes > this.#limits.maxBytes * WORK_FACTOR) {
      throw new ArchiveError(
        "too_large",
        `Unpacking takes more than ${WORK_FACTOR} times the limit of ${this.#limits.maxBytes} bytes.`,
      );
    }
  }

  /** Counts a file that is about to be written to the pack. */
  startKept(): void {
    this.startWork();
    this.#kept.files += 1;
    if (this.#kept.files > this.#limits.maxFiles) throw this.#tooManyFiles();
  }

  /** Counts bytes that are about to be written to the pack. */
  spendKept(bytes: number): void {
    this.spendWork(bytes);
    this.#kept.bytes += bytes;
    if (this.#kept.bytes > this.#limits.maxBytes) throw this.#tooLarge();
  }

  /** Remembers what is kept. The returned function forgets later files, but not their work. */
  markKept(): () => void {
    const mark = { ...this.#kept };
    return () => {
      this.#kept = mark;
    };
  }

  #tooManyFiles(): ArchiveError {
    return new ArchiveError(
      "too_many_files",
      `The archive holds more files than the limit of ${this.#limits.maxFiles}.`,
    );
  }

  #tooLarge(): ArchiveError {
    return new ArchiveError(
      "too_large",
      `The archive expands to more than the limit of ${this.#limits.maxBytes} bytes.`,
    );
  }
}
