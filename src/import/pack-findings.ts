import {
  MAX_REFERENCES_PER_FILE,
  MAX_URLS_PER_FILE,
  type ProbedFile,
  type ProbeResult,
} from "./probe.ts";

const MAX_URLS_PER_PACK = 500;
const MAX_REFERENCES_PER_PACK = 100_000;
const MAX_WARNINGS = 1000;

/**
 * What the files of one pack say, kept within the limits of a pack while the files are read side
 * by side (spec §5.3). A hostile archive can name far more than it holds. Below the limits nothing
 * depends on the order in which files finish. Above them, the first ones to finish are kept.
 */
export class PackFindings {
  /** The pack's own paths. References share these strings, so that many of them stay small. */
  readonly #paths: ReadonlyMap<string, string>;
  readonly #urls = new Set<string>();
  readonly #warnings: { readonly path: string; readonly text: string }[] = [];
  #referenceCount = 0;
  #areUrlsCut = false;
  #areReferencesCut = false;

  constructor(paths: Iterable<string>) {
    this.#paths = new Map([...paths].map((path) => [path, path]));
  }

  /** Gives the file with what may be kept of its addresses and references. */
  add({ file, warning, isCut }: ProbeResult): ProbedFile {
    if (warning !== null) this.#warnings.push({ path: file.path, text: warning });
    this.#areUrlsCut ||= isCut.urls;
    this.#areReferencesCut ||= isCut.references;
    return {
      ...file,
      urls: file.urls.filter((url) => this.#keepUrl(url)),
      references: this.#keepReferences(file.references),
    };
  }

  /** One warning for each kind of cut, then those of the files in the order of their paths. */
  warnings(): readonly string[] {
    const files = this.#warnings.toSorted((a, b) => (a.path < b.path ? -1 : 1));
    return [
      ...(this.#areUrlsCut
        ? [
            `Some web addresses were left out, because at most ${count(MAX_URLS_PER_FILE)} are kept for one file and ${count(MAX_URLS_PER_PACK)} for one pack.`,
          ]
        : []),
      ...(this.#areReferencesCut
        ? [
            `Some textures of models were not matched, because at most ${count(MAX_REFERENCES_PER_FILE)} are read for one model and ${count(MAX_REFERENCES_PER_PACK)} for one pack.`,
          ]
        : []),
      ...files.map(({ text }) => text),
    ];
  }

  #keepUrl(url: string): boolean {
    if (this.#urls.has(url)) return true;
    if (this.#urls.size >= MAX_URLS_PER_PACK) {
      this.#areUrlsCut = true;
      return false;
    }
    this.#urls.add(url);
    return true;
  }

  /** Only files of the pack count, as any other name is never stored. */
  #keepReferences(references: readonly string[]): readonly string[] {
    const own = new Set(references.flatMap((path) => this.#paths.get(path) ?? []));
    const kept = [...own].slice(0, MAX_REFERENCES_PER_PACK - this.#referenceCount);
    this.#referenceCount += kept.length;
    if (kept.length < own.size) this.#areReferencesCut = true;
    return kept;
  }
}

/** The warnings that a report keeps, and how many more there were (AC-I24). */
export interface LimitedWarnings {
  readonly warnings: readonly string[];
  readonly omittedWarnings: number;
}

/** Keeps the first warnings of a report. */
export function limitWarnings(warnings: readonly string[]): LimitedWarnings {
  return {
    warnings: warnings.slice(0, MAX_WARNINGS),
    omittedWarnings: Math.max(0, warnings.length - MAX_WARNINGS),
  };
}

export function countWarnings({ warnings, omittedWarnings }: LimitedWarnings): number {
  return warnings.length + omittedWarnings;
}

function count(value: number): string {
  return value.toLocaleString("en-US");
}
