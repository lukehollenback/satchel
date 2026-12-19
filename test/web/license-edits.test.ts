import assert from "node:assert/strict";
import { test } from "node:test";

import type { LicenseDetailsView } from "../../src/api/contract.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { markDirections } from "../../web/src/licenses/direction-marks.ts";
import { knownOf } from "../../web/src/licenses/known-license.ts";
import { describeChanges } from "../../web/src/licenses/license-changes.ts";
import {
  choosePacks,
  dismissNews,
  firstDraft,
  keepChoices,
  type LicenseDraft,
  learnOwn,
  leaveCurated,
  loseConfirmation,
  noteOwn,
  refuse,
  settleDraft,
  startConfirmation,
} from "../../web/src/licenses/license-draft.ts";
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
    { text: "Its address is https://example.com/license now." },
    { text: "Allows Changes has another note." },
    { text: "Allows AI Training is No now." },
    { text: "There is a newer copy of its text." },
    { text: "This pack has the license now:", packs: ["Added"] },
    { text: "This pack does not have the license any more:", packs: ["Gone"] },
    {
      text: "This pack has other evidence now, or other assets with the license, so it is not selected:",
      packs: ["Other"],
    },
    { text: "This pack was confirmed:", packs: ["Agreed"] },
  ]);
  assert.deepEqual(describeChanges(knownOf(before), before), []);
});

test("AC-U32 a curated license that lost its packs tells where they may be", () => {
  const before = knownOf(license({ isCurated: true, uses: [use("A"), use("B")] }));
  const [gone, where] = describeChanges(before, license({ isCurated: true }));
  assert.deepEqual(gone, {
    text: "These packs do not have the license any more:",
    packs: ["A", "B"],
  });
  assert.match(where?.text ?? "", /local copy/);
});

const textsOf = (draft: LicenseDraft, shown: LicenseDetailsView) =>
  describeChanges(draft.known, shown).map((change) => change.text);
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
    "Allows Changes is No now.",
    "Limited per Person is Yes now.",
    "There is another copy of its text.",
    "This pack was confirmed:",
  ]);
  assert.deepEqual(settled.terms, {}, "What was sent does not go over a newer answer.");
  // What was theirs before is theirs again.
  const later = { ...after, terms: before.terms };
  assert.ok(textsOf(settled, later).includes("Allows AI Training is Not stated now."));
  // The same when it happened before the page read anything.
  assert.deepEqual(textsOf(learnOwn(draft, before), before).slice(0, 3), [
    "Allows Commercial Use is Yes now.",
    "Allows Changes is Not stated now.",
    "Allows AI Training is Not stated now.",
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
  assert.deepEqual(textsOf(settled, local), [
    "There is a newer copy of its text.",
    "This pack has the license now:",
  ]);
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
  assert.deepEqual(textsOf(left, empty), ["There is a newer copy of its text."]);
  assert.ok(textsOf(left, curated).includes("This pack has the license now:"));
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
