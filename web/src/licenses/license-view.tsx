import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type {
  Confirmed,
  ConfirmLicenseRequest,
  Created,
  EditLicenseRequest,
  LicenseDetailsView,
} from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { beginSending } from "../edit-draft.ts";
import { Glyph } from "../glyph.tsx";
import { ItemNotices } from "../inbox/item-notice.tsx";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { go, readCurrentAddress } from "../navigation.tsx";
import { keyOfRead } from "../queries.ts";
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
  endSave,
  hasMarks,
  keepChoices,
  learnOwn,
  leaveFields,
  listFieldEdits,
  loseConfirmation,
  noteOwn,
  refuse,
  refuseEdits,
  startConfirmation,
  startEditing,
  stopEditing,
} from "./license-draft.ts";
import type { LicenseFields } from "./license-fields.ts";
import { isChosen, type LicenseUse } from "./pack-choices.ts";
import { describePacks, stateOf } from "./pack-counts.ts";
import { PackList } from "./pack-list.tsx";
import { listTermEdits, type TermDrafts } from "./term-drafts.ts";
import { TermList } from "./term-list.tsx";
import { isOutdated, problemOf, useChange } from "./use-change.ts";
import { WhatChanged } from "./what-changed.tsx";

interface Edit {
  readonly request: EditLicenseRequest & { readonly details: Partial<LicenseFields> };
  /** What its terms were made from. */
  readonly drafts: TermDrafts;
}

export interface LicenseViewProps {
  readonly license: LicenseDetailsView;
  /** When it was read. */
  readonly readAt: number;
}

/** One license with all that a person decides about it (spec §11). */
export function LicenseView({ license, readAt }: LicenseViewProps) {
  const { id, name, url, uses, packs } = license;
  const state = stateOf(packs);
  // A notice says it already, except when only packs that are ignored wait for it.
  const isToldByNotice = license.notices.some((notice) => notice.type === "confirm-license");
  const draft = useLicenseDraft(license, readAt);
  const { known, decidedOn, confirming, choices, refusal, madeFrom, details } = draft;
  const isEditing = details !== null;
  const [result, setResult] = useState<string | null>(null);
  const news = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const copyField = useRef<HTMLTextAreaElement>(null);
  const hadFocus = useRef(false);
  const client = useQueryClient();
  const address = keyOfRead(`/licenses/${id}`);
  /** Also when the page was left in the meantime. */
  const lastRead = (): number => client.getQueryState(address)?.dataUpdatedAt ?? 0;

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
    send: ({ request }: Edit) => {
      changeDraft(id, (before) => changeDetails(before, beginSending));
      return sendJson<Created>("PATCH", `/licenses/${id}`, request);
    },
    onFailed: (isRefused, error, { request, drafts }) => {
      // A page that is out of date waits for the new state, which `onConflict` tells.
      if (isOutdated(error)) return;
      if (isRefused) {
        const sent = { details: request.details, terms: drafts };
        changeDraft(id, (before) => refuseEdits(before, error, sent));
        return;
      }
      changeDraft(id, (before) => endSave(before, lastRead(), error));
      // When that fails too, the page does it again as soon as Satchel answers (AC-U21).
      void client.invalidateQueries({ queryKey: address });
    },
    onSent: (saved, { request, drafts }) => {
      const own = { details: request.details, terms: drafts };
      changeDraft(id, (before) => endSave(noteOwn(before, license, own), lastRead()));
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

  // The draft knows of a save that was sent before a look at another page.
  const isSaving = save.isPending || details?.isSending === true || draft.readBeforeEnd !== null;
  const isBusy = isSaving || confirm.isPending || confirming !== null;
  const edit = (): void => {
    clearResult();
    flushSync(() => changeDraft(id, startEditing));
    form.current?.querySelector("input")?.focus();
  };
  const cancel = (): void => {
    if (isBusy) return;
    clearResult();
    changeDraft(id, stopEditing);
  };
  // It could go over something that the person did not read yet (AC-U70).
  const isSaveHeld = refusal !== null || hasEditNews;
  const saveEdits = (): void => {
    if (details === null || isBusy || isSaveHeld) return;
    const fields = listFieldEdits(details, license);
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
  const saveProblem =
    isEditing && hasMarks(details)
      ? "Nothing was saved. Change what is marked."
      : (details?.problem ?? null);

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
        {state !== null && !isToldByNotice && <LicenseStateLabel state={state} hasCopy={null} />}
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
          onLeave={() => changeDraft(id, (before) => leaveFields(before, license))}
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
        {isEditing && <SubmitByEnter hadFocus={hadFocus} />}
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
        hadFocus={hadFocus}
        chosenCount={chosen.length}
        isBusy={isBusy}
        isUnanswered={confirming !== null && !confirm.isPending}
        isSaveUnanswered={isSaving && !save.isPending}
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

/**
 * Lets Enter in a field send the form. It goes away with the fields, so it notes whether one of them
 * had the focus, which the bar takes over then (AC-U130).
 */
function SubmitByEnter({ hadFocus }: { readonly hadFocus: RefObject<boolean> }) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const form = button.current?.form;
    return () => {
      hadFocus.current = form?.contains(document.activeElement) === true;
    };
  }, [hadFocus]);
  return <button ref={button} type="submit" hidden />;
}
