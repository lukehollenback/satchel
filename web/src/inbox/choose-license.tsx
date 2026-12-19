import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type SubmitEvent, useId, useRef, useState } from "react";

import type {
  AssignLicenseRequest,
  Created,
  CreateLicenseRequest,
  InboxItemView,
  Licenses,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";
import { describeProblem, isConflict, readItem, refreshInbox, type Tell } from "./item-actions.tsx";
import { ItemFrame, Name } from "./item-frame.tsx";

export type ChooseItem = Extract<InboxItemView, { readonly type: "choose-license" }>;

/** The choice that is not a license of the catalog. No id looks like it. */
const NEW_LICENSE = "new";
const MAX_NAME = 300;

const NO_LONGER_WAITING =
  "Some of these packs no longer wait for a license, so nothing was chosen. The list shows which are left.";
const ONLY_ADDED = "so the license was added and no pack got it";

type LicenseName = Pick<Licenses["items"][number], "id" | "name">;

export interface ChooseLicenseProps {
  readonly item: ChooseItem;
  readonly tell: Tell;
  readonly isOpen: boolean;
  readonly onToggle: (isOpen: boolean) => void;
}

/** One try to give the packs a license. */
interface Attempt {
  /** The person closed the form, so nothing more may be sent for it. */
  isCancelled: boolean;
  /** Something is being changed, which cannot be taken back. */
  isChanging: boolean;
}

/** Packs of one vendor without a license. The choice opens in the item (AC-U37). */
export function ChooseLicense({ item, tell, isOpen, onToggle }: ChooseLicenseProps) {
  const client = useQueryClient();
  const toggle = useRef<HTMLButtonElement>(null);
  // Known at once, for a click that comes before the next render.
  const attempt = useRef<Attempt | null>(null);
  const [isLocked, setLocked] = useState(false);
  const { vendor, packs } = item;
  const [only] = packs.length === 1 ? packs : [];

  const open = (): void => {
    // Another page may have read the catalog long ago.
    void client.invalidateQueries({ queryKey: ["/licenses"] });
    onToggle(true);
  };
  const close = (): void => {
    toggle.current?.focus();
    onToggle(false);
  };
  const cancel = (): void => {
    if (attempt.current?.isChanging) return;
    if (attempt.current) attempt.current.isCancelled = true;
    attempt.current = null;
    close();
  };
  const tryIt: TryIt = async (run) => {
    const own: Attempt = { isCancelled: false, isChanging: false };
    attempt.current = own;
    try {
      await run({
        isCancelled: () => own.isCancelled,
        change: async (send) => {
          own.isChanging = true;
          setLocked(true);
          try {
            return await send();
          } finally {
            own.isChanging = false;
            setLocked(false);
          }
        },
      });
    } finally {
      if (attempt.current === own) attempt.current = null;
    }
  };

  return (
    <ItemFrame
      title={
        only ? (
          <>
            Choose a license for <Name>{only.name}</Name>
          </>
        ) : (
          <>
            Choose a license for {formatCount(packs.length, "pack")}{" "}
            {vendor === null ? (
              "without a vendor"
            ) : (
              <>
                by <Name>{vendor}</Name>
              </>
            )}
          </>
        )
      }
      actions={
        <button
          ref={toggle}
          type="button"
          className={isOpen ? "plain" : "act"}
          aria-expanded={isOpen}
          aria-disabled={isLocked}
          onClick={isOpen ? cancel : open}
        >
          {isOpen ? "Cancel" : "Choose License"}
        </button>
      }
      form={isOpen && <ChoiceForm item={item} tell={tell} tryIt={tryIt} onDone={close} />}
    >
      <p>
        {packs.length === 0
          ? "None of these packs waits for a license here any more."
          : "No license was found. The one that you choose still has to be confirmed."}
      </p>
    </ItemFrame>
  );
}

interface Trying {
  readonly isCancelled: () => boolean;
  /** Sends a request that changes something. Until it is answered, the form cannot be closed. */
  readonly change: <T>(send: () => Promise<T>) => Promise<T>;
}

/** Runs an attempt that "Cancel" can stop, until something is being changed (AC-U63). */
type TryIt = (run: (trying: Trying) => Promise<void>) => Promise<void>;

interface ChoiceFormProps extends Pick<ChooseLicenseProps, "item" | "tell"> {
  readonly tryIt: TryIt;
  readonly onDone: () => void;
}

function ChoiceForm({ item: { key, packs }, tell, tryIt, onDone }: ChoiceFormProps) {
  const id = useId();
  const client = useQueryClient();
  const catalog = useRead<Licenses>("/licenses", undefined, { isLive: true });
  // Holds only what the person saw, so a pack that comes later is not selected.
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => idsOf(packs));
  const [choice, setChoice] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  /** The license that was added here, which the catalog may not have yet. */
  const [added, setAdded] = useState<LicenseName | null>(null);
  const inCatalog: readonly LicenseName[] = catalog.data?.items ?? [];
  const isMissing = added !== null && !inCatalog.some((license) => license.id === added.id);
  const licenses = isMissing ? [added, ...inCatalog] : inCatalog;
  const chosen = packs.filter((pack) => selected.has(pack.id));

  // Known at once, while the next render is still to come (AC-U64).
  const isSending = useRef(false);
  const choose = useMutation({
    onSettled: () => {
      isSending.current = false;
    },
    mutationFn: () =>
      tryIt(async ({ isCancelled, change }) => {
        tell(null);
        const packIds = chosen.map((pack) => pack.id);
        const isNew = choice === NEW_LICENSE;
        const license = isNew
          ? await change(addLicense)
          : licenses.find((candidate) => candidate.id === choice);
        if (license === undefined) return;
        try {
          const areWaiting = await stillWait(key, packIds);
          if (isCancelled()) {
            if (isNew) tell(describeLeftOver(license.name));
            return;
          }
          if (!areWaiting) throw new Error(NO_LONGER_WAITING);
          const request: AssignLicenseRequest = {
            licenseId: license.id,
            packIds,
            seenLicenseId: null,
          };
          await change(() => sendJson("POST", "/packs/license", request));
        } catch (error) {
          if (isCancelled()) {
            if (isNew) tell(describeLeftOver(license.name));
            return;
          }
          // Nothing waits for it, or the error would be lost when the form is closed meanwhile.
          void refreshInbox(client);
          if (isConflict(error)) throw new Error(NO_LONGER_WAITING, { cause: error });
          if (!isNew) throw error;
          throw new Error(describeProblem(error as Error, ONLY_ADDED), { cause: error });
        }
        // Before the item leaves, so that the focus is on it and goes on from there.
        onDone();
        await refreshInbox(client);
        tell(
          <>
            <Name>{license.name}</Name> was chosen for {formatCount(packIds.length, "pack")}. It
            still has to be confirmed.
          </>,
        );
      }),
  });

  /** From here on it is selected like one of the catalog, so trying again does not add it twice. */
  const addLicense = async (): Promise<LicenseName> => {
    const request: CreateLicenseRequest = { name, url: url || null };
    const { id: licenseId } = await sendJson<Created>("POST", "/licenses", request);
    const license = { id: licenseId, name };
    setAdded(license);
    setChoice(licenseId);
    return license;
  };

  const select = (packId: string, isSelected: boolean): void => {
    const others = [...selected].filter((other) => other !== packId);
    setSelected(new Set(isSelected ? [...others, packId] : others));
  };
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (isSending.current) return;
    isSending.current = true;
    choose.mutate();
  };
  const isAllSelected = chosen.length === packs.length;

  return (
    <form className="choose-license" onKeyDown={keepEnterFromChoices} onSubmit={submit}>
      <fieldset>
        <legend>Packs</legend>
        {packs.length > 1 && (
          <button
            type="button"
            className="plain"
            onClick={() => setSelected(isAllSelected ? new Set() : idsOf(packs))}
          >
            {isAllSelected ? "Select None" : "Select All"}
          </button>
        )}
        <ul>
          {packs.map((pack) => (
            <li key={pack.id}>
              <label>
                <input
                  type="checkbox"
                  checked={selected.has(pack.id)}
                  onChange={(event) => select(pack.id, event.target.checked)}
                />
                <Name>{pack.name}</Name>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <label htmlFor={`${id}license`}>License</label>
      <select
        id={`${id}license`}
        required
        value={choice}
        onChange={(event) => setChoice(event.target.value)}
      >
        <option value="">Select a license</option>
        <option value={NEW_LICENSE}>New License</option>
        {licenses.map((license) => (
          <option key={license.id} value={license.id}>
            {license.name}
          </option>
        ))}
      </select>
      {choice === NEW_LICENSE && (
        <>
          <label htmlFor={`${id}name`}>Name</label>
          <input
            id={`${id}name`}
            required
            maxLength={MAX_NAME}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <label htmlFor={`${id}url`}>Address, if there is one</label>
          <input
            id={`${id}url`}
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </>
      )}
      <p className="bad" role="alert">
        {(choose.error ?? catalog.error) &&
          describeProblem(choose.error ?? (catalog.error as Error))}
      </p>
      <button
        type="submit"
        className="act"
        disabled={chosen.length === 0}
        aria-disabled={choose.isPending}
      >
        Choose for {formatCount(chosen.length, "Pack")}
      </button>
    </form>
  );
}

/** Whether the packs are still in the item, which is not so when one was ignored, for example. */
async function stillWait(key: string, packIds: readonly string[]): Promise<boolean> {
  const item = await readItem(key);
  const left = item?.type === "choose-license" ? idsOf(item.packs) : new Set();
  return packIds.every((packId) => left.has(packId));
}

function describeLeftOver(name: string) {
  return (
    <>
      <Name>{name}</Name> was added to the licenses, and no pack got it.
    </>
  );
}

function idsOf(packs: ChooseItem["packs"]): ReadonlySet<string> {
  return new Set(packs.map((pack) => pack.id));
}
