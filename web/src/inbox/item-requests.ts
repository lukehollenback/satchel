import type { DismissRequest, InboxItemView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import type { ItemAction } from "./item-actions.tsx";

/** Names what the person saw, so that nothing else is dismissed (AC-U9). */
export function dismissal({ key, fingerprint }: InboxItemView): ItemAction {
  const request: DismissRequest = { key, fingerprint };
  return {
    send: () => sendJson("POST", "/inbox/dismissals", request),
    done: "was dismissed.",
  };
}
