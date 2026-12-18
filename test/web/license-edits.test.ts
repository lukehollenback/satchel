import assert from "node:assert/strict";
import { test } from "node:test";

import type { LicenseDetailsView } from "../../src/api/contract.ts";
import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { describeChanges, NOTHING_MINE } from "../../web/src/licenses/license-changes.ts";
import { changedPacks, isChosen, type PackChoices } from "../../web/src/licenses/pack-choices.ts";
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
    terms: terms(),
    uses: [],
    copies: [],
    lastVisit: null,
    isVisitPending: false,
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
  const sent = { commercial_use: { value: "yes", note: "One." }, modification: { value: "no" } };
  const drafts: TermDrafts = {
    commercial_use: { value: "yes", note: "One. Two." },
    modification: { value: "no" },
    ai_training: { value: "no" },
  };
  assert.deepEqual(dropSent(drafts, sent as ReturnType<typeof listTermEdits>), {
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
  assert.deepEqual(describeChanges(before, after, NOTHING_MINE), [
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
  assert.deepEqual(describeChanges(before, before, NOTHING_MINE), []);
});

test("AC-U32 what the person did is no news, and what came with it is", () => {
  const before = license({ uses: [use("Mine"), use("Theirs")] });
  const after = license({
    terms: terms({
      ai_training: { value: "no", note: "Mine." },
      modification: { value: "no" },
      seat_limited: { value: "yes" },
    }),
    copies: [copy("mine")],
    uses: [use("Mine", { state: "confirmed" }), use("Theirs", { state: "confirmed" })],
  });
  const mine = {
    copyIds: new Set(["mine"]),
    packIds: new Set(["Mine"]),
    terms: {
      ai_training: { value: "no", note: " Mine. " },
      modification: { value: "yes" },
    },
  } as const;
  assert.deepEqual(describeChanges(before, after, mine), [
    { text: "Allows Changes is No now." },
    { text: "Limited per Person is Yes now." },
    { text: "This pack was confirmed:", packs: ["Theirs"] },
  ]);
});

test("AC-U32 a curated license that lost its packs tells where they may be", () => {
  const before = license({ isCurated: true, uses: [use("A"), use("B")] });
  const [gone, where] = describeChanges(before, license({ isCurated: true }), NOTHING_MINE);
  assert.deepEqual(gone, {
    text: "These packs do not have the license any more:",
    packs: ["A", "B"],
  });
  assert.match(where?.text ?? "", /local copy/);
});

test("AC-L9 AC-U32 a choice holds for the pack as it was shown", () => {
  const none: PackChoices = new Map();
  const same = new Set<string>();
  for (const [evidence, isSelected] of [
    ["same", true],
    ["mentioned", false],
    ["different", false],
    ["none", false],
  ] as const) {
    assert.equal(isChosen(use("A", { evidence }), none, same), isSelected, evidence);
  }
  assert.equal(isChosen(use("A", { state: "confirmed" }), none, same), false);

  const choices: PackChoices = new Map([
    ["A", { revision: "1", isChosen: false }],
    ["B", { revision: "1", isChosen: true }],
  ]);
  const before = license({ uses: [use("A"), use("B", { evidence: "none" }), use("C")] });
  const after = license({
    uses: [use("A"), use("B", { evidence: "none", revision: "2" }), use("C", { revision: "2" })],
  });
  const chosen = (shown: LicenseDetailsView) =>
    shown.uses
      .filter((each) => isChosen(each, choices, changedPacks(before, shown)))
      .map((each) => each.name);
  assert.deepEqual(chosen(before), ["B", "C"]);
  assert.deepEqual(chosen(after), [], "Nothing that changed stays selected.");
});
