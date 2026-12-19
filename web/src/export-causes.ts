import type { SidecarExportView } from "../../src/api/contract.ts";
import type { Address } from "./address.ts";
import { NOTICES } from "./notice-words.ts";

export type LeftOutPack = NonNullable<SidecarExportView>["leftOut"][number];

interface CauseWords {
  readonly label: string;
  /** Where a person decides about it. */
  readonly to?: Address;
}

const inInbox = (about: "pack" | "archive"): Address => ({ page: "inbox", about, filter: {} });

/** What the Inbox lists has the title and the place that it has there. */
const CAUSES: Readonly<Record<Exclude<LeftOutPack["cause"], "other">, CauseWords>> = {
  claims: { label: NOTICES["sidecar-claims"].title, to: inInbox("pack") },
  pending: { label: NOTICES["sidecar-changed"].title, to: inInbox("archive") },
  unusable: { label: NOTICES["sidecar-invalid"].title, to: inInbox("archive") },
  gone: { label: "Archive Missing or Changed" },
  not_imported: { label: "Not Imported" },
  changing: { label: "Changed During the Export" },
  interrupted: { label: "Interrupted" },
  ended: { label: "Not Reached" },
  too_large: { label: "Sidecar over 32 MiB" },
  unreadable: { label: "Sidecar Not Readable" },
  disk_full: { label: "Disk Full" },
  no_access: { label: "No Write Access" },
  in_use: { label: "Sidecar in Use" },
  read_only: { label: "Downloads Read-Only" },
  long_name: { label: "Archive Name Too Long" },
};

/** Why an export left a pack out, short. What has no short name keeps its sentence. */
export const describeCause = ({ cause, reason }: LeftOutPack): CauseWords =>
  cause === "other" ? { label: reason } : CAUSES[cause];
