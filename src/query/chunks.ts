/**
 * Rows per statement for bulk writes. SQLite allows 32,766 variables in one statement, and the
 * widest table here has about 20 columns.
 */
const ROWS_PER_STATEMENT = 500;

export function* inChunks<T>(rows: readonly T[]): Generator<readonly T[]> {
  for (let at = 0; at < rows.length; at += ROWS_PER_STATEMENT) {
    yield rows.slice(at, at + ROWS_PER_STATEMENT);
  }
}
