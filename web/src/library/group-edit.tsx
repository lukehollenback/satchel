import { type RefObject, useLayoutEffect, useRef, useState } from "react";

import type { Created, NamedGroup, RenameRequest } from "../../../src/api/contract.ts";
import { MAX_LABEL } from "../../../src/rules/value-fields.ts";
import { sendJson } from "../api.ts";
import { EditForm, TextRow } from "../edit-form.tsx";
import { Glyph } from "../glyph.tsx";
import { useChange } from "../licenses/use-change.ts";
import { type Question, TwoPresses } from "../two-presses.tsx";
import { useEdit } from "../use-edit.ts";
import { formatCount } from "../words.ts";
import { follow, type Group, pathOfGroup, useFollow } from "./group.ts";

type Taken = NonNullable<ReturnType<typeof useEdit>["taken"]>;

export interface GroupEditProps {
  readonly group: Group;
  readonly saved: NamedGroup;
  /** The name of the form, such as "Edit Tag". */
  readonly label: string;
  /** Whether the last form had the focus. After a merge, the form of what is left takes its place. */
  readonly hadFocus: RefObject<boolean>;
}

/** The name of a collection, a vendor or a tag, with a merge when something else has it (AC-D10). */
export function GroupEdit({ group, saved, label, hadFocus }: GroupEditProps) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const { current } = place;
    if (hadFocus.current) current?.querySelector("input")?.focus({ preventScroll: true });
    hadFocus.current = false;
    return () => {
      hadFocus.current = current?.contains(document.activeElement) ?? false;
    };
  }, [hadFocus]);
  const goOn = useFollow(group);
  const { id, name, revision } = saved;
  const isTag = group.kind === "tag";
  /** What the person agreed to merge it with, under the name that was typed. */
  const merge = useRef<{ readonly typed: string; readonly into: Taken } | null>(null);
  /** What became of it. The answer of the server has only the id. */
  const left = useRef(saved);
  const edit = useEdit<{ readonly name: string }>({
    id,
    saved: { name },
    revision,
    send: async ({ name: typed = name }, shown) => {
      const into = merge.current?.typed === typed ? merge.current.into : null;
      merge.current = null;
      // By its id, because somebody can have given that name to another one since (AC-D10).
      const body: RenameRequest =
        into === null
          ? { revision: shown, name: typed }
          : { revision: shown, name: into.name, mergeInto: into.id };
      const result = await sendJson<Created>("PATCH", pathOfGroup(group, id), body);
      left.current = { ...saved, id: result.id, name: into?.name ?? typed.trim() };
      return result;
    },
    onSent: () => goOn(left.current),
  });
  const [question, setQuestion] = useState<Question>("none");
  const removal = useChange<void, void>({
    send: () => {
      const shown = new URLSearchParams({ revision, count: String(saved.assets) });
      return sendJson("DELETE", `${pathOfGroup(group, id)}?${shown}`, {});
    },
    onSent: () => {
      edit.cancel();
      follow(group, null);
    },
    // Another number is another question, also for who pressed twice.
    onFailed: () => setQuestion("refused"),
  });
  const field = edit.field("name");
  const { taken } = edit;
  // Each of them makes another tag of it, so one waits for the other.
  const isBusy = edit.isSaving || removal.isPending;
  return (
    <div ref={place}>
      <EditForm
        label={label}
        problem={edit.problem}
        isSaving={isBusy}
        onSave={edit.save}
        onCancel={edit.cancel}
      >
        <TextRow label="Name" maxLength={MAX_LABEL} isRequired {...field} />
        {taken !== null && (
          <div className="more-acts">
            <button
              type="button"
              className="plain"
              aria-disabled={isBusy}
              onClick={({ currentTarget }) => {
                if (isBusy) return;
                // The button goes away, so the keyboard goes on in the name.
                currentTarget.form?.querySelector("input")?.focus();
                merge.current = { typed: field.value, into: taken };
                edit.save();
              }}
            >
              <Glyph name="merge" />
              <span className="cut">
                Merge With <bdi>{taken.name}</bdi>
              </span>
            </button>
          </div>
        )}
        {isTag && (
          <TwoPresses
            ask="Remove Tag"
            confirm={`Remove From ${formatCount(saved.assets, "Asset")}`}
            isBusy={isBusy}
            question={question}
            onAsk={() => setQuestion("asked")}
            onConfirm={() => removal.make()}
            problem={removal.error?.message ?? null}
          />
        )}
      </EditForm>
    </div>
  );
}
