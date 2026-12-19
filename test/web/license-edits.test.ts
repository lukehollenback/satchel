import assert from "node:assert/strict";
import { test } from "node:test";

import type { LicenseDetailsView } from "../../src/api/contract.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { ApiError } from "../../web/src/api.ts";
import { beginSending, changeField, emptyDraft, newsOf } from "../../web/src/edit-draft.ts";
import { markDirections } from "../../web/src/licenses/direction-marks.ts";
import { knownOf } from "../../web/src/licenses/known-license.ts";
import { describeChanges, describeDetails } from "../../web/src/licenses/license-changes.ts";
import {
  changeDetails,
  choosePacks,
  dismissNews,
  editTerm,
  firstDraft,
  keepChoices,
  type LicenseDraft,
  leaveCurated,
  loseConfirmation,
  noteOwn,
  refuse,
  refuseEdits,
  settleDraft,
  startConfirmation,
  startEditing,
  stopEditing,
  waitForRead,
} from "../../web/src/licenses/license-draft.ts";
import { fieldsOf, type LicenseFields } from "../../web/src/licenses/license-fields.ts";
import { isChosen } from "../../web/src/licenses/pack-choices.ts";
import { dropSent, listTermEdits, type TermDrafts } from "../../web/src/licenses/term-drafts.ts";

type Term = LicenseDetailsView["terms"][number];
type Use = LicenseDetailsView["uses"][number];

function terms(given: Partial<Record<Term["key"], Partial<Term>>> = {}): readonly Term[] {
  return LICENSE_TERMS.map((term) => ({
    ...term,
    value: "unknown",
    note: null,
    sourceText: null,
    ...given[term.key],
  }));
}

function use(name: string, given: Partial<Use> = {}): Use {
  return {
    packId: name,
    name,
    state: "proposed",
    isPackLicense: true,
    evidence: "same",
    assetOverrides: 0,
    revision: "1",
    documents: [],
    moreDocuments: 0,
    ...given,
  };
}

function license(given: Partial<LicenseDetailsView> = {}): LicenseDetailsView {
  return {
    id: "license",
    slug: "license",
    name: "Example License",
    url: null,
    isCurated: false,
    packs: { confirmed: 0, proposed: 0 },
    hasCopy: false,
    revision: "1",
    version: null,
    publisher: null,
    spdxId: null,
    creditText: null,
    editRevision: "1",
    terms: terms(),
    uses: [],
    copies: [],
    lastVisit: null,
    isVisitPending: false,
    notices: [],
    ...given,
  };
}

function copy(id: string): LicenseDetailsView["copies"][number] {
  return {
    id,
    source: "person",
    url: null,
    fileId: null,
    mediaType: "text/plain",
    text: id,
    takenAt: "2026-01-01T00:00:00.000Z",
    takenBy: "human:test",
  };
}

test("AC-U31 only answers and notes that differ are sent", () => {
  const shown = terms({ modification: { value: "yes", note: "Section 2." } });
  const drafts: TermDrafts = {
    commercial_use: { value: "yes" },
    modification: { value: "yes", note: " Section 2. " },
    ai_training: { note: "Nothing is said." },
    seat_limited: { value: "no", note: "" },
    resale_as_asset: { value: "unknown" },
  };
  assert.deepEqual(listTermEdits(shown, drafts), {
    commercial_use: { value: "yes" },
    ai_training: { value: "unknown", note: "Nothing is said." },
    seat_limited: { value: "no" },
  });
  // An empty note removes the one that was there.
  assert.deepEqual(listTermEdits(shown, { modification: { note: "" } }), {
    modification: { value: "yes", note: "" },
  });
});

test("AC-U31 what was changed while the rest was being saved stays", () => {
  const sent: TermDrafts = {
    commercial_use: { value: "yes", note: "One." },
    modification: { value: "no" },
  };
  const drafts: TermDrafts = {
    commercial_use: { value: "yes", note: "One. Two." },
    modification: { value: "no" },
    ai_training: { value: "no" },
  };
  assert.deepEqual(dropSent(drafts, sent), {
    commercial_use: { note: "One. Two." },
    ai_training: { value: "no" },
  });
});

test("AC-U32 each thing that changed is named, and packs by their names", () => {
  const before = license({
    terms: terms({ ai_training: { value: "yes", note: "Old." }, modification: { note: "Old." } }),
    copies: [copy("a")],
    uses: ["Kept", "Gone", "Other", "Agreed"].map((name) => use(name)),
  });
  const after = license({
    url: "https://example.com/license",
    terms: terms({ ai_training: { value: "no" }, modification: { note: "New." } }),
    copies: [copy("b"), copy("a")],
    uses: [
      use("Kept"),
      use("Other", { revision: "2" }),
      use("Agreed", { state: "confirmed" }),
      use("Added"),
    ],
  });
  assert.deepEqual(describeChanges(knownOf(before), after), [
    { glyph: "external", label: "Source", value: "https://example.com/license" },
    { glyph: "modification", label: "Changes", value: "New Note" },
    { glyph: "ai_training", label: "AI Training", value: "Yes → No, Note Removed" },
    { glyph: "file", label: "Copy", value: "New Copy" },
    { glyph: "pack", label: "Added Packs", packs: ["Added"] },
    { glyph: "pack", label: "Removed Packs", packs: ["Gone"] },
    { glyph: "pack", label: "Evidence or Assets Changed", packs: ["Other"] },
    { glyph: "pack", label: "Confirmed", packs: ["Agreed"] },
  ]);
  assert.deepEqual(describeChanges(knownOf(before), before), []);
});

test("AC-U32 a curated license that lost its packs tells where they may be", () => {
  const before = knownOf(license({ isCurated: true, uses: [use("A"), use("B")] }));
  const [gone, where] = describeChanges(before, license({ isCurated: true }));
  assert.deepEqual(gone, { glyph: "pack", label: "Removed Packs", packs: ["A", "B"] });
  assert.match(where?.value ?? "", /local copy/);
});

const textsOf = (draft: LicenseDraft, shown: LicenseDetailsView) =>
  describeChanges(draft.known, shown).map(
    ({ label, value, packs = [] }) => `${label}: ${value ?? packs.join(", ")}`,
  );
const chosenOf = ({ choices }: LicenseDraft, shown: LicenseDetailsView) =>
  shown.uses.filter((each) => isChosen(each, choices)).map((each) => each.name);

test("AC-U72 what the person did is no news, and what came with it is", () => {
  const before = license({
    terms: terms({ commercial_use: { value: "yes", sourceText: "You may." } }),
    uses: [use("Mine"), use("Theirs")],
  });
  const sent: TermDrafts = {
    ai_training: { value: "no", note: " Mine. " },
    commercial_use: { value: "no" },
    modification: { value: "yes" },
  };
  const draft = noteOwn({ ...firstDraft(before), terms: sent }, before, {
    terms: sent,
    copyIds: ["mine"],
    uses: [use("Mine")],
  });
  assert.equal(settleDraft(draft, before), draft, "The new state was not read yet.");
  const after = license({
    terms: terms({
      ai_training: { value: "no", note: "Mine." },
      commercial_use: { value: "no" },
      modification: { value: "no" },
      seat_limited: { value: "yes" },
    }),
    copies: [copy("mine"), copy("theirs")],
    uses: [use("Mine", { state: "confirmed" }), use("Theirs", { state: "confirmed" })],
  });
  const settled = settleDraft(draft, after);
  assert.deepEqual(textsOf(settled, after), [
    "Changes: Yes → No",
    "Seat Limit: Not Stated → Yes",
    "Copy: New Copy",
    "Confirmed: Theirs",
  ]);
  assert.deepEqual(settled.terms, {}, "What was sent does not go over a newer answer.");
  // What was theirs before is theirs again.
  const later = { ...after, terms: before.terms };
  assert.ok(textsOf(settled, later).includes("AI Training: No → Not Stated, Note Removed"));
  // The same when it happened before the page read anything.
  const waiting = waitForRead(draft, 1);
  assert.equal(settleDraft(waiting, before, 1), waiting, "It was not read again yet.");
  assert.deepEqual(textsOf(settleDraft(waiting, before, 2), before).slice(0, 3), [
    "Commercial Use: No → Yes",
    "Changes: Yes → Not Stated",
    "AI Training: No → Not Stated, Note Removed",
  ]);
});

test("AC-L9 AC-U71 only the first look selects packs by itself", () => {
  const evidence = ["same", "mentioned", "different", "none"] as const;
  const before = license({
    uses: [
      ...evidence.map((each) => use(each, { evidence: each })),
      use("Agreed", { state: "confirmed" }),
    ],
  });
  const first = firstDraft(before);
  assert.deepEqual(chosenOf(first, before), ["same"]);
  const none = before.uses.filter((each) => each.name === "none");
  const draft = choosePacks(first, before, none, true);
  assert.deepEqual(chosenOf(draft, before), ["same", "none"]);

  const changed = {
    ...before,
    uses: [use("same", { revision: "2" }), use("Lake"), use("Agreed"), ...none],
  };
  const settled = settleDraft(draft, changed);
  assert.deepEqual(chosenOf(settled, changed), ["none"]);
  // With the old evidence again, or with the pack in the list again, the old choice stays gone.
  assert.deepEqual(chosenOf(settleDraft(settled, before), before), ["none"]);
  const confirmed = license({ uses: [use("none", { evidence: "none", state: "confirmed" })] });
  const over = settleDraft(draft, confirmed);
  assert.deepEqual(chosenOf(settleDraft(over, before), before), []);
});

test("AC-U72 only dismissing the news or selecting a pack is a decision", () => {
  const before = license({ uses: [use("A")] });
  const after = license({ uses: [use("A"), use("B")] });
  const isOpen = ({ decidedOn }: LicenseDraft) =>
    decidedOn !== null && describeChanges(decidedOn, after).length === 0;
  const draft = settleDraft(firstDraft(before), after);
  assert.ok(!isOpen(draft));
  assert.ok(!isOpen(choosePacks(draft, after, [use("A")], false)));
  const selected = choosePacks(draft, after, [use("A")], true);
  assert.ok(isOpen(selected));
  assert.equal(textsOf(selected, after).length, 1, "The news is still to be read.");
  assert.ok(!isOpen(refuse(selected, "No.")));
  const dismissed = dismissNews(refuse(selected, "No."), after);
  assert.ok(isOpen(dismissed));
  assert.deepEqual([dismissed.refusal, textsOf(dismissed, after)], [null, []]);
});

test("AC-U73 a draft that says what is saved is dropped", () => {
  const before = license({ terms: terms({ modification: { value: "yes", note: "Old." } }) });
  const settle = (drafts: TermDrafts) =>
    settleDraft({ ...firstDraft(before), terms: drafts }, before).terms;
  assert.deepEqual(settle({ modification: { value: "yes", note: "Old." } }), {});
  assert.deepEqual(settle({ ai_training: { value: "unknown", note: "" } }), {});
  // A person who types a space is about to type a word.
  assert.deepEqual(settle({ modification: { value: "yes", note: "Old. " } }), {
    modification: { note: "Old. " },
  });
});

test("AC-U31 AC-U72 the local copy of a license is known like the license before", () => {
  const curated = license({
    isCurated: true,
    copies: [copy("new"), copy("old")],
    uses: [use("A"), use("B")],
  });
  const known = { ...knownOf(curated), copyIds: new Set(["old"]), uses: [use("A")] };
  const sent: TermDrafts = { ai_training: { value: "no" } };
  const draft = noteOwn({ ...firstDraft(curated), known }, curated, { terms: sent });
  const local = license({
    id: "local",
    name: "Example License (local copy)",
    terms: terms({ ai_training: { value: "no" } }),
    copies: [copy("later"), copy("new-2"), copy("old-2")],
    uses: curated.uses,
  });
  const settled = settleDraft(draft, local);
  assert.deepEqual([...settled.known.copyIds], ["old-2"]);
  assert.deepEqual(textsOf(settled, local), ["Copy: New Copy", "Added Packs: B"]);
});

test("AC-U72 AC-U177 what is said about a license is known, and changes of it are news", () => {
  const before = license({ version: "1.0", creditText: "Old.", url: "https://example.com/a" });
  const after = license({ name: "Other", version: null, creditText: "New.", url: before.url });
  assert.deepEqual(describeDetails(knownOf(before), after), [
    { glyph: "license", label: "Name", value: "Other" },
    { glyph: "license", label: "Version", value: "Removed" },
    { glyph: "license", label: "Credit Text", value: "New Text" },
  ]);
  // What the person saved themself is none, with the white space that the server takes away.
  const sent = { version: "", name: " Other ", creditText: "New.\n" };
  const own = noteOwn(firstDraft(before), before, { details: sent });
  assert.deepEqual(textsOf(settleDraft(own, after), after), []);
  // A break in a short field becomes a space there, and stays a break in a long one.
  const lines = { name: "Other\t2", creditText: "a\tb" };
  const named = license({ name: "Other 2", creditText: "a\tb", version: "1.0", url: before.url });
  const ownLines = noteOwn(firstDraft(before), before, { details: lines });
  assert.deepEqual(textsOf(settleDraft(ownLines, named), named), []);
});

test("AC-U31 AC-U73 the details stay open for what is not saved yet", () => {
  const before = license({ version: "1.0" });
  const type = (draft: LicenseDraft, typed: Partial<LicenseFields>) =>
    Object.entries(typed).reduce(
      (changed, [key, value]) =>
        changeDetails(changed, (details) =>
          changeField(details, fieldsOf(before), key as keyof LicenseFields, value),
        ),
      draft,
    );
  const draft = type(startEditing(firstDraft(before)), { version: "2.0", publisher: "Some" });
  const sent = { version: "2.0", publisher: "Some" };
  const after = license({ ...sent });
  const save = (typed: LicenseDraft) =>
    settleDraft(noteOwn(typed, before, { details: sent }), after).details;
  assert.equal(save(draft), null);
  assert.deepEqual(save(type(draft, { publisher: "Somebody" }))?.typed, { publisher: "Somebody" });
  assert.deepEqual(save({ ...draft, terms: { ai_training: { value: "no" } } })?.typed, {});

  // Put back to what is saved, so it does not undo what someone else saves later.
  const back = settleDraft(type(draft, { version: "1.0" }), before);
  assert.deepEqual(back.details?.typed, { publisher: "Some" });
  assert.equal(stopEditing(back).details, null);
  // What someone else saves then is what the next change begins with, and no news about it.
  const newer = license({ version: "3.0" });
  const again = changeDetails(settleDraft(back, newer), (details) =>
    changeField(details, fieldsOf(newer), "version", "4.0"),
  );
  assert.equal(again.details && newsOf(again.details, fieldsOf(newer), "version"), undefined);
});

test("AC-U73 AC-U177 what is put back while it is being saved stays", () => {
  const before = license({ version: "1.0" });
  const typeVersion = (draft: LicenseDraft, version: string) =>
    settleDraft(
      changeDetails(draft, (details) => changeField(details, fieldsOf(before), "version", version)),
      before,
    );
  const own = { details: { version: "2.0" }, terms: { ai_training: { value: "no" } } } as const;
  const typed = { ...typeVersion(startEditing(firstDraft(before)), "2.0"), terms: own.terms };
  const sending = changeDetails(typed, beginSending);
  const back = editTerm(typeVersion(sending, "1.0"), "ai_training", { value: "unknown" });
  const after = license({ version: "2.0", terms: terms({ ai_training: { value: "no" } }) });
  const saved = settleDraft(noteOwn(settleDraft(back, before), before, own), after);
  assert.deepEqual(saved.details?.typed, { version: "1.0" });
  assert.deepEqual(saved.terms, { ai_training: { value: "unknown" } });
  assert.equal(saved.details?.isSending, false);
});

test("AC-D17 AC-U177 a refusal is shown only for what was sent", () => {
  const before = license();
  const sent = {
    details: { version: "2.0", url: "ftp://a" },
    terms: { ai_training: { note: "a" }, seat_limited: { note: "b" } },
  };
  const sending: LicenseDraft = {
    ...firstDraft(before),
    terms: sent.terms,
    details: beginSending({ ...emptyDraft<LicenseFields>(), typed: sent.details }),
  };
  const refusal = (more: Partial<ConstructorParameters<typeof ApiError>[3]>) =>
    new ApiError(400, "bad_request", "No.", more);
  const fields = { url: "Not this.", ai_training: "Too long.", seat_limited: "Too long." };
  const changed = editTerm(sending, "seat_limited", { note: "c" });
  const refused = refuseEdits(changed, refusal({ fields }), sent).details;
  assert.deepEqual(refused?.refusals, { url: "Not this.", ai_training: "Too long." });
  assert.equal(refused?.isSending, false);

  // When all of it was changed, nothing is marked, and the person still learns of it.
  const other = refuseEdits(changed, refusal({ fields: { seat_limited: "Too long." } }), sent);
  assert.deepEqual([other.details?.refusals, other.details?.problem], [{}, "Nothing was saved."]);
});

test("AC-U75 characters that turn the direction of text are written as codes", () => {
  assert.equal(
    markDirections("You may \u202enot\u202c use it."),
    "You may [U+202E]not[U+202C] use it.",
  );
  const all = [0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202d, 0x2066, 0x2067, 0x2068, 0x2069];
  const marked = markDirections(String.fromCharCode(...all));
  assert.equal(
    marked,
    all.map((code) => `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`).join(""),
  );
  assert.equal(markDirections("ליער\n Wald"), "ליער\n Wald");
});

test("AC-U71 AC-U72 a curated license is known without the packs that its local copy took", () => {
  const curated = license({
    isCurated: true,
    copies: [copy("new"), copy("old")],
    uses: [use("A")],
  });
  const draft = noteOwn(
    { ...firstDraft(curated), known: { ...knownOf(curated), copyIds: new Set() }, text: "Typed." },
    curated,
    { terms: { ai_training: { value: "no" } }, copyIds: ["old"] },
  );
  const left = leaveCurated(draft, curated);
  assert.deepEqual([left.text, left.terms, chosenOf(left, curated)], ["", {}, []]);
  const empty = { ...curated, uses: [] };
  assert.deepEqual(textsOf(left, empty), ["Copy: New Copy"]);
  assert.ok(textsOf(left, curated).includes("Added Packs: A"));
});

test("AC-U72 an own copy is no news, also when it was read before its answer came", () => {
  const before = license({ copies: [copy("old")], uses: [use("A")] });
  const after = license({ copies: [copy("mine"), copy("old")], uses: [use("A")] });
  const overtaken = settleDraft(firstDraft(before), after);
  assert.deepEqual(textsOf(overtaken, after), ["Copy: New Copy"]);
  // No other state is read after the answer, because nothing is another one.
  const settled = settleDraft(noteOwn(overtaken, after, { copyIds: ["mine"] }), after);
  assert.deepEqual(textsOf(settled, after), []);
  assert.deepEqual(settled.decidedOn, settled.known, "It can be confirmed.");
  assert.equal(settleDraft(settled, after), settled);
  // Somebody else's copy stays news, and one that was not read yet waits for the next state.
  const both = license({ copies: [copy("theirs"), copy("mine"), copy("old")] });
  assert.deepEqual(
    textsOf(settleDraft(noteOwn(firstDraft(before), both, { copyIds: ["mine"] }), both), both),
    ["Copy: New Copy", "Removed Packs: A"],
  );
  const early = noteOwn(firstDraft(before), before, { copyIds: ["mine"] });
  assert.deepEqual(textsOf(settleDraft(settleDraft(early, before), after), after), []);
  // A save that was answered is learned only with the state that was read after it.
  const saved = waitForRead(noteOwn(overtaken, after, { details: { version: "2.0" } }), 1);
  const waiting = noteOwn(saved, after, { copyIds: ["mine"] });
  assert.equal(settleDraft(waiting, after, 1), waiting);
});

test("AC-U71 a confirmation leaves a choice only when it was refused", () => {
  const shown = license({ uses: [use("A"), use("B")] });
  const sent = startConfirmation(firstDraft(shown), shown, [use("A")]);
  assert.equal(settleDraft(sent, shown), sent);
  assert.deepEqual(chosenOf(keepChoices(sent), shown), ["A", "B"]);
  assert.deepEqual(chosenOf(loseConfirmation(sent), shown), ["B"]);
  // Another state was read before the answer came.
  const settled = settleDraft(sent, { ...shown });
  assert.deepEqual([settled.confirming, chosenOf(settled, shown)], [null, ["B"]]);
});
