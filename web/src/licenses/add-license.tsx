import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type SubmitEvent, useEffect, useRef, useState } from "react";

import type { Created, CreateLicenseRequest } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { refreshAfterChange } from "../live.ts";
import { go } from "../navigation.tsx";
import { Problem } from "./problem.tsx";
import { problemOf } from "./use-change.ts";

const MAX_NAME = 300;
const MAX_ADDRESS = 2048;

/** A button that opens the fields for a license that no sidecar brought. */
export function AddLicense() {
  const [isOpen, setIsOpen] = useState(false);
  if (isOpen) return <NewLicense onCancel={() => setIsOpen(false)} />;
  return (
    <p>
      <button type="button" className="plain" onClick={() => setIsOpen(true)}>
        Add License
      </button>
    </p>
  );
}

function NewLicense({ onCancel }: { readonly onCancel: () => void }) {
  const client = useQueryClient();
  const nameField = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const add = useMutation({
    mutationFn: (request: CreateLicenseRequest) => sendJson<Created>("POST", "/licenses", request),
    onSuccess: ({ id }) => {
      go({ page: "license", id, filter: {} });
      // The page is another one now, and does not wait for this.
      void refreshAfterChange(client).catch(() => {});
    },
  });
  useEffect(() => nameField.current?.focus(), []);

  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    add.mutate({ name, url: address.trim() || null });
  };
  // A name that is taken is a conflict too, and nothing on this page is out of date then.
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
        <button type="submit" className="act" disabled={add.isPending}>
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
