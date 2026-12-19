import type {
  ForetellRestoreRequest,
  ForetoldRestores,
  InboxItemView,
  RestoreRequest,
  Restores,
} from "../../../src/api/contract.ts";
import { MAX_RESTORED_PACKS } from "../../../src/rules/restores.ts";
import { ApiError, sendJson } from "../api.ts";
import { idsOf, selectIn } from "./license-choices.ts";
import { createNoticeForms, idOfForm, type NoticeForm } from "./notice-forms.ts";
import type { ForetoldPack } from "./restore-words.ts";

export type ClaimsItem = Extract<InboxItemView, { readonly type: "sidecar-claims" }>;
/** A pack that is restored from its own panel, without any notice. */
export type OwnSidecar = Pick<ClaimsItem, "key" | "packs">;
type Pack = ClaimsItem["packs"][number];

export interface PackRestore extends NoticeForm<ClaimsItem | OwnSidecar> {
  readonly selected: ReadonlySet<string>;
  /** Those that were another pack by then than the one that was shown. */
  readonly changed: ReadonlySet<string>;
  /** What would change for the selected packs, or null until it was shown. */
  readonly shown: readonly ForetoldPack[] | null;
}

export const packRestores = createNoticeForms<PackRestore>();

/** A look at many large packs reads all of their sidecars and takes the changes back. */
const LOOK_LIMIT_MS = 300_000;

const LOST =
  "Satchel cannot be reached, so the restore may have begun. Look at what changes again.";

/** Opens the form. A single pack is the only choice, so what would change is shown at once. */
export function openRestore(place: string, item: PackRestore["item"]): void {
  const selected = idsOf(item.packs.slice(0, MAX_RESTORED_PACKS));
  packRestores.open({ place, item, selected, changed: new Set(), shown: null });
  if (item.packs.length === 1) void showChangesOf(idOfForm(place, item.key), item.packs);
}

/** Another selection is another question, so nothing that was shown counts any more (AC-U205). */
export function selectPacks(
  id: string,
  { selected }: PackRestore,
  packs: readonly Pack[],
  isSelected: boolean,
): void {
  packRestores.change(id, {
    selected: selectIn(selected, packs, isSelected),
    shown: null,
    attempt: null,
    problem: null,
  });
}

/** What was shown, if that was for exactly these packs. */
export function shownFor(
  { shown }: PackRestore,
  packs: readonly Pack[],
): readonly ForetoldPack[] | null {
  const ids = idsOf(packs);
  const isSame = shown?.length === ids.size && shown.every((pack) => ids.has(pack.packId));
  return isSame ? shown : null;
}

/** Asks what a restore of these packs would change. It changes nothing (AC-S19). */
export const showChangesOf = (id: string, packs: readonly Pack[]): Promise<void> =>
  packRestores.attempt(id, async ({ isCancelled }) => {
    packRestores.change(id, { shown: null });
    const request: ForetellRestoreRequest = { packIds: packs.map((pack) => pack.id) };
    const { packs: shown } = await sendJson<ForetoldRestores>(
      "POST",
      "/restore/foretold",
      request,
      {
        limitMs: LOOK_LIMIT_MS,
      },
    );
    if (!isCancelled()) packRestores.change(id, { shown, changed: new Set() });
  });

/** A pack that can be restored has both of what the request names. */
export const canRestore = ({ sidecar, revision }: ForetoldPack): boolean =>
  sidecar !== null && revision !== null;

export async function sendRestore(shown: readonly ForetoldPack[]): Promise<Restores> {
  const request: RestoreRequest = {
    packs: shown.flatMap(({ packId, sidecar, revision }) =>
      sidecar === null || revision === null ? [] : [{ packId, sidecar, revision }],
    ),
  };
  try {
    return await sendJson("POST", "/restore", request);
  } catch (error) {
    const isLost = error instanceof ApiError && error.code === "offline";
    throw isLost ? new Error(LOST, { cause: error }) : error;
  }
}
