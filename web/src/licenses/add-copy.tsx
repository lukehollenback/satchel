import { type ChangeEvent, type SubmitEvent, useEffect, useRef, useState } from "react";

import type { SaveCopyRequest, SavedCopy } from "../../../src/api/contract.ts";
import { isBlank } from "../../../src/rules/plain-text.ts";
import { sendJson } from "../api.ts";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { changeDraft } from "./draft-store.ts";
import type { LicenseDraft } from "./license-draft.ts";
import { Problem } from "./problem.tsx";
import { readTextFile } from "./text-file.ts";
import { problemOf, useChange } from "./use-change.ts";

const MAX_ADDRESS = 2048;

export interface AddCopyProps {
  readonly licenseId: string;
  readonly draft: LicenseDraft;
  /** Whether a person asked for it with a button, which is gone now. */
  readonly takesFocus: boolean;
  readonly onStart: () => void;
  readonly onSaved: (copyId: string, isNew: boolean) => void;
}

const requestOf = ({ text, address }: LicenseDraft): SaveCopyRequest => ({
  text,
  url: address.trim() || null,
});

/** Takes a text that a person pastes, or that of a file, with its address (AC-L17, AC-U33). */
export function AddCopy({ licenseId, draft, takesFocus, onStart, onSaved }: AddCopyProps) {
  const form = useRef<HTMLFormElement>(null);
  useFocusHandedOn(form);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (takesFocus) field.current?.focus();
  }, [takesFocus]);
  const [problem, setProblem] = useState<string | null>(null);
  const edit = (typed: Partial<Pick<LicenseDraft, "text" | "address">>): void =>
    changeDraft(licenseId, (before) => ({ ...before, ...typed }));
  const save = useChange({
    send: (request: SaveCopyRequest) =>
      sendJson<SavedCopy>("POST", `/licenses/${licenseId}/copies`, request),
    onSent: ({ id, isNew }, sent) => {
      // What was typed meanwhile is not saved yet, and its address belongs to it (AC-U151).
      changeDraft(licenseId, (before) => {
        const { text, url } = requestOf(before);
        const isSent = text === sent.text && url === sent.url;
        return isSent ? { ...before, text: "", address: "" } : before;
      });
      onSaved(id, isNew);
    },
  });

  const chooseFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file === undefined) return;
    const read = await readTextFile(file);
    // So that the same file can be chosen again after it was changed.
    input.value = "";
    if ("problem" in read) {
      setProblem(read.problem);
      return;
    }
    setProblem(null);
    edit({ text: read.text });
    field.current?.focus();
  };

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    onStart();
    save.reset();
    if (isBlank(draft.text)) {
      setProblem("Paste the text or choose a file first.");
      field.current?.focus();
      return;
    }
    setProblem(null);
    save.make(requestOf(draft));
  };

  return (
    <form ref={form} className="add-copy" onSubmit={submit}>
      <textarea
        ref={field}
        aria-label="License text"
        placeholder="Paste the license text here"
        rows={9}
        dir="auto"
        value={draft.text}
        onChange={(event) => edit({ text: event.target.value })}
      />
      <label>
        Address of This Text
        <input
          type="url"
          placeholder="https://, if you have it from a page"
          maxLength={MAX_ADDRESS}
          value={draft.address}
          onChange={(event) => edit({ address: event.target.value })}
        />
      </label>
      <div className="buttons">
        <button type="submit" className="act" aria-disabled={save.isPending}>
          Save Copy
        </button>
        <label className="plain choose-file">
          Choose a File
          <input
            type="file"
            accept=".txt,.md,text/plain,text/markdown"
            onChange={(event) => void chooseFile(event)}
          />
        </label>
      </div>
      <Problem text={problem ?? problemOf(save.error)} />
    </form>
  );
}
