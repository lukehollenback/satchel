import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProbedFile } from "../src/import/probe.ts";
import { planAssets } from "../src/plan-assets.ts";

function file(path: string, extra: Partial<ProbedFile> = {}): ProbedFile {
  return {
    path,
    sha256: "0",
    size: 1,
    mime: "application/octet-stream",
    width: null,
    height: null,
    durationMs: null,
    frameCount: null,
    references: [],
    urls: [],
    isAddressOnly: false,
    ...extra,
  };
}

test("license and note files are ignored, with or without an extension", () => {
  const drafts = planAssets(
    ["LICENSE", "license.pdf", "readme.txt", "Thumbs.db", "oak.png"].map((path) => file(path)),
    "Forest",
  );
  assert.deepEqual(Object.fromEntries(drafts.map((draft) => [draft.group.primary, draft.status])), {
    LICENSE: "ignored",
    "license.pdf": "ignored",
    "readme.txt": "ignored",
    "Thumbs.db": "ignored",
    "oak.png": "imported",
  });
});

test("AC-I16 every draft has a kind and a name that is more than a number", () => {
  const drafts = planAssets(
    [file("PNG/1.png", { width: 8, height: 8 }), file("02.ogg", { durationMs: 900 })],
    "Magic Books",
  );
  assert.deepEqual(
    drafts.map(({ name, kind }) => [name, kind]),
    [
      ["Magic Books 02", "audio_sfx"],
      ["Magic Books 1", "sprite"],
    ],
  );
});

test("the primary file decides the kind of a group", () => {
  const drafts = planAssets(
    [
      file("theme.ogg", { durationMs: 1000 }),
      file("long.ogg", { durationMs: 60_000 }),
      file("wide.png", { width: 1920, height: 1080 }),
    ],
    "Pack",
  );
  assert.deepEqual(
    drafts.map((draft) => draft.kind),
    ["audio_music", "audio_music", "background"],
  );
});
