/** For those whose answer to the commit was lost, so it needs no more than were added lately. */
const MAX_KNOWN = 1000;

/** The ids of the last uploads that were added (AC-U111). */
export class AddedUploads {
  /** From the oldest one. */
  readonly #ids = new Set<string>();

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  add(id: string): void {
    this.#ids.add(id);
    for (const oldest of this.#ids) {
      if (this.#ids.size <= MAX_KNOWN) return;
      this.#ids.delete(oldest);
    }
  }
}
