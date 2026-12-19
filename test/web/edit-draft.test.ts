import assert from "node:assert/strict";
import { test } from "node:test";

import { ApiError } from "../../web/src/api.ts";
import { createDrafts } from "../../web/src/drafts.ts";
import {
  addNames,
  beginSending,
  changedFields,
  changeField,
  type EditDraft,
  emptyDraft,
  endSending,
  hasTyped,
  newsOf,
  refuse,
  settle,
  typeName,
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
  const invalid = new ApiError(400, "bad_request", "Not valid.", { fields });
  const refused = refuse(draft, invalid, { name: " " });
  assert.equal(refused.isSending, false);
  assert.deepEqual([refused.refusals, refused.problem], [fields, null]);
  assert.equal(valueIn(refused, SHOWN, "name"), " ");
  // It is about what was typed before.
  const again = typed({ name: "Wall" }, SHOWN, refused);
  assert.deepEqual(again.refusals, {});

  const taken = { id: "1", name: "wall" };
  const conflict = refuse(again, new ApiError(409, "conflict", "It has this name.", { taken }), {
    name: "Wall",
  });
  assert.deepEqual([conflict.problem, conflict.taken], ["It has this name.", taken]);
  const other = typed({ name: "Walls" }, SHOWN, conflict);
  assert.deepEqual([other.problem, other.taken], [null, null]);
  const ended = refuse(again, new ApiError(401, "login_required", "Log in to use Satchel."), {
    name: "Wall",
  });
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

test("AC-U177 a field that has its saved value again follows what is saved", () => {
  const back = typed({ name: "Gate" }, SHOWN, typed({ name: "Gate 2" }));
  assert.equal(hasTyped(back), false);
  const now = { ...SHOWN, name: "Great Gate" };
  assert.equal(valueIn(back, now, "name"), "Great Gate");
  assert.deepEqual(changedFields(back, now), {}, "The next save would undo it.");
  assert.equal(hasTyped(typed({ tags: ["stone", "old"] }, SHOWN, typed({ tags: [] }))), false);

  // Who sees the new name can still go back to the one from before.
  const wanted = typed({ name: "Gate" }, now, typed({ name: "Gate 2" }));
  assert.deepEqual(changedFields(wanted, now), { name: "Gate" });
  assert.equal(newsOf(wanted, now, "name"), "Great Gate");
  assert.equal(hasTyped(wanted), true);
  // Somebody else saved the same, so nothing would be lost.
  const same = settle(wanted, { ...now, name: "Gate" });
  assert.equal(hasTyped(same), false);
  assert.equal(settle(wanted, now), wanted, "Nothing was to be done.");
});

test("AC-U177 what was typed back while it was saved is not forgotten", () => {
  const draft = typed({ name: "Gate" }, SHOWN, beginSending(typed({ name: "Wall" })));
  const left = endSending(settle(draft, SHOWN), { name: "Wall" });
  assert.ok(left);
  const saved = { ...SHOWN, name: "Wall" };
  assert.deepEqual(changedFields(settle(left, saved), saved), { name: "Gate" });
});

test("AC-U177 the person's own save is no news, whatever the server made of it", () => {
  const draft = beginSending(typed({ tags: ["stone", "old", "alpha"], name: "Wall " }));
  const sent = changedFields(draft, SHOWN);
  const more = typed({ tags: ["stone", "old", "alpha", "zeta"], name: "Wall 2" }, SHOWN, draft);
  const left = endSending(more, sent);
  assert.ok(left);
  // It sorts the tags and trims the name.
  const saved = { ...SHOWN, name: "Wall", tags: ["alpha", "old", "stone"] };
  const settled = settle(left, saved);
  assert.equal(newsOf(settled, saved, "tags"), undefined);
  assert.equal(newsOf(settled, saved, "name"), undefined);
  const later = { ...saved, name: "Great Gate" };
  assert.equal(newsOf(settled, later, "name"), "Great Gate");
});

test("AC-U177 a refusal is told where a person can see it", () => {
  const draft = beginSending(typed({ name: " ", style: "x" }));
  const sent = changedFields(draft, SHOWN);
  const fields = { name: "Cannot be empty.", style: "Is too short.", file: "Is not there." };
  const error = new ApiError(400, "bad_request", "Not valid.", { fields });
  // The name is another one by now, and nothing can be typed for the file.
  const refused = refuse(typed({ name: "Wall" }, SHOWN, draft), error, sent);
  assert.deepEqual(refused.refusals, { style: "Is too short." });
  assert.equal(refused.problem, "Is not there.");
});

test("AC-U177 AC-U191 a name that is taken says nothing about one that was typed since", () => {
  const draft = beginSending(typed({ name: "Nature" }));
  const sent = changedFields(draft, SHOWN);
  const taken = { id: "1", name: "Nature" };
  const error = new ApiError(409, "conflict", "It has this name.", { taken });
  assert.deepEqual(refuse(draft, error, sent).taken, taken);
  for (const name of ["Wild", SHOWN.name]) {
    const refused = refuse(typed({ name }, SHOWN, draft), error, sent);
    assert.deepEqual([refused.taken, refused.problem, refused.isSending], [null, null, false]);
  }
  // Another field changes nothing of it.
  assert.deepEqual(refuse(typed({ style: "x" }, SHOWN, draft), error, sent).taken, taken);
});

test("AC-U177 a choice that is gone is forgotten", () => {
  const draft = typed({ name: "Wall", style: "x" });
  const settled = settle(draft, SHOWN, ["style"]);
  assert.deepEqual(changedFields(settled, SHOWN), { name: "Wall" });
  const sending = beginSending(draft);
  assert.equal(settle(sending, SHOWN, ["style"]), sending, "What was sent stays until the answer.");
});

test("AC-U177 a name that was typed and not added counts as typed and is saved", () => {
  const draft = typeName(emptyDraft<Form>(), "tags", " tower ");
  assert.equal(hasTyped(draft), true);
  assert.equal(hasTyped(typeName(draft, "tags", "  ")), false);
  const added = addNames(draft, SHOWN);
  assert.deepEqual(changedFields(added, SHOWN), { tags: ["stone", "old", "tower"] });
  assert.deepEqual(added.names, {});
  const there = addNames(typeName(emptyDraft<Form>(), "tags", "old"), SHOWN);
  assert.equal(hasTyped(there), false, "It has this one already.");
  // Typed while the rest was being saved.
  const left = endSending(typeName(beginSending(added), "tags", "moss"), { tags: ["tower"] });
  assert.deepEqual(left?.names, { tags: "moss" });
});

test("AC-U177 what was typed goes along when its subject is another one now", () => {
  const store = createDrafts<string>();
  store.put("tag", "typed");
  store.move("tag", "merged");
  assert.deepEqual([store.get("tag"), store.get("merged")], [undefined, "typed"]);
  store.put("other", "late");
  store.move("other", "merged");
  assert.deepEqual([...store.getAll()], [["merged", "typed"]], "What is open there stays.");
  store.move("gone", "merged");
  assert.equal(store.get("merged"), "typed");
});
