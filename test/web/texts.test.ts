import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { LICENSE_TERMS } from "../../src/rules/license-terms.ts";
import { GLYPHS } from "../../web/src/glyphs.ts";
import { NOTICES } from "../../web/src/notice-words.ts";
import * as words from "../../web/src/words.ts";
import { isWellWritten, textsIn } from "../support/texts.ts";

const SOURCES = join(import.meta.dirname, "../../web/src");
/** The components whose texts were written anew. A page that gets the new look adds its own. */
const COMPONENTS = [
  "policies/policies-section.tsx",
  "policies/policy-effect.tsx",
  "policies/policy-form.tsx",
  "policies/policy-page.tsx",
  "policies/policy-result.tsx",
  "policies/policy-rules.tsx",
  "policies/policy-view.tsx",
  "library/purchase.tsx",
  "two-presses.tsx",
  "asset/asset-edit.tsx",
  "asset/applied-license.tsx",
  "asset/asset-facts.tsx",
  "asset/asset-files.tsx",
  "asset/asset-finder.tsx",
  "asset/asset-notices.tsx",
  "asset/asset-panel.tsx",
  "asset/asset-title.tsx",
  "asset/copy-path.tsx",
  "asset/download.tsx",
  "asset/merge-form.tsx",
  "asset/model-stage.tsx",
  "asset/regroup.tsx",
  "asset/regrouped.tsx",
  "asset/sound-stage.tsx",
  "asset/split-form.tsx",
  "asset/stage-frame.tsx",
  "asset/stage.tsx",
  "asset/tag-list.tsx",
  "edit-button.tsx",
  "edit-form.tsx",
  "export-settings.tsx",
  "header.tsx",
  "icons-page.tsx",
  "inbox/activity.tsx",
  "inbox/choose-license.tsx",
  "inbox/inbox-page.tsx",
  "inbox/item-notice.tsx",
  "inbox/pack-choices.tsx",
  "inbox/restore-form.tsx",
  "inbox/restore-notice.tsx",
  "inbox/restore-preview.tsx",
  "inbox/review-packs.tsx",
  "inbox/upload.tsx",
  "license-state.tsx",
  "library/cells.tsx",
  "edit-rows.tsx",
  "library/add-field.tsx",
  "library/chips.tsx",
  "library/filter-fields.tsx",
  "library/filters.tsx",
  "library/followed-tags.tsx",
  "library/group-edit.tsx",
  "library/group-panel.tsx",
  "library/info-button.tsx",
  "library/info-title.tsx",
  "library/license-panel.tsx",
  "library/library-page.tsx",
  "library/list-bar.tsx",
  "library/one-pack.tsx",
  "library/pack-edit.tsx",
  "library/pack-facts.tsx",
  "library/pack-grid.tsx",
  "library/pack-panel.tsx",
  "library/pack-restore.tsx",
  "library/pack-review.tsx",
  "library/preview.tsx",
  "library/read-on.tsx",
  "library/shelf-line.tsx",
  "library/shelves.tsx",
  "licenses/add-copy.tsx",
  "licenses/add-license.tsx",
  "licenses/comparison.tsx",
  "licenses/copy-section.tsx",
  "licenses/document-links.tsx",
  "licenses/license-bar.tsx",
  "licenses/license-details.tsx",
  "licenses/license-page.tsx",
  "licenses/license-view.tsx",
  "licenses/licenses-page.tsx",
  "licenses/pack-list.tsx",
  "licenses/plain-text.tsx",
  "licenses/problem.tsx",
  "licenses/term-list.tsx",
  "licenses/what-changed.tsx",
  "login.tsx",
  "notice.tsx",
  "page.tsx",
  "setting-rows.tsx",
  "side-panel.tsx",
  "settings-page.tsx",
  "sheet.tsx",
  "status-line.tsx",
  "term-marks.tsx",
];

/** Every text of a list, however deep it is. */
function textsOf(value: unknown): readonly string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(textsOf);
}

test("AC-U160 a text is told from a half sentence", () => {
  for (const good of [
    "Not Confirmed",
    "Show All",
    "7-Zip",
    "Answers and States",
    "← Settings",
    "Satchel cannot be reached.",
    "Can it be modified?",
  ]) {
    assert.ok(isWellWritten(good), good);
  }
  for (const bad of [
    "Not confirmed",
    "copy",
    "the library changed.",
    "Waiting for a Decision on",
  ]) {
    assert.ok(!isWellWritten(bad), bad);
  }
  assert.deepEqual(textsIn('<p title="Two Words">One text {value}</p><b>Other</b> // <i>No</i>'), [
    "Other",
    "Two Words",
  ]);
});

test("AC-U160 every shared text is in Title Case or a full sentence", () => {
  const shared = {
    words: Object.values(words).filter((value) => typeof value !== "function"),
    notices: Object.values(NOTICES).map(({ title }) => title),
    glyphs: Object.values(GLYPHS).map(({ meaning }) => meaning),
    terms: LICENSE_TERMS.map(({ label, question }) => [label, question]),
  };
  for (const [list, values] of Object.entries(shared)) {
    const texts = textsOf(values);
    assert.ok(texts.length > 0, `${list} has texts.`);
    assert.deepEqual(
      texts.filter((text) => !isWellWritten(text)),
      [],
      list,
    );
  }
});

test("AC-U160 every text of a component is in Title Case or a full sentence", async () => {
  for (const name of COMPONENTS) {
    const texts = textsIn(await readFile(join(SOURCES, name), "utf8"));
    assert.deepEqual(
      texts.filter((text) => !isWellWritten(text)),
      [],
      name,
    );
  }
});
