import "../licenses/licenses.css";
import "./policies.css";

import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef } from "react";

import type { Created, CreatePolicyRequest, PolicyDetailsView } from "../../../src/api/contract.ts";
import { isGone, sendJson } from "../api.ts";
import { go, Link, readCurrentAddress } from "../navigation.tsx";
import { Failed, Loaded, Page } from "../page.tsx";
import { readAhead, useRead } from "../queries.ts";
import { dropEdit, useEdit } from "../use-edit.ts";
import { PolicyForm } from "./policy-form.tsx";
import { DELETED, PolicyView } from "./policy-view.tsx";
import { conditionsOf, fieldsOf, type PolicyFields } from "./rule-choices.ts";

interface FrameProps {
  readonly title: string;
  readonly children: ReactNode;
}

function Frame({ title, children }: FrameProps) {
  return (
    <Page title={title} className="page policy-page">
      <Link to={{ page: "licenses", filter: {} }} className="back">
        ← Licenses
      </Link>
      {children}
    </Page>
  );
}

export function PolicyPage({ id }: { readonly id: string }) {
  const policy = useRead<PolicyDetailsView>(`/policies/${id}`);
  return (
    <Frame title={policy.data?.name ?? "Policy"}>
      {policy.data !== undefined &&
        (isGone(policy.error) ? (
          <p className="no" role="alert">
            {DELETED}
          </p>
        ) : (
          <Failed query={policy} />
        ))}
      <Loaded query={policy}>{(data) => <PolicyView policy={data} />}</Loaded>
    </Frame>
  );
}

/** What is typed for a policy that does not exist yet is kept under this. */
const NEW_POLICY = "new policy";
const EMPTY = fieldsOf({ name: "", rules: {}, allowUnconfirmed: false });
const isShown = (): boolean => readCurrentAddress().page === "new-policy";

export function NewPolicyPage() {
  const place = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const edit = useEdit<PolicyFields>({
    id: NEW_POLICY,
    saved: EMPTY,
    revision: "",
    send: async (changed) => {
      const fields = { ...EMPTY, ...changed };
      const body: CreatePolicyRequest = { name: fields.name, ...conditionsOf(fields) };
      const created = await sendJson<Created>("POST", "/policies", body);
      // Its page then has its form at once, and who goes on typing loses nothing.
      await readAhead(client, `/policies/${created.id}`);
      return created;
    },
    onSent: ({ id }) => {
      // Who opened another page in the meantime stays there (AC-U77).
      if (isShown()) go({ page: "policy", id, filter: {} }, { isReplacing: true });
    },
  });
  const { isOpen, open } = edit;
  // The draft has to be there before something is typed.
  useEffect(() => {
    if (!isOpen && isShown()) open();
  });
  useEffect(() => place.current?.querySelector("input")?.focus(), []);
  return (
    <Frame title="New Policy">
      <h1>New Policy</h1>
      <div ref={place}>
        <PolicyForm
          label="New Policy"
          edit={edit}
          saved={EMPTY}
          onCancel={() => {
            go({ page: "licenses", filter: {} });
            dropEdit(NEW_POLICY);
          }}
        />
      </div>
    </Frame>
  );
}
