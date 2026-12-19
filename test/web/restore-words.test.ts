import assert from "node:assert/strict";
import { test } from "node:test";

import { LICENSE_DETAILS } from "../../src/sidecar/restore-licenses.ts";
import { type ForetoldChange, wordChange } from "../../web/src/inbox/restore-words.ts";
import { isWellWritten } from "../support/texts.ts";

const PACK = { about: "pack", id: null, name: "Forest", count: 1 } as const;
const LICENSE = { about: "license", id: null, name: "House License", count: 1 } as const;
const PURCHASE = ["store", "account", "order_ref", "purchased_at", "seats", "receipt", "notes"];
const OF_PACKS = [
  ...["name", "description", "vendor", "collection", "source_url", "version", "status", "kind"],
  ...["style", "license", "license_state", "confirmed_copy", "files", "frames", "forms"],
  ...["primary_file", "grouped_by", "tags", "tag_sources", "entitlement", "entitlement.license"],
  ...PURCHASE.map((field) => `entitlement.${field}`),
  ...["commercial_use", "ai_training.note", "ai_training.source_quote"],
];

const change = (part: Partial<ForetoldChange>): ForetoldChange => ({
  subject: PACK,
  field: "name",
  from: null,
  to: null,
  isPersonal: false,
  isRecord: false,
  ...part,
});

test("AC-U204 each value that a restore can change has a name of the pages", () => {
  const fields = [
    ...OF_PACKS.map((field) => ({ subject: PACK, field })),
    ...[...LICENSE_DETAILS, "copies"].map((field) => ({ subject: LICENSE, field })),
  ];
  for (const part of fields) {
    const { label } = wordChange(change(part));
    assert.notEqual(label, part.field);
    assert.ok(isWellWritten(label), label);
  }
});

test("AC-U204 a change is told in the words of the pages", () => {
  const worded = (part: Partial<ForetoldChange>) => {
    const { subject, label, from, to, isList } = wordChange(change(part));
    return [subject, label, from, to, isList];
  };
  const assets = { about: "asset", id: null, name: null, count: 1200 } as const;
  assert.deepEqual(worded({ field: "status", from: "analyzed", to: "reviewed" }), [
    null,
    "Status",
    "Analyzed",
    "Reviewed",
    false,
  ]);
  assert.deepEqual(
    worded({ subject: assets, field: "resale_as_asset", from: "unknown", to: "no" }),
    ["1,200 Assets", "Resale as Assets", "Not Stated", "No", false],
  );
  assert.deepEqual(worded({ field: "tags", from: "forest", to: null }), [
    null,
    "Tags",
    "forest",
    null,
    true,
  ]);
  // The value itself stays, so a word of it would be wrong.
  assert.deepEqual(worded({ field: "status", from: "a:b", to: "human:b", isRecord: true }), [
    null,
    "Status, Written By",
    "a:b",
    "human:b",
    false,
  ]);
});
