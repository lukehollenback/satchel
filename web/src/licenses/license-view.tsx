import { useCallback, useMemo, useState } from "react";

import type {
  Confirmed,
  ConfirmLicenseRequest,
  Created,
  EditTermsRequest,
  LicenseDetailsView,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { go } from "../navigation.tsx";
import { formatCount } from "../words.ts";
import { CopySection } from "./copy-section.tsx";
import { LicenseBar } from "./license-bar.tsx";
import { describeChanges, type Mine, NOTHING_MINE } from "./license-changes.ts";
import { changeDraft, moveDraft, useLicenseDraft } from "./license-draft.ts";
import { changedPacks, choose, isChosen, type LicenseUse } from "./pack-choices.ts";
import { describePacks, stateOf } from "./pack-counts.ts";
import { PackList } from "./pack-list.tsx";
import { dropSent, listTermEdits } from "./term-drafts.ts";
import { TermList } from "./term-list.tsx";
import { problemOf, useChange } from "./use-change.ts";
import { WhatChanged } from "./what-changed.tsx";

/** One license with all that a person decides about it (spec §11). */
export function LicenseView({ license }: { readonly license: LicenseDetailsView }) {
  const { id, name, url, uses, copies, packs } = license;
  const draft = useLicenseDraft(id);
  /** The license as the person knows it. What differs from it is told as news (AC-U32). */
  const [known, setKnown] = useState(license);
  const [mine, setMine] = useState<Mine>(NOTHING_MINE);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const edits = listTermEdits(license.terms, draft.terms);
  const changed = useMemo(() => changedPacks(known, license), [known, license]);
  const changes = useMemo(() => describeChanges(known, license, mine), [known, license, mine]);
  const chosen = useMemo(
    () => uses.filter((use) => isChosen(use, draft.choices, changed)),
    [uses, draft.choices, changed],
  );

  /** The person knows this state now. What was not selected because it changed stays so. */
  const acknowledge = (): void => {
    const open = uses.filter(
      ({ packId, revision }) =>
        changed.has(packId) && draft.choices.get(packId)?.revision !== revision,
    );
    changeDraft(id, ({ choices }) => ({ choices: choose(choices, open, false) }));
    setKnown(license);
    setRefusal(null);
  };
  const refuse = (message: string): void => {
    setResult(null);
    setRefusal(message);
  };

  const save = useChange({
    send: (request: EditTermsRequest) =>
      sendJson<Created>("PATCH", `/licenses/${id}/terms`, request),
    onSent: (saved, { terms }) => {
      // The server took it, so what the page showed was the newest state.
      acknowledge();
      if (saved.id === id) {
        setMine((before) => ({ ...before, terms: { ...before.terms, ...terms } }));
        return;
      }
      changeDraft(id, (before) => ({ terms: dropSent(before.terms, terms) }));
      moveDraft(id, saved.id, name);
      go({ page: "license", id: saved.id, filter: {} }, { isReplacing: true });
    },
    onShown: (_, { terms }) => {
      changeDraft(id, (before) => ({ terms: dropSent(before.terms, terms) }));
      setResult("The terms are saved.");
    },
    onConflict: refuse,
  });

  const confirm = useChange({
    send: (request: ConfirmLicenseRequest) =>
      sendJson<Confirmed>("POST", `/licenses/${id}/confirmations`, request),
    onSent: (_, request) => {
      acknowledge();
      const packIds = new Set([...mine.packIds, ...request.packs.map((pack) => pack.packId)]);
      setMine((before) => ({ ...before, packIds }));
    },
    onShown: ({ confirmed }) => setResult(`Confirmed for ${formatCount(confirmed, "pack")}.`),
    onConflict: refuse,
  });

  const onChoose = useCallback(
    (packsToChange: readonly LicenseUse[], isWanted: boolean) =>
      changeDraft(id, ({ choices }) => ({ choices: choose(choices, packsToChange, isWanted) })),
    [id],
  );
  const onCopySaved = (copyId: string): void =>
    setMine((before) => ({ ...before, copyIds: new Set([...before.copyIds, copyId]) }));

  return (
    <>
      <h1 dir="auto">{name}</h1>
      <p className="facts">
        <LicenseStateLabel state={stateOf(packs)} hasCopy={copies.length > 0} />
        {url !== null && (
          <a href={url} target="_blank" rel="noreferrer">
            Open the Original
          </a>
        )}
      </p>
      <p className="quiet">
        {describePacks(packs, uses.length === 1 ? " has this license" : " have this license")}.
      </p>
      {draft.copiedFrom !== null && (
        <p className="good">
          The terms are saved. This is your own copy of <bdi>{draft.copiedFrom}</bdi>, and the packs
          that had that license have this one now.
        </p>
      )}
      <WhatChanged refusal={refusal} changes={changes} onDismiss={acknowledge} />
      <TermList
        terms={license.terms}
        drafts={draft.terms}
        onEdit={(key, edit) => {
          setResult(null);
          changeDraft(id, ({ terms }) => ({
            terms: { ...terms, [key]: { ...terms[key], ...edit } },
          }));
        }}
      />
      <CopySection license={license} draft={draft} onSaved={onCopySaved} />
      <PackList uses={uses} chosen={chosen} onChoose={onChoose} />
      <LicenseBar
        license={license}
        editCount={Object.keys(edits).length}
        chosenCount={chosen.length}
        isBusy={save.isPending || confirm.isPending}
        result={result}
        problem={problemOf(save.error) ?? problemOf(confirm.error)}
        onSave={() => {
          setResult(null);
          confirm.reset();
          save.mutate({ revision: license.revision, terms: edits });
        }}
        onDiscard={() => changeDraft(id, () => ({ terms: {} }))}
        onConfirm={() => {
          setResult(null);
          save.reset();
          confirm.mutate({
            revision: license.revision,
            packs: chosen.map(({ packId, revision }) => ({ packId, revision })),
          });
        }}
      />
    </>
  );
}
