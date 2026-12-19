import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { Created, CreateLicenseRequest } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { TextRow } from "../edit-form.tsx";
import { go } from "../navigation.tsx";
import { Problem } from "./problem.tsx";
import { problemOf, useChange } from "./use-change.ts";

const MAX_NAME = 300;
const MAX_ADDRESS = 2048;

/** The heading of the list, with a button that opens the fields for another license. */
export function AddLicense() {
  const [isOpen, setIsOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = (): void => {
    // The button has to be there again before it can take the focus.
    flushSync(() => setIsOpen(false));
    button.current?.focus();
  };
  return (
    <>
      <div className="license-head">
        <h1>Licenses</h1>
        {!isOpen && (
          <button ref={button} type="button" className="act" onClick={() => setIsOpen(true)}>
            Add License
          </button>
        )}
      </div>
      {isOpen && <NewLicense onCancel={close} />}
    </>
  );
}

function NewLicense({ onCancel }: { readonly onCancel: () => void }) {
  const form = useRef<HTMLFormElement>(null);
  const isShown = useRef(true);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const add = useChange({
    send: (request: CreateLicenseRequest) => sendJson<Created>("POST", "/licenses", request),
    onSent: ({ id }) => {
      // Who cancelled or went to another page is not taken away from there (AC-U77).
      if (isShown.current) go({ page: "license", id, filter: {} });
    },
  });
  useEffect(() => {
    isShown.current = true;
    form.current?.querySelector("input")?.focus();
    return () => {
      isShown.current = false;
    };
  }, []);

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    add.make({ name, url: address.trim() || null });
  };
  // A name that is taken is a conflict too, and there is nothing else to say about it here.
  const problem = add.error === null ? null : (problemOf(add.error) ?? add.error.message);

  return (
    <form ref={form} className="glass card" aria-label="New License" onSubmit={submit}>
      <TextRow label="Name" isRequired maxLength={MAX_NAME} value={name} onChange={setName} />
      <TextRow
        label="Source"
        type="url"
        maxLength={MAX_ADDRESS}
        value={address}
        onChange={setAddress}
      />
      <div className="form-acts">
        <Problem text={problem} />
        <button type="button" className="plain" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="act" aria-disabled={add.isPending}>
          Add License
        </button>
      </div>
    </form>
  );
}
