import assert from "node:assert/strict";
import { test } from "node:test";

import { extractUrls, isLicenseFile } from "../../src/rules/evidence.ts";

test("AC-I30 recognizes license files by base name and extension", () => {
  for (const path of [
    "LICENSE",
    "a/License.txt",
    "licence.md",
    "EULA.pdf",
    "Terms of Use.html",
    "COPYING",
    "license-info.rtf",
    "x/terms.htm",
    "Pack_License.txt",
    "ForestPackLicense.txt",
    "font licences.pdf",
    "My Licenses.odt",
    "asset-licence.doc",
    "License.docx",
    "Studio EULA 2.txt",
    "01_COPYING",
  ]) {
    assert.ok(isLicenseFile(path), path);
  }
  for (const path of [
    "license.png",
    "license-plate.png",
    "Pack_License.png",
    "licensed.psd",
    "photocopying.txt",
    "payment terms.txt",
    "readme.txt",
    "mylicense.txt",
    "license.v2",
    "a/license/hero.png",
  ]) {
    assert.ok(!isLicenseFile(path), path);
  }
});

test("AC-I17 extracts deduplicated web addresses without trailing punctuation", () => {
  const text = [
    "See https://example.com/a. Also (http://example.org/b), and https://example.com/a again;",
    '[md](https://example.net/x_(y)) <a href="https://example.io/z">z</a>',
    "URL=https://example.dev/?q=1",
    "not a link: http:// ftp://nope.com",
  ].join("\n");
  assert.deepEqual(
    [...extractUrls(text)],
    [
      "https://example.com/a",
      "http://example.org/b",
      "https://example.net/x_(y)",
      "https://example.io/z",
      "https://example.dev/?q=1",
    ],
  );
});

test("trims long runs of closing brackets in linear time", () => {
  const started = performance.now();
  const urls = [...extractUrls(`see https://example.com/a${")".repeat(100_000)}`)];
  assert.deepEqual(urls, ["https://example.com/a"]);
  assert.ok(performance.now() - started < 1000);
});

test("copes with 100,000 repeated scheme fragments", () => {
  const joined = [...extractUrls("http://".repeat(100_000))];
  assert.equal(joined.length, 1);
  assert.equal(joined[0]?.length, 700_000);
  assert.deepEqual([...extractUrls("http:// ".repeat(100_000))], []);
});
