import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { Created, CreateLicenseRequest } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { go } from "../navigation.tsx";
import { Problem } from "./problem.tsx";
import { problemOf, useChange } from "./use-change.ts";

const MAX_NAME = 300;
const MAX_ADDRESS = 2048;

/** A button that opens the fields for a license that no sidecar brought. */
export function AddLicense() {
  const [isOpen, setIsOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = (): void => {
    // The button has to be there again before it can take the focus.
    flushSync(() => setIsOpen(false));
    button.current?.focus();
  };
  if (isOpen) return <NewLicense onCancel={close} />;
  return (
    <p>
      <button ref={button} type="button" className="plain" onClick={() => setIsOpen(true)}>
        Add License
      </button>
    </p>
  );
}

function NewLicense({ onCancel }: { readonly onCancel: () => void }) {
  const nameField = useRef<HTMLInputElement>(null);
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
    nameField.current?.focus();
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
    <form className="new-license" onSubmit={submit}>
      <label>
        Name
        <input
          ref={nameField}
          name="name"
          required
          maxLength={MAX_NAME}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <label>
        Address of its text, if there is one
        <input
          type="url"
          name="address"
          placeholder="https://"
          maxLength={MAX_ADDRESS}
          value={address}
          onChange={(event) => setAddress(event.target.value)}
        />
      </label>
      <div className="buttons">
        <button type="submit" className="act" aria-disabled={add.isPending}>
          Add License
        </button>
        <button type="button" className="plain" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <Problem text={problem} />
    </form>
  );
}
