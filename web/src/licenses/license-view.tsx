import { useCallback, useMemo, useRef, useState } from "react";

import type {
  Confirmed,
  ConfirmLicenseRequest,
  Created,
  EditTermsRequest,
  LicenseDetailsView,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { formatCount } from "../words.ts";
import { CopySection } from "./copy-section.tsx";
import { changeDraft, moveDraft, useLicenseDraft } from "./draft-store.ts";
import { LicenseBar } from "./license-bar.tsx";
import { describeChanges, hasTermNews } from "./license-changes.ts";
import {
  choosePacks,
  dismissNews,
  keepChoices,
  learnOwn,
  loseConfirmation,
  noteOwn,
  refuse,
  startConfirmation,
} from "./license-draft.ts";
import { isChosen, type LicenseUse } from "./pack-choices.ts";
import { describePacks, stateOf } from "./pack-counts.ts";
import { PackList } from "./pack-list.tsx";
import { listTermEdits, type TermDrafts } from "./term-drafts.ts";
import { TermList } from "./term-list.tsx";
import { problemOf, useChange } from "./use-change.ts";
import { WhatChanged } from "./what-changed.tsx";

interface TermsToSave {
  readonly request: EditTermsRequest;
  /** What they were made from. */
  readonly drafts: TermDrafts;
}

/** One license with all that a person decides about it (spec §11). */
export function LicenseView({ license }: { readonly license: LicenseDetailsView }) {
  const { id, name, url, uses, copies, packs } = license;
  const draft = useLicenseDraft(license);
  const { known, decidedOn, confirming, choices, refusal, madeFrom } = draft;
  const [result, setResult] = useState<string | null>(null);
  const news = useRef<HTMLElement>(null);

  const edits = listTermEdits(license.terms, draft.terms);
  const changes = useMemo(() => describeChanges(known, license), [known, license]);
  const isUndecided = useMemo(
    () => decidedOn === null || describeChanges(decidedOn, license).length > 0,
    [decidedOn, license],
  );
  const chosen = useMemo(() => uses.filter((use) => isChosen(use, choices)), [uses, choices]);

  /** When the state after a change of one's own was read, also when it looks like the one before. */
  const learn = (isRead: boolean): void => {
    if (isRead) changeDraft(id, (before) => learnOwn(before, license));
  };
  const onConflict = (message: string): void =>
    changeDraft(id, (before) => refuse(before, message));
  /** What was said about the last thing goes when a person does the next one. */
  const clearResult = (): void => {
    setResult(null);
    changeDraft(id, (before) =>
      before.madeFrom === null ? before : { ...before, madeFrom: null },
    );
  };

  const save = useChange({
    send: ({ request }: TermsToSave) =>
      sendJson<Created>("PATCH", `/licenses/${id}/terms`, request),
    onSent: (saved, { drafts }) => {
      changeDraft(id, (before) => noteOwn(before, license, { terms: drafts }));
      if (saved.id === id) return;
      moveDraft(license, saved.id);
      // Who opened another page in the meantime stays there (AC-U77).
      const shown = readCurrentAddress();
      if (shown.page === "license" && shown.id === id) {
        go({ page: "license", id: saved.id, filter: {} }, { isReplacing: true });
      }
    },
    onRead: (_, __, isRead) => {
      learn(isRead);
      setResult("The terms are saved.");
    },
    onConflict,
  });

  const confirm = useChange({
    send: (request: ConfirmLicenseRequest) =>
      sendJson<Confirmed>("POST", `/licenses/${id}/confirmations`, request),
    onSent: (_, request) => {
      const packIds = new Set(request.packs.map((pack) => pack.packId));
      const confirmed = uses.filter((use) => packIds.has(use.packId));
      // At once, because the page can be opened again before it has read the new state.
      changeDraft(id, (before) => noteOwn(loseConfirmation(before), license, { uses: confirmed }));
    },
    onFailed: (isRefused) => changeDraft(id, isRefused ? keepChoices : loseConfirmation),
    onRead: ({ confirmed }, _, isRead) => {
      learn(isRead);
      setResult(`Confirmed for ${formatCount(confirmed, "pack")}.`);
    },
    onConflict,
  });

  const onChoose = useCallback(
    (packsToChange: readonly LicenseUse[], isWanted: boolean) =>
      changeDraft(id, (before) => choosePacks(before, license, packsToChange, isWanted)),
    [id, license],
  );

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
      {madeFrom !== null && (
        <p className="good">
          The terms are saved. This is your own copy of <bdi>{madeFrom.name}</bdi>
          {madeFrom.hadPacks && ", and the packs that had that license have this one now"}.
        </p>
      )}
      <WhatChanged
        box={news}
        refusal={refusal}
        changes={changes}
        onDismiss={() => changeDraft(id, (before) => dismissNews(before, license))}
      />
      <TermList
        terms={license.terms}
        drafts={draft.terms}
        onEdit={(key, edit) => {
          clearResult();
          changeDraft(id, (before) => ({
            ...before,
            terms: { ...before.terms, [key]: { ...before.terms[key], ...edit } },
          }));
        }}
      />
      <CopySection
        license={license}
        draft={draft}
        onSaved={(copyId) =>
          changeDraft(id, (before) => noteOwn(before, license, { copyIds: [copyId] }))
        }
      />
      <PackList uses={uses} chosen={chosen} onChoose={onChoose} />
      <LicenseBar
        license={license}
        editCount={Object.keys(edits).length}
        chosenCount={chosen.length}
        isBusy={save.isPending || confirm.isPending || confirming !== null}
        isUnanswered={confirming !== null && !confirm.isPending}
        isSaveHeld={refusal !== null || hasTermNews(known, license)}
        hasNews={refusal !== null || changes.length > 0}
        isUndecided={isUndecided}
        result={result}
        problem={problemOf(save.error) ?? problemOf(confirm.error)}
        onShowNews={() => news.current?.focus()}
        onSave={() => {
          clearResult();
          confirm.reset();
          save.make({
            request: { revision: license.revision, terms: edits },
            drafts: draft.terms,
          });
        }}
        onDiscard={() => {
          clearResult();
          changeDraft(id, (before) => ({ ...before, terms: {} }));
        }}
        onConfirm={() => {
          clearResult();
          save.reset();
          changeDraft(id, (before) => startConfirmation(before, license, chosen));
          confirm.make({
            revision: license.revision,
            packs: chosen.map(({ packId, revision }) => ({ packId, revision })),
          });
        }}
      />
    </>
  );
}
