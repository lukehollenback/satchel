import type { PackDetailsView } from "../../src/api/contract.ts";

type Status = PackDetailsView["status"];

/** What the forms of an asset and of a pack have in common (spec §3.1). */
export interface CommonForm {
  readonly tags: readonly string[];
  /** Empty for none of its own. */
  readonly licenseId: string;
  /** Only a person ignores something. All other states come from what was done with it. */
  readonly state: "used" | "ignored";
}

export const stateOf = (status: Status): CommonForm["state"] =>
  status === "ignored" ? "ignored" : "used";

interface CommonFields {
  readonly tags?: string[];
  readonly licenseId?: string | null;
  readonly isIgnored?: boolean;
}

/** The fields to send for what was changed in the form. */
export function fieldsToSend<T extends CommonForm>(
  changed: Partial<T>,
): Omit<Partial<T>, keyof CommonForm> & CommonFields {
  const { licenseId, state, tags, ...others } = changed;
  return {
    ...others,
    ...(tags === undefined ? {} : { tags: [...tags] }),
    ...(licenseId === undefined ? {} : { licenseId: licenseId || null }),
    ...(state === undefined ? {} : { isIgnored: state === "ignored" }),
  };
}
