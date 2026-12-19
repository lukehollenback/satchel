import { useCallback, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type {
  Confirmed,
  ConfirmLicenseRequest,
  Created,
  EditTermsRequest,
  LicenseDetailsView,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { formatCount } from "../words.ts";
import { CopySection } from "./copy-section.tsx";
import { changeDraft, moveDraft, useLicenseDraft } from "./draft-store.ts";
import { LicenseBar } from "./license-bar.tsx";
import { describeChanges, termNews } from "./license-changes.ts";
import {
  choosePacks,
  dismissNews,
  keepChoices,
  learnOwn,
  loseConfirmation,
  noteOwn,
  refuse,
  startConfirmation,
  stopEditing,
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
  const { id, name, url, uses, packs } = license;
  const state = stateOf(packs);
  const draft = useLicenseDraft(license);
  const { known, decidedOn, confirming, choices, refusal, madeFrom, isEditing } = draft;
  const [result, setResult] = useState<string | null>(null);
  const news = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const copyField = useRef<HTMLTextAreaElement>(null);

  const edits = listTermEdits(license.terms, draft.terms);
  const newTerms = useMemo(() => termNews(known, license), [known, license]);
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
      setResult("Saved");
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
      setResult(`Confirmed for ${formatCount(confirmed, "Pack")}`);
    },
    onConflict,
  });

  const onChoose = useCallback(
    (packsToChange: readonly LicenseUse[], isWanted: boolean) =>
      changeDraft(id, (before) => choosePacks(before, license, packsToChange, isWanted)),
    [id, license],
  );

  const edit = (): void => {
    clearResult();
    flushSync(() => changeDraft(id, (before) => ({ ...before, isEditing: true })));
    form.current?.querySelector<HTMLElement>("input:checked")?.focus();
  };
  const cancel = (): void => {
    clearResult();
    save.reset();
    changeDraft(id, stopEditing);
  };
  const saveEdits = (): void => {
    // Nothing is written, so there is nothing to say either.
    if (Object.keys(edits).length === 0) {
      cancel();
      return;
    }
    clearResult();
    confirm.reset();
    save.make({ request: { revision: license.revision, terms: edits }, drafts: draft.terms });
  };

  return (
    <>
      <div className="license-head">
        <h1 dir="auto">{name}</h1>
        {/* It keeps its room, so that a second click there does not meet the link. */}
        <button type="button" className={isEditing ? "plain unused" : "plain"} onClick={edit}>
          <Glyph name="edit" />
          Edit
        </button>
        {url !== null && (
          <a className="plain" href={url} target="_blank" rel="noreferrer">
            <Glyph name="external" />
            Source
          </a>
        )}
      </div>
      <p className="facts">
        {state !== null && <LicenseStateLabel state={state} hasCopy={null} />}
        <span className="chip">
          <Glyph name="pack" />
          {describePacks(packs)}
        </span>
      </p>
      {madeFrom !== null && (
        <p className="facts">
          <strong>Local Copy</strong>
          <span className="chip">
            <Glyph name="license" />
            <bdi>{madeFrom.name}</bdi>
          </span>
          {madeFrom.hadPacks && "The packs moved here."}
        </p>
      )}
      <ItemNotices
        items={license.notices}
        on={{ type: "license", id, onAddCopy: () => copyField.current?.focus() }}
      />
      <WhatChanged
        box={news}
        refusal={refusal}
        changes={changes}
        onDismiss={() => changeDraft(id, (before) => dismissNews(before, license))}
      />
      <form
        ref={form}
        aria-label="License"
        onSubmit={(event) => event.preventDefault()}
        onKeyDown={keepEnterFromChoices}
      >
        <TermList
          terms={license.terms}
          drafts={draft.terms}
          news={newTerms}
          isEditing={isEditing}
          onEdit={(key, edit) => {
            clearResult();
            changeDraft(id, (before) => ({
              ...before,
              terms: { ...before.terms, [key]: { ...before.terms[key], ...edit } },
            }));
          }}
        />
      </form>
      <CopySection
        license={license}
        draft={draft}
        field={copyField}
        onSaved={(copyId) =>
          changeDraft(id, (before) => noteOwn(before, license, { copyIds: [copyId] }))
        }
      />
      <PackList uses={uses} chosen={chosen} onChoose={onChoose} />
      <LicenseBar
        license={license}
        isEditing={isEditing}
        chosenCount={chosen.length}
        isBusy={save.isPending || confirm.isPending || confirming !== null}
        isUnanswered={confirming !== null && !confirm.isPending}
        isSaveHeld={refusal !== null || newTerms.size > 0}
        hasNews={refusal !== null || changes.length > 0}
        isUndecided={isUndecided}
        result={result}
        problem={problemOf(save.error) ?? problemOf(confirm.error)}
        onShowNews={() => news.current?.focus()}
        onSave={saveEdits}
        onCancel={cancel}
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
