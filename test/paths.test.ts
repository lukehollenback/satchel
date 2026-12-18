import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ARCHIVE_EXTENSIONS,
  isArchiveLeftover,
  normalizeRelPath,
  slugify,
  toSafeRelPath,
} from "../src/paths.ts";

test("normalizeRelPath turns backslashes into slashes, composes Unicode and drops a leading ./", () => {
  assert.equal(normalizeRelPath("a\\b\\c.png"), "a/b/c.png");
  assert.equal(normalizeRelPath("./././a/b.png"), "a/b.png");
  assert.equal(normalizeRelPath("cafe\u0301.png"), "caf\u00e9.png");
});

test("toSafeRelPath replaces characters Windows forbids and control characters", () => {
  assert.equal(toSafeRelPath('a<b>c:d"e|f?g*h.png'), "a_b_c_d_e_f_g_h.png");
  assert.equal(toSafeRelPath("dir/a\u0001b\u007f.png"), "dir/a_b_.png");
});

test("toSafeRelPath trims trailing dots and spaces from every segment", () => {
  assert.equal(toSafeRelPath("folder. /file.png. "), "folder/file.png");
  assert.equal(toSafeRelPath("a/.../b.png"), "a/_/b.png");
});

test("toSafeRelPath suffixes Windows device names", () => {
  assert.equal(toSafeRelPath("CON"), "CON_");
  assert.equal(toSafeRelPath("sub/nul.txt"), "sub/nul_.txt");
  assert.equal(toSafeRelPath("COM1/lpt9.png"), "COM1_/lpt9_.png");
  assert.equal(toSafeRelPath("console.png"), "console.png");
  assert.equal(toSafeRelPath("CON .txt"), "CON _.txt");
  assert.equal(toSafeRelPath("CONIN$/conout$.txt"), "CONIN$_/conout$_.txt");
  assert.equal(toSafeRelPath("COM\u00b9.txt"), "COM\u00b9_.txt");
  assert.equal(toSafeRelPath("lpt\u00b3"), "lpt\u00b3_");
});

test("isArchiveLeftover matches macOS metadata only", () => {
  assert.equal(isArchiveLeftover("__MACOSX/Pack/._a.png"), true);
  assert.equal(isArchiveLeftover("Pack/__MACOSX/x"), true);
  assert.equal(isArchiveLeftover("Pack/._a.png"), true);
  assert.equal(isArchiveLeftover("Pack/.DS_Store"), true);
  assert.equal(isArchiveLeftover(".DS_Store"), true);
  assert.equal(isArchiveLeftover("Pack/a.png"), false);
  assert.equal(isArchiveLeftover("Pack/.hidden"), false);
});

test("slugify gives lowercase ASCII words and never an empty string", () => {
  assert.equal(slugify("Forest Tiles: Vol. 2!"), "forest-tiles-vol-2");
  assert.equal(slugify("Café Ünïcode"), "cafe-unicode");
  assert.equal(slugify("  --  "), "untitled");
  assert.equal(slugify("日本語"), "untitled");
  assert.equal(slugify(`${"x".repeat(99)} y`), "x".repeat(99));
  assert.equal(slugify("x".repeat(300)), "x".repeat(100));
});

test("ARCHIVE_EXTENSIONS lists the supported archive types", () => {
  assert.deepEqual([...ARCHIVE_EXTENSIONS], [".zip", ".7z", ".rar"]);
});
