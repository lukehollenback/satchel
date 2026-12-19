import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError } from "../../web/src/api.ts";
import {
  beginSending,
  changedFields,
  changeField,
  type EditDraft,
  emptyDraft,
  endSending,
  newsOf,
  refuse,
  valueIn,
} from "../../web/src/edit-draft.ts";

interface Form {
  readonly name: string;
  readonly style: string;
  readonly tags: readonly string[];
}
const SHOWN: Form = { name: "Gate", style: "", tags: ["stone", "old"] };

/** A draft in which a person typed these values, one after the other. */
const typed = (values: Partial<Form>, shown = SHOWN, draft = emptyDraft<Form>()): EditDraft<Form> =>
  (Object.keys(values) as (keyof Form)[]).reduce(
    (before, field) => changeField(before, shown, field, values[field] ?? ""),
    draft,
  );

test("AC-D9 only what a person changed is saved", () => {
  assert.deepEqual(changedFields(emptyDraft<Form>(), SHOWN), {});
  const draft = typed({ name: "Old Gate", tags: ["stone"] });
  assert.deepEqual(changedFields(draft, SHOWN), { name: "Old Gate", tags: ["stone"] });
  assert.equal(valueIn(draft, SHOWN, "name"), "Old Gate");
  assert.equal(valueIn(draft, SHOWN, "style"), "");
  // Typed back to what it was, and the same list made anew.
  const back = typed({ name: "Gate", tags: ["stone", "old"] }, SHOWN, draft);
  assert.deepEqual(changedFields(back, SHOWN), {});
});

test("AC-U177 what something else saved is shown beside what was typed", () => {
  const draft = typed({ name: "Old Gate" });
  assert.equal(newsOf(draft, SHOWN, "name"), undefined);
  const now = { ...SHOWN, name: "Great Gate", style: "Pixel Art" };
  assert.equal(newsOf(draft, now, "name"), "Great Gate");
  assert.equal(valueIn(draft, now, "name"), "Old Gate");
  // A field that nobody typed in follows, and is not sent.
  assert.equal(newsOf(draft, now, "style"), undefined);
  assert.equal(valueIn(draft, now, "style"), "Pixel Art");
  assert.deepEqual(changedFields(draft, now), { name: "Old Gate" });
  // More letters do not hide it.
  assert.equal(newsOf(typed({ name: "Old Gate 2" }, now, draft), now, "name"), "Great Gate");
  // Somebody else typed the same.
  const same = { ...SHOWN, name: "Old Gate" };
  assert.deepEqual(changedFields(draft, same), {});
  assert.equal(newsOf(draft, same, "name"), undefined);
});

test("AC-U177 a refusal keeps what was typed and names its field", () => {
  const draft = beginSending(typed({ name: " " }));
  assert.equal(draft.isSending, true);
  const fields = { name: "Cannot be empty." };
  const refused = refuse(draft, new ApiError(400, "bad_request", "Not valid.", { fields }));
  assert.equal(refused.isSending, false);
  assert.deepEqual([refused.refusals, refused.problem], [fields, null]);
  assert.equal(valueIn(refused, SHOWN, "name"), " ");
  // It is about what was typed before.
  const again = typed({ name: "Wall" }, SHOWN, refused);
  assert.deepEqual(again.refusals, {});

  const taken = { id: "1", name: "wall" };
  const conflict = refuse(again, new ApiError(409, "conflict", "It has this name.", { taken }));
  assert.deepEqual([conflict.problem, conflict.taken], ["It has this name.", taken]);
  const other = typed({ name: "Walls" }, SHOWN, conflict);
  assert.deepEqual([other.problem, other.taken], [null, null]);
  const ended = refuse(again, new ApiError(401, "login_required", "Log in to use Satchel."));
  assert.match(ended.problem ?? "", /session had ended/);
});

test("AC-U177 what was typed while it was saved stays", () => {
  const draft = beginSending(typed({ name: "Wall" }));
  const sent = changedFields(draft, SHOWN);
  assert.equal(endSending(draft, sent), null, "All of it is saved, so the form closes.");
  const left = endSending(typed({ name: "Wall 2", style: "Pixel Art" }, SHOWN, draft), sent);
  assert.ok(left);
  assert.equal(left.isSending, false);
  const saved = { ...SHOWN, name: "Wall" };
  assert.deepEqual(changedFields(left, saved), { name: "Wall 2", style: "Pixel Art" });
  assert.equal(newsOf(left, saved, "name"), undefined, "It is the person's own.");
});
