import { type RawBuilder, sql } from "kysely";

/**
 * Whether the license with this id has a saved copy of its text, for the mark "Copy missing" (spec
 * §7.1). Null without a license. `toCopyMark` reads the result.
 */
export function selectCopyMark(licenseId: RawBuilder<string | null>): RawBuilder<number | null> {
  return sql<number | null>`CASE WHEN ${licenseId} IS NOT NULL THEN EXISTS (
    SELECT 1 FROM license_copies WHERE license_copies.license_id = ${licenseId}
  ) END`;
}

export function toCopyMark(value: number | null): boolean | null {
  return value === null ? null : value === 1;
}
