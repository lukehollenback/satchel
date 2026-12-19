import { useState } from "react";

import type { Licenses, PackDetailsView } from "../../src/api/contract.ts";
import { MAX_LABEL } from "../../src/rules/value-fields.ts";
import type { CommonForm } from "./common-form.ts";
import { ChipsRow, ChoiceRow } from "./edit-form.tsx";
import { useRead } from "./queries.ts";
import type { EditField } from "./use-edit.ts";
import { useOffers } from "./use-offers.ts";
import { STATUS_LABELS } from "./words.ts";

// The rows that the forms of an asset and of a pack have in common.

interface Choice {
  readonly value: string;
  readonly label: string;
}

export const labelOf = (choices: readonly Choice[], value: string): string =>
  choices.find((choice) => choice.value === value)?.label ?? "";

/** Gives the field, which needs the words for a value that is no text. */
type Read<T> = (say: (value: T) => string) => EditField<T>;

export function TagsRow({ read }: { readonly read: Read<readonly string[]> }) {
  const { value, ...tags } = read((names) => names.join(", "));
  const [typed, setTyped] = useState("");
  const offers = useOffers("tag", typed);
  return (
    <ChipsRow
      label="Tags"
      addLabel="Add Tag"
      maxLength={MAX_LABEL}
      values={value}
      offers={offers}
      onType={setTyped}
      {...tags}
    />
  );
}

export interface LicenseRowProps {
  /** The one that it has, which is there at once, before the others were read. */
  readonly license: PackDetailsView["license"];
  /** What it is called to have none of its own. */
  readonly none: string;
  readonly read: Read<string>;
}

export function LicenseRow({ license, none, read }: LicenseRowProps) {
  const catalog = useRead<Licenses>("/licenses", undefined, { isLive: true });
  const listed = catalog.data?.items ?? (license === null ? [] : [license]);
  const choices = [
    { value: "", label: none },
    ...listed.map(({ id, name }) => ({ value: id, label: name })),
  ];
  return (
    <ChoiceRow label="License" choices={choices} {...read((value) => labelOf(choices, value))} />
  );
}

export interface StateRowProps {
  readonly status: PackDetailsView["status"];
  readonly read: Read<CommonForm["state"]>;
}

export function StateRow({ status, read }: StateRowProps) {
  const choices = [
    { value: "used", label: STATUS_LABELS[status === "ignored" ? "imported" : status] },
    { value: "ignored", label: STATUS_LABELS.ignored },
  ] as const;
  return (
    <ChoiceRow label="Status" choices={choices} {...read((value) => labelOf(choices, value))} />
  );
}
