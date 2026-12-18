import type { ProcessSignals } from "../../src/watch-command.ts";
import { deferred } from "./deferred.ts";

/** What the command printed, with a way to wait for a line instead of for a time. */
export class Output {
  readonly lines: string[] = [];
  #waiters: { readonly pattern: RegExp; readonly count: number; readonly resolve: () => void }[] =
    [];

  readonly line = (text: string): void => {
    this.lines.push(text);
    this.#waiters = this.#waiters.filter(({ pattern, count, resolve }) => {
      if (this.matching(pattern).length < count) return true;
      resolve();
      return false;
    });
  };

  /** Resolves when a line matches, also when it was printed already. */
  waitFor(pattern: RegExp): Promise<void> {
    return this.waitForCount(pattern, 1);
  }

  /** Resolves when this many lines match, counting those printed already. */
  waitForCount(pattern: RegExp, count: number): Promise<void> {
    if (this.matching(pattern).length >= count) return Promise.resolve();
    const waiting = deferred();
    this.#waiters.push({ pattern, count, resolve: waiting.resolve });
    return waiting.promise;
  }

  matching(pattern: RegExp): string[] {
    return this.lines.filter((text) => pattern.test(text));
  }
}

export class FakeSignals implements ProcessSignals {
  readonly exits: number[] = [];
  #listeners = new Set<() => void>();
  on(_signal: string, listener: () => void): void {
    this.#listeners.add(listener);
  }
  off(_signal: string, listener: () => void): void {
    this.#listeners.delete(listener);
  }
  exit(code: number): void {
    this.exits.push(code);
  }
  /** Sends a signal, and tells whether anything was listening. */
  send(): boolean {
    const listeners = [...this.#listeners];
    for (const listener of listeners) listener();
    return listeners.length > 0;
  }
}
