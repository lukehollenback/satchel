import { useCallback, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type {
  Confirmed,
  ConfirmLicenseRequest,
  Created,
  EditLicenseRequest,
  LicenseDetailsView,
} from "../../../src/api/contract.ts";
import { ApiError, sendJson } from "../api.ts";
import { beginSending, changedFields, refuse as refuseEdit } from "../edit-draft.ts";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { formatCount } from "../words.ts";
import { CopySection } from "./copy-section.tsx";
import { changeDraft, moveDraft, useLicenseDraft } from "./draft-store.ts";
import { LicenseBar } from "./license-bar.tsx";
import { describeChanges, describeDetails, termNews } from "./license-changes.ts";
import { LicenseDetails } from "./license-details.tsx";
import {
  changeDetails,
  choosePacks,
  dismissNews,
  editTerm,
  keepChoices,
  learnOwn,
  loseConfirmation,
  noteOwn,
  refuse,
  startConfirmation,
  startEditing,
  stopEditing,
} from "./license-draft.ts";
import { fieldsOf, type LicenseFields } from "./license-fields.ts";
import { isChosen, type LicenseUse } from "./pack-choices.ts";
import { describePacks, stateOf } from "./pack-counts.ts";
import { PackList } from "./pack-list.tsx";
import { listTermEdits, type TermDrafts } from "./term-drafts.ts";
import { TermList } from "./term-list.tsx";
import { problemOf, useChange } from "./use-change.ts";
import { WhatChanged } from "./what-changed.tsx";

interface Edit {
  readonly request: EditLicenseRequest & { readonly details: Partial<LicenseFields> };
  /** What its terms were made from. */
  readonly drafts: TermDrafts;
}

/** One license with all that a person decides about it (spec §11). */
export function LicenseView({ license }: { readonly license: LicenseDetailsView }) {
  const { id, name, url, uses, packs } = license;
  const state = stateOf(packs);
  const draft = useLicenseDraft(license);
  const { known, decidedOn, confirming, choices, refusal, madeFrom, details } = draft;
  const isEditing = details !== null;
  const [result, setResult] = useState<string | null>(null);
  const news = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const copyField = useRef<HTMLTextAreaElement>(null);

  const newTerms = useMemo(() => termNews(known, license), [known, license]);
  const hasEditNews = newTerms.size > 0 || describeDetails(known, license).length > 0;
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
    send: async ({ request, drafts }: Edit) => {
      changeDraft(id, (before) => changeDetails(before, beginSending));
      try {
        return await sendJson<Created>("PATCH", `/licenses/${id}`, request);
      } catch (error) {
        // The terms are fields of the same form, and the server names them beside the details.
        const sent = { ...request.details, ...drafts };
        changeDraft(id, (before) =>
          changeDetails(before, (details) =>
            refuseEdit(details, error as Error, sent, { ...details.typed, ...before.terms }),
          ),
        );
        throw error;
      }
    },
    onSent: (saved, { request, drafts }) => {
      const own = { details: request.details, terms: drafts };
      changeDraft(id, (before) => noteOwn(before, license, own));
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
    flushSync(() => changeDraft(id, startEditing));
    form.current?.querySelector("input")?.focus();
  };
  const cancel = (): void => {
    clearResult();
    save.reset();
    changeDraft(id, stopEditing);
  };
  const isBusy = save.isPending || confirm.isPending || confirming !== null;
  // It could go over something that the person did not read yet (AC-U70).
  const isSaveHeld = refusal !== null || hasEditNews;
  const saveEdits = (): void => {
    if (details === null || isBusy || isSaveHeld) return;
    const fields = changedFields(details, fieldsOf(license));
    const terms = listTermEdits(license.terms, draft.terms);
    // Nothing is written, so there is nothing to say either.
    if (Object.keys(fields).length + Object.keys(terms).length === 0) {
      cancel();
      return;
    }
    clearResult();
    confirm.reset();
    save.make({
      request: { revision: license.editRevision, details: fields, terms },
      drafts: draft.terms,
    });
  };

  // What is wrong with a field is told there, until the person changes it.
  const isMarked =
    isEditing && (details.taken !== null || Object.keys(details.refusals).length > 0);
  const isAboutFields = save.error instanceof ApiError && save.error.fields !== undefined;
  const otherProblem = isAboutFields ? (details?.problem ?? null) : problemOf(save.error);
  const saveProblem = isMarked ? "Nothing was saved. Change what is marked." : otherProblem;

  return (
    <>
      <div className="license-head">
        <h1 dir="auto">{name}</h1>
        <div className="license-links">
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
        onSubmit={(event) => {
          event.preventDefault();
          saveEdits();
        }}
        onKeyDown={keepEnterFromChoices}
      >
        <LicenseDetails
          license={license}
          draft={details}
          onEdit={(change) => {
            clearResult();
            changeDraft(id, (before) => changeDetails(before, change));
          }}
        />
        <TermList
          terms={license.terms}
          drafts={draft.terms}
          news={newTerms}
          refusals={details?.refusals ?? {}}
          isEditing={isEditing}
          onEdit={(key, edit) => {
            clearResult();
            changeDraft(id, (before) => editTerm(before, key, edit));
          }}
        />
        {/* Enter in a field does what "Save" in the bar does. */}
        {isEditing && <button type="submit" hidden />}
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
        isBusy={isBusy}
        isUnanswered={confirming !== null && !confirm.isPending}
        isSaveHeld={isSaveHeld}
        hasNews={refusal !== null || changes.length > 0}
        isUndecided={isUndecided}
        result={result}
        problem={saveProblem ?? problemOf(confirm.error)}
        onShowNews={() => news.current?.focus()}
        // The browser says first what a field cannot have.
        onSave={() => form.current?.requestSubmit()}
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
