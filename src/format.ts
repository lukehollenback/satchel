// Numbers as a person reads them, for the server and for the pages.

const NUMBERS = new Intl.NumberFormat("en");
const SIZES = new Intl.NumberFormat("en", { maximumFractionDigits: 1 });
const UNITS = ["KB", "MB", "GB"] as const;

export function formatNumber(value: number): string {
  return NUMBERS.format(value);
}

/** "1 asset" or "1,382 assets". The noun is in the singular and takes an s. */
export function formatCount(count: number, noun: string): string {
  return `${formatNumber(count)} ${noun}${count === 1 ? "" : "s"}`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return formatCount(bytes, "byte");
  let [size, unit] = [bytes / 1024, 0];
  // What would be written as 1,024 is one of the next unit.
  while (Math.round(size * 10) >= 10_240 && unit < UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${SIZES.format(size)} ${UNITS[unit]}`;
}
