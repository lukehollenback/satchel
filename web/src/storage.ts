/**
 * What this browser remembers. A browser that blocks the data of sites refuses even to name the
 * storage (AC-U47). The answer is then null, and the page works with what it has.
 */
export function withStorage<T>(use: (storage: Storage) => T): T | null {
  try {
    return use(localStorage);
  } catch {
    return null;
  }
}
