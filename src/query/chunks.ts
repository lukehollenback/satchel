/**
 * Rows per statement for bulk writes. SQLite allows 32,766 variables in one statement, and the
 * widest table here has about 20 columns.
 */
const ROWS_PER_STATEMENT = 500;

/** A smaller `size` is for rows that each stand for many others. */
export function* inChunks<T>(
  rows: readonly T[],
  size: number = ROWS_PER_STATEMENT,
): Generator<readonly T[]> {
  for (let at = 0; at < rows.length; at += size) {
    yield rows.slice(at, at + size);
  }
}
