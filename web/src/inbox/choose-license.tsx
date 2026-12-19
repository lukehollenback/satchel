import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, type SubmitEvent, useId, useRef } from "react";

import type {
  AssignLicenseRequest,
  Created,
  CreateLicenseRequest,
  Licenses,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";
import { describeProblem, isConflict, readItem, refreshInbox, type Tell } from "./item-actions.tsx";
import { ItemFrame, Name } from "./item-frame.tsx";
import {
  type ChooseItem,
  changeChoice,
  closeChoice,
  idsOf,
  type LicenseChoice,
  type LicenseName,
  openChoice,
  tryChoice,
} from "./license-choices.ts";

/** The choice that is not a license of the catalog. No id looks like it. */
const NEW_LICENSE = "new";
const MAX_NAME = 300;

const NO_LONGER_WAITING =
  "Some of these packs no longer wait for a license, so nothing was chosen. The list shows which are left.";
const ONLY_ADDED = "so the license was added and no pack got it";

export interface ChooseLicenseProps {
  readonly item: ChooseItem;
  readonly tell: Tell;
  /** What the person chose so far, or undefined while the form is closed. */
  readonly choice: LicenseChoice | undefined;
}

/** Packs of one vendor without a license. The choice opens in the item (AC-U37). */
export function ChooseLicense({ item, tell, choice }: ChooseLicenseProps) {
  const client = useQueryClient();
  const toggle = useRef<HTMLButtonElement>(null);
  const { key, vendor, packs } = item;
  const [only] = packs.length === 1 ? packs : [];
  const isOpen = choice !== undefined;
  const isLocked = choice?.attempt?.isChanging === true;

  const open = (): void => {
    // Another page may have read the catalog long ago.
    void client.invalidateQueries({ queryKey: ["/licenses"] });
    openChoice(item);
  };
  const cancel = (): void => {
    toggle.current?.focus();
    closeChoice(key);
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
      form={isOpen && <ChoiceForm item={item} tell={tell} choice={choice} toggle={toggle} />}
    >
      <p>
        {packs.length === 0
          ? "None of these packs waits for a license here any more."
          : "No license was found. The one that you choose still has to be confirmed."}
      </p>
    </ItemFrame>
  );
}

interface ChoiceFormProps extends Pick<ChooseLicenseProps, "item" | "tell"> {
  readonly choice: LicenseChoice;
  /** What gets the focus when the form is closed with the focus in it. */
  readonly toggle: RefObject<HTMLButtonElement | null>;
}

function ChoiceForm({ item: { key, packs }, tell, choice, toggle }: ChoiceFormProps) {
  const { selected, license: licenseId, name, url, added, attempt, problem } = choice;
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  useFocusHandedOn(form, toggle);
  const client = useQueryClient();
  const catalog = useRead<Licenses>("/licenses", undefined, { isLive: true });
  const inCatalog: readonly LicenseName[] = catalog.data?.items ?? [];
  const isMissing = added !== null && !inCatalog.some((license) => license.id === added.id);
  const licenses = isMissing ? [added, ...inCatalog] : inCatalog;
  const chosen = packs.filter((pack) => selected.has(pack.id));

  const choose = (): Promise<void> =>
    tryChoice(key, async ({ isCancelled, change }) => {
      tell(null);
      const packIds = chosen.map((pack) => pack.id);
      const isNew = licenseId === NEW_LICENSE;
      const license = isNew
        ? await change(addLicense)
        : licenses.find((candidate) => candidate.id === licenseId);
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
      closeChoice(key);
      await refreshInbox(client);
      tell(
        <>
          <Name>{license.name}</Name> was chosen for {formatCount(packIds.length, "pack")}. It still
          has to be confirmed.
        </>,
      );
    });

  /** From here on it is selected like one of the catalog, so trying again does not add it twice. */
  const addLicense = async (): Promise<LicenseName> => {
    const request: CreateLicenseRequest = { name, url: url || null };
    const created = await sendJson<Created>("POST", "/licenses", request);
    const license = { id: created.id, name };
    changeChoice(key, { added: license, license: license.id });
    return license;
  };

  const select = (packId: string, isSelected: boolean): void => {
    const others = [...selected].filter((other) => other !== packId);
    changeChoice(key, { selected: new Set(isSelected ? [...others, packId] : others) });
  };
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    void choose();
  };
  const isAllSelected = chosen.length === packs.length;

  return (
    <form ref={form} className="choose-license" onKeyDown={keepEnterFromChoices} onSubmit={submit}>
      <fieldset>
        <legend>Packs</legend>
        {packs.length > 1 && (
          <button
            type="button"
            className="plain"
            onClick={() =>
              changeChoice(key, { selected: isAllSelected ? new Set() : idsOf(packs) })
            }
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
        value={licenseId}
        onChange={(event) => changeChoice(key, { license: event.target.value })}
      >
        <option value="">Select a license</option>
        <option value={NEW_LICENSE}>New License</option>
        {licenses.map((license) => (
          <option key={license.id} value={license.id}>
            {license.name}
          </option>
        ))}
      </select>
      {licenseId === NEW_LICENSE && (
        <>
          <label htmlFor={`${id}name`}>Name</label>
          <input
            id={`${id}name`}
            required
            maxLength={MAX_NAME}
            value={name}
            onChange={(event) => changeChoice(key, { name: event.target.value })}
          />
          <label htmlFor={`${id}url`}>Address, if there is one</label>
          <input
            id={`${id}url`}
            type="url"
            value={url}
            onChange={(event) => changeChoice(key, { url: event.target.value })}
          />
        </>
      )}
      <p className="bad" role="alert">
        {problem ?? (catalog.error && describeProblem(catalog.error))}
      </p>
      <button
        type="submit"
        className="act"
        disabled={chosen.length === 0}
        aria-disabled={attempt !== null}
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
