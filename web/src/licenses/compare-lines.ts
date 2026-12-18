/** Lines that follow each other and have the same fate. */
export interface LineBlock {
  readonly kind: "same" | "removed" | "added";
  readonly lines: readonly string[];
}

/** Texts that differ in more lines than this are shown as one that went and one that came. */
const MAX_EDITS = 2000;

/**
 * Compares two texts line by line, with as few changes as possible. Neighbors of one kind are one
 * block, and what was removed comes before what took its place.
 */
export function compareLines(before: string, after: string): readonly LineBlock[] {
  const [old, now] = [splitLines(before), splitLines(after)];
  const shorter = Math.min(old.length, now.length);
  let start = 0;
  while (start < shorter && old[start] === now[start]) start += 1;
  let end = 0;
  while (end < shorter - start && old.at(-1 - end) === now.at(-1 - end)) end += 1;
  return joinBlocks([
    { kind: "same", lines: old.slice(0, start) },
    ...compareMiddle(old.slice(start, old.length - end), now.slice(start, now.length - end)),
    { kind: "same", lines: old.slice(old.length - end) },
  ]);
}

function splitLines(text: string): readonly string[] {
  return text.split(/\r\n?|\n/);
}

function compareMiddle(old: readonly string[], now: readonly string[]): readonly LineBlock[] {
  const rounds = searchEdits(old, now);
  if (rounds === null) {
    return [
      { kind: "removed", lines: old },
      { kind: "added", lines: now },
    ];
  }
  return traceBack(old, now, rounds);
}

/**
 * The search of Myers ("An O(ND) Difference Algorithm"). Each round allows one more edit, and
 * notes for every diagonal how far the old text can be followed on it. The answer has the state
 * before each round, in which diagonal `k` is at `k + round + 1`. Null when it takes too many.
 */
function searchEdits(old: readonly string[], now: readonly string[]): readonly Int32Array[] | null {
  const max = Math.min(old.length + now.length, MAX_EDITS);
  const center = max + 1;
  const reached = new Int32Array(2 * max + 3);
  const rounds: Int32Array[] = [];
  for (let round = 0; round <= max; round += 1) {
    rounds.push(reached.slice(center - round - 1, center + round + 2));
    for (let k = -round; k <= round; k += 2) {
      const [left = 0, right = 0] = [reached[center + k - 1], reached[center + k + 1]];
      let x = isFromAbove(k, round, left, right) ? right : left + 1;
      while (x < old.length && x - k < now.length && old[x] === now[x - k]) x += 1;
      reached[center + k] = x;
      if (x >= old.length && x - k >= now.length) return rounds;
    }
  }
  return null;
}

/** Whether the best way to a diagonal adds a line, and does not remove one. */
function isFromAbove(k: number, round: number, left: number, right: number): boolean {
  return k === -round || (k !== round && left < right);
}

function traceBack(
  old: readonly string[],
  now: readonly string[],
  rounds: readonly Int32Array[],
): readonly LineBlock[] {
  const blocks: LineBlock[] = [];
  let [x, y] = [old.length, now.length];
  for (const [round, reached] of [...rounds.entries()].reverse()) {
    const k = x - y;
    const at = k + round + 1;
    const [left = 0, right = 0] = [reached[at - 1], reached[at + 1]];
    const isAdded = isFromAbove(k, round, left, right);
    const fromX = round === 0 ? 0 : isAdded ? right : left;
    const fromY = round === 0 ? 0 : fromX - (isAdded ? k + 1 : k - 1);
    // Where the lines that are the same begin, after the one edit of this round.
    const sameX = round === 0 || isAdded ? fromX : fromX + 1;
    blocks.push({ kind: "same", lines: old.slice(sameX, x) });
    if (round > 0) {
      blocks.push(
        isAdded
          ? { kind: "added", lines: now.slice(fromY, fromY + 1) }
          : { kind: "removed", lines: old.slice(fromX, fromX + 1) },
      );
    }
    [x, y] = [fromX, fromY];
  }
  return blocks.reverse();
}

function joinBlocks(blocks: readonly LineBlock[]): readonly LineBlock[] {
  const joined: LineBlock[] = [];
  let [removed, added]: [string[], string[]] = [[], []];
  let same: string[] = [];
  const add = (kind: LineBlock["kind"], lines: readonly string[]): void => {
    if (lines.length > 0) joined.push({ kind, lines });
  };
  const closeEdits = (): void => {
    add("removed", removed);
    add("added", added);
    [removed, added] = [[], []];
  };
  for (const { kind, lines } of blocks) {
    if (lines.length === 0) continue;
    if (kind === "same") {
      closeEdits();
      same = same.concat(lines);
      continue;
    }
    add("same", same);
    same = [];
    if (kind === "removed") removed = removed.concat(lines);
    else added = added.concat(lines);
  }
  closeEdits();
  add("same", same);
  return joined;
}
