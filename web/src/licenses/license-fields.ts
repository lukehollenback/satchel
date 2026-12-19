import type { EditLicenseRequest, LicenseDetailsView } from "../../../src/api/contract.ts";
import type { GlyphName } from "../glyphs.ts";
import { cleanNote } from "./term-drafts.ts";

type FieldKey = keyof NonNullable<EditLicenseRequest["details"]>;

/** What a license says about itself beside its terms, as the form shows it (spec §3.1). */
export type LicenseFields = Readonly<Record<FieldKey, string>>;

export interface LicenseField {
  readonly key: FieldKey;
  readonly label: string;
  /** For the news about it. */
  readonly glyph: GlyphName;
  readonly maxLength: number;
  /** Whether it has several lines. */
  readonly isLong?: boolean;
}

const MAX_LINE = 300;

/** In the order of the form. */
export const LICENSE_FIELDS: readonly LicenseField[] = [
  { key: "name", label: "Name", glyph: "license", maxLength: MAX_LINE },
  { key: "version", label: "Version", glyph: "license", maxLength: MAX_LINE },
  { key: "publisher", label: "Publisher", glyph: "license", maxLength: MAX_LINE },
  { key: "spdxId", label: "SPDX ID", glyph: "license", maxLength: MAX_LINE },
  { key: "url", label: "Source", glyph: "external", maxLength: 2048 },
  { key: "creditText", label: "Credit Text", glyph: "license", maxLength: 10_000, isLong: true },
];

/** With an empty text for what is not known. */
export function fieldsOf(license: LicenseDetailsView): LicenseFields {
  const values = LICENSE_FIELDS.map(({ key }) => [key, license[key] ?? ""]);
  return Object.fromEntries(values) as LicenseFields;
}

/** Only white space around it is different, which is never saved (AC-U73). */
export function isSameText(typed: string | undefined, saved: string): boolean {
  return typed !== undefined && cleanNote(typed) === saved;
}

/** As the server keeps them, so that white space around one is no news later. */
export function cleanFields(fields: Partial<LicenseFields>): Partial<LicenseFields> {
  return Object.fromEntries(Object.entries(fields).map(([key, text]) => [key, cleanNote(text)]));
}
