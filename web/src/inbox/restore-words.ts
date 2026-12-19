import type { ForetoldRestores } from "../../../src/api/contract.ts";
import { LICENSE_TERMS } from "../../../src/rules/license-terms.ts";
import { LICENSE_FIELDS } from "../licenses/license-fields.ts";
import {
  ENTITLEMENT_LABELS,
  formatCount,
  KIND_NAMES,
  LICENSE_STATE_LABELS,
  STATUS_LABELS,
  TERM_VALUE_LABELS,
} from "../words.ts";

export type ForetoldPack = ForetoldRestores["packs"][number];
export type ForetoldChange = ForetoldPack["changes"][number];
type LeftOutReason = ForetoldPack["leftOut"][number]["reason"];

/** Values by the names that a sidecar has for them. Those of a license are at its fields. */
const FIELD_LABELS: ReadonlyMap<string, string> = new Map([
  ["name", "Name"],
  ["description", "Description"],
  ["vendor", "Vendor"],
  ["collection", "Collection"],
  ["source_url", "Source"],
  ["version", "Version"],
  ["status", "Status"],
  ["kind", "Kind"],
  ["style", "Style"],
  ["license", "License"],
  ["license_state", "License State"],
  ["confirmed_copy", "Confirmed Copy"],
  ["files", "Files"],
  ["frames", "Frames"],
  ["forms", "Forms"],
  ["primary_file", "Main File"],
  ["grouped_by", "Grouped By"],
  ["tags", "Tags"],
  ["tag_sources", "Tags"],
  ["entitlement", "Purchase"],
  ["entitlement.license", "Purchased License"],
]);

/** Texts of these are what goes away and what is added, and not one value after another. */
const LISTS: ReadonlySet<string> = new Set(["files", "frames", "forms", "tags"]);

const VALUE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  status: STATUS_LABELS,
  kind: KIND_NAMES,
  license_state: LICENSE_STATE_LABELS,
  grouped_by: { human: "Person" },
};

/** Why a restore drops something that the sidecar says (spec §6.4). */
export const LEFT_OUT_LABELS: Readonly<Record<LeftOutReason, string>> = {
  no_file: "No File",
  several_files: "Several Files",
  other_entry: "Files of Another Entry",
  mixed_licenses: "Files with Different Licenses",
  same_group: "Frames or Forms of an Existing Group",
  license_twice: "Other Terms for a License Named Before",
  confirmation: "Confirmed with Other Terms",
  other_license: "Short Name of Another License",
  unnamed_license: "License That Nothing Uses",
};

/** A change in the words of the pages. */
export interface WordedChange {
  /** What it is about, when that is not the pack itself. */
  readonly subject: string | null;
  readonly label: string;
  readonly from: string | null;
  readonly to: string | null;
  /** The texts are what goes away and what is added. */
  readonly isList: boolean;
}

export function wordChange({ subject, field, from, to, isRecord }: ForetoldChange): WordedChange {
  const term = LICENSE_TERMS.find(({ key }) => key === field);
  const values: Readonly<Record<string, string>> | undefined =
    term === undefined ? VALUE_LABELS[field] : TERM_VALUE_LABELS;
  const word = (text: string | null): string | null =>
    text === null || isRecord ? text : (values?.[text] ?? text);
  const label = labelOf(subject.about, field);
  return {
    subject:
      subject.about === "pack" ? null : (subject.name ?? formatCount(subject.count, "Asset")),
    label: isRecord ? `${label}, Written By` : label,
    from: word(from),
    to: word(to),
    isList: !isRecord && LISTS.has(field),
  };
}

function labelOf(about: ForetoldChange["subject"]["about"], field: string): string {
  const [name = field, part] = field.split(".");
  const term = LICENSE_TERMS.find(({ key }) => key === name);
  if (term !== undefined) {
    if (part === undefined) return term.label;
    return `${term.label}, ${part === "note" ? "Note" : "Quote"}`;
  }
  // The pages have the same names for these, written as in JavaScript.
  const key = (part ?? name).replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase());
  if (name === "entitlement" && key in ENTITLEMENT_LABELS) {
    return `Purchase, ${ENTITLEMENT_LABELS[key as keyof typeof ENTITLEMENT_LABELS]}`;
  }
  if (about === "license") {
    if (name === "copies") return "Copies";
    return LICENSE_FIELDS.find((known) => known.key === key)?.label ?? field;
  }
  return FIELD_LABELS.get(field) ?? field;
}
