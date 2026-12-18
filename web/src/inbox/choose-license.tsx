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
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";
import { describeProblem, readItem, refreshInbox, type Tell } from "./item-actions.tsx";
import { ItemFrame, Name } from "./item-frame.tsx";

export type ChooseItem = Extract<InboxItemView, { readonly type: "choose-license" }>;

/** The choice that is not a license of the catalog. No id looks like it. */
const NEW_LICENSE = "new";
const MAX_NAME = 300;

export interface ChooseLicenseProps {
  readonly item: ChooseItem;
  readonly tell: Tell;
  readonly isOpen: boolean;
  readonly onToggle: (isOpen: boolean) => void;
}

/** Packs of one vendor without a license. The choice opens in the item (AC-U37). */
export function ChooseLicense({ item, tell, isOpen, onToggle }: ChooseLicenseProps) {
  const client = useQueryClient();
  const toggle = useRef<HTMLButtonElement>(null);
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
          onClick={isOpen ? close : open}
        >
          {isOpen ? "Cancel" : "Choose License"}
        </button>
      }
      form={isOpen && <ChoiceForm item={item} tell={tell} onDone={close} />}
    >
      <p>
        {packs.length === 0
          ? "All of these packs have a license now."
          : "No license was found. The one that you choose still has to be confirmed."}
      </p>
    </ItemFrame>
  );
}

interface ChoiceFormProps extends Pick<ChooseLicenseProps, "item" | "tell"> {
  readonly onDone: () => void;
}

function ChoiceForm({ item: { key, packs }, tell, onDone }: ChoiceFormProps) {
  const id = useId();
  const client = useQueryClient();
  const catalog = useRead<Licenses>("/licenses", undefined, { isLive: true });
  // Holds only what the person saw, so a pack that comes later is not selected.
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => idsOf(packs));
  const [choice, setChoice] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const licenses = catalog.data?.items ?? [];
  const chosen = packs.filter((pack) => selected.has(pack.id));

  const choose = useMutation({
    mutationFn: async () => {
      tell(null);
      const packIds = chosen.map((pack) => pack.id);
      await assertWithoutLicense(key, packIds, () => refreshInbox(client));
      const licenseName =
        choice === NEW_LICENSE ? name : licenses.find((license) => license.id === choice)?.name;
      const licenseId = choice === NEW_LICENSE ? await createLicense() : choice;
      const request: AssignLicenseRequest = { licenseId, packIds };
      await sendJson("POST", "/packs/license", request);
      // Before the item leaves, so that the focus is on it and goes on from there.
      onDone();
      await refreshInbox(client);
      tell(
        <>
          <Name>{licenseName ?? ""}</Name> was chosen for {formatCount(packIds.length, "pack")}. It
          still has to be confirmed.
        </>,
      );
    },
  });

  /** From here on it is one of the catalog, so that trying again does not make it twice. */
  const createLicense = async (): Promise<string> => {
    const request: CreateLicenseRequest = { name, url: url || null };
    const created = await sendJson<Created>("POST", "/licenses", request);
    await refreshInbox(client);
    setChoice(created.id);
    return created.id;
  };

  const select = (packId: string, isSelected: boolean): void => {
    const others = [...selected].filter((other) => other !== packId);
    setSelected(new Set(isSelected ? [...others, packId] : others));
  };
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (!choose.isPending) choose.mutate();
  };
  const isAllSelected = chosen.length === packs.length;

  return (
    <form className="choice" onSubmit={submit}>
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

/**
 * The server gives any pack another license, also one that somebody confirmed meanwhile. So what
 * the person saw is compared right before.
 */
async function assertWithoutLicense(
  key: string,
  packIds: readonly string[],
  refresh: () => Promise<void>,
): Promise<void> {
  const item = await readItem(key);
  const left = item?.type === "choose-license" ? idsOf(item.packs) : new Set();
  if (packIds.every((packId) => left.has(packId))) return;
  await refresh();
  throw new Error(
    "Some of these packs got a license meanwhile, so nothing was chosen. The list shows which are left.",
  );
}

function idsOf(packs: ChooseItem["packs"]): ReadonlySet<string> {
  return new Set(packs.map((pack) => pack.id));
}
