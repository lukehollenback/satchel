import { type ReactNode, useRef } from "react";

import type { PolicyDetailsView } from "../../../src/api/contract.ts";
import { MAX_LABEL } from "../../../src/rules/value-fields.ts";
import { useBarRoom } from "../bar-room.ts";
import { EditForm, TextRow } from "../edit-form.tsx";
import type { Edit } from "../use-edit.ts";
import { BlockedBy, Counted } from "./policy-effect.tsx";
import { PolicyRules } from "./policy-rules.tsx";
import { conditionsOf, type PolicyFields } from "./rule-choices.ts";
import { useTakenOverFocus } from "./taken-over-focus.ts";
import { useForetold } from "./use-policies.ts";

export interface PolicyFormProps {
  readonly label: string;
  readonly edit: Edit<PolicyFields>;
  readonly saved: PolicyFields;
  /** What the saved rules do. A policy that is new has none. */
  readonly policy?: PolicyDetailsView;
  readonly isBusy?: boolean;
  readonly onCancel: () => void;
  /** What else can be done with it. */
  readonly children?: ReactNode;
}

/** All of a policy as fields, with what they would allow after every change (AC-U181). */
export function PolicyForm(props: PolicyFormProps) {
  const { label, edit, saved, policy, isBusy = false, onCancel, children } = props;
  const fields = readFields(edit, saved);
  const conditions = conditionsOf(fields);
  const isSaved =
    policy !== undefined && JSON.stringify(conditions) === JSON.stringify(conditionsOf(saved));
  const foretold = useForetold(conditions, !isSaved);
  const effect = isSaved ? policy : foretold.data;
  const bar = useRef<HTMLDivElement>(null);
  useBarRoom(bar);
  useTakenOverFocus(bar);
  const name = edit.field("name");
  const refusal = edit.taken ? edit.problem : name.problem;
  return (
    <EditForm
      label={label}
      // The name can be far above the button, so it is told here that it is about the name.
      problem={refusal ? "Nothing was saved. Change what is marked." : edit.problem}
      isSaving={edit.isSaving || isBusy}
      saveLabel="Save Policy"
      status={<Counted effect={effect} count={foretold} />}
      bar={bar}
      onSave={edit.save}
      onCancel={onCancel}
    >
      <div className="glass card">
        <TextRow
          label="Name"
          maxLength={MAX_LABEL}
          isRequired
          {...name}
          problem={refusal ?? undefined}
        />
      </div>
      <PolicyRules fields={fields} field={edit.field} />
      <BlockedBy effect={effect} />
      {children}
    </EditForm>
  );
}

/** What the fields have now. */
function readFields(edit: Edit<PolicyFields>, saved: PolicyFields): PolicyFields {
  const names = Object.keys(saved) as readonly (keyof PolicyFields)[];
  const values = names.map((name) => [name, edit.field(name).value]);
  return Object.fromEntries(values) as PolicyFields;
}
