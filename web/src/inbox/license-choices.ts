import type { InboxItemView, Licenses } from "../../../src/api/contract.ts";
import { createNoticeForms, type NoticeForm } from "./notice-forms.ts";

export type ChooseItem = Extract<InboxItemView, { readonly type: "choose-license" }>;
export type LicenseName = Pick<Licenses["items"][number], "id" | "name">;

/** What a person typed and chose in "Choose License". */
export interface LicenseChoice extends NoticeForm<ChooseItem> {
  /** Holds only what the person saw, so a pack that comes later is not selected. */
  readonly selected: ReadonlySet<string>;
  /** What is selected in the list of licenses, or empty. */
  readonly license: string;
  readonly name: string;
  readonly url: string;
  /** The license that was added here, which the catalog may not have yet. */
  readonly added: LicenseName | null;
}

export const licenseChoices = createNoticeForms<LicenseChoice>();

type Packs = readonly { readonly id: string }[];

export const idsOf = (packs: Packs): ReadonlySet<string> => new Set(packs.map((pack) => pack.id));

/** The selection with these packs in it, or without them. */
export function selectIn(
  selected: ReadonlySet<string>,
  packs: Packs,
  isSelected: boolean,
): ReadonlySet<string> {
  const ids = idsOf(packs);
  const others = [...selected].filter((id) => !ids.has(id));
  return new Set(isSelected ? [...others, ...ids] : others);
}
