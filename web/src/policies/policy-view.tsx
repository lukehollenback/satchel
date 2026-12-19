import { useRef, useState } from "react";

import type { EditPolicyRequest, PolicyDetailsView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { BarButton } from "../bar-button.tsx";
import { EditButton } from "../edit-button.tsx";
import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { problemOf, useChange } from "../licenses/use-change.ts";
import { go, Link, readCurrentAddress } from "../navigation.tsx";
import { type Question, TwoPresses } from "../two-presses.tsx";
import { dropEdit, useEdit } from "../use-edit.ts";
import { useEditFocus } from "../use-edit-focus.ts";
import { BlockedBy, describeAllowed } from "./policy-effect.tsx";
import { PolicyForm } from "./policy-form.tsx";
import { PolicyRules } from "./policy-rules.tsx";
import { conditionsOf, fieldsOf, type PolicyFields } from "./rule-choices.ts";

/** One policy with what it allows, to be read until a person presses "Edit" (spec §11). */
export function PolicyView({ policy }: { readonly policy: PolicyDetailsView }) {
  const { id, name, revision, isDefault } = policy;
  const place = useRef<HTMLDivElement>(null);
  const saved = fieldsOf(policy);
  const edit = useEdit<PolicyFields>({
    id,
    saved,
    revision,
    send: async (changed, shown) => {
      const fields = { ...saved, ...changed };
      const body: EditPolicyRequest = {
        name: fields.name,
        ...conditionsOf(fields),
        revision: shown,
      };
      await sendJson("PUT", `/policies/${id}`, body);
      return { id };
    },
  });
  useEditFocus(place, ".policy-page", id, edit.isOpen);
  return (
    <>
      <div ref={place} className="license-head">
        <h1 dir="auto">{name}</h1>
        {!edit.isOpen && (
          <div className="license-links">
            {!isDefault && <MakeDefault id={id} />}
            <EditButton onClick={edit.open} />
          </div>
        )}
      </div>
      <p className="facts">
        {isDefault && <DefaultPolicy />}
        <Link to={{ page: "library", filter: { policy: id } }} className="chip">
          <Glyph name="allowed" />
          {describeAllowed(policy)}
        </Link>
      </p>
      {edit.isOpen ? (
        <EditedPolicy policy={policy} edit={edit} saved={saved} />
      ) : (
        <>
          <PolicyRules fields={saved} field={null} />
          <BlockedBy effect={policy} />
        </>
      )}
    </>
  );
}

/** The one that counts where nobody chose another one. */
export function DefaultPolicy() {
  return <strong>Default</strong>;
}

/** It is gone once it was used, and the keyboard goes on at the page. */
function MakeDefault({ id }: { readonly id: string }) {
  const place = useRef<HTMLSpanElement>(null);
  useFocusHandedOn(place);
  const change = useChange<void, void>({
    send: () => sendJson("POST", `/policies/${id}/default`, {}),
  });
  return (
    <span ref={place} className="make-default">
      <span className="no" role="alert">
        {problemOf(change.error)}
      </span>
      <BarButton className="plain" isActive={!change.isPending} onClick={() => change.make()}>
        Make Default
      </BarButton>
    </span>
  );
}

interface EditedPolicyProps {
  readonly policy: PolicyDetailsView;
  readonly edit: ReturnType<typeof useEdit<PolicyFields>>;
  readonly saved: PolicyFields;
}

function EditedPolicy({ policy, edit, saved }: EditedPolicyProps) {
  const { id, name, revision, isDefault } = policy;
  const [question, setQuestion] = useState<Question>("none");
  const removal = useChange<void, void>({
    send: () => sendJson("DELETE", `/policies/${id}?${new URLSearchParams({ revision })}`, {}),
    onSent: () => {
      const shown = readCurrentAddress();
      // Who opened another page in the meantime stays there (AC-U77).
      if (shown.page === "policy" && shown.id === id) {
        go({ page: "licenses", filter: {} }, { isReplacing: true });
      }
      dropEdit(id);
    },
    onFailed: () => setQuestion("refused"),
  });
  return (
    <PolicyForm
      label="Edit Policy"
      edit={edit}
      saved={saved}
      policy={policy}
      isBusy={removal.isPending}
      onCancel={edit.cancel}
    >
      {!isDefault && (
        <TwoPresses
          ask="Delete Policy"
          confirm={`Delete ${name}`}
          isBusy={edit.isSaving || removal.isPending}
          question={question}
          onAsk={() => setQuestion("asked")}
          onConfirm={() => removal.make()}
          problem={removal.error?.message ?? null}
        />
      )}
    </PolicyForm>
  );
}
