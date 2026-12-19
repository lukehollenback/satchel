import { setImmediate } from "node:timers/promises";

// JavaScript runs on one thread, so work that takes long has to let other work in between.

/** How long work may go on before the rest of the process gets its turn. */
const MAX_TURN_MS = 10;

/** Measures the turns of one piece of work. Ask for it as often as you like. */
export class Turns {
  #began = performance.now();

  /** Lets other work go on when this turn took long enough, and starts the next one. */
  async pass(): Promise<void> {
    if (!this.isOver()) return;
    await setImmediate();
    this.#began = performance.now();
  }

  isOver(): boolean {
    return performance.now() - this.#began > MAX_TURN_MS;
  }
}

/**
 * Work that is cut into steps and reads and writes nothing but its own arguments. It stops after
 * each step, so that whoever runs it can let others in.
 */
export type Steps<T> = Generator<undefined, T, undefined>;

/** Does all steps at once. */
export function finish<T>(steps: Steps<T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Does the steps in turns with the rest of the process. */
export async function inTurns<T>(steps: Steps<T>): Promise<T> {
  const turns = new Turns();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (turns.isOver()) await turns.pass();
  }
}

/** Like `map`, with a step for each item. */
export function* mapInSteps<T, R>(
  items: readonly T[],
  convert: (item: T, index: number) => R,
): Steps<R[]> {
  const results: R[] = [];
  for (const [index, item] of items.entries()) {
    results.push(convert(item, index));
    yield;
  }
  return results;
}
