import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { parseSidecar, SidecarError, sidecarJsonSchema } from "../../src/sidecar/schema.ts";
import { sidecarJson } from "../support/sidecars.ts";

const parse = (value: unknown) => parseSidecar(JSON.stringify(value));

/** Checks that parsing fails with one short line that matches, and returns it. */
function assertRefused(text: string, message: RegExp): string {
  let found = "";
  assert.throws(
    () => parseSidecar(text),
    (error: unknown) => {
      assert.ok(error instanceof SidecarError, String(error));
      assert.match(error.message, message);
      assert.ok(error.message.length < 1500, `The message has ${error.message.length} characters.`);
      found = error.message;
      return true;
    },
  );
  return found;
}

const refuse = (value: unknown, message: RegExp) => assertRefused(JSON.stringify(value), message);

const docs = (name: string) => readFile(new URL(`../../docs/${name}`, import.meta.url), "utf8");

test("the example in the spec is a valid sidecar", async () => {
  const example = /```json\n(\{\n {2}"format"[\s\S]*?)```/.exec(
    await docs("specs/satchel.md"),
  )?.[1];
  assert.ok(example);
  const sidecar = parseSidecar(example);
  assert.equal(sidecar.pack.license?.terms?.commercial_use?.value, "yes");
  assert.deepEqual(sidecar.assets?.[0]?.files, ["PNG/oak.png"]);
});

test("the published JSON Schema is the one the code uses", async () => {
  assert.deepEqual(
    JSON.parse(await docs("sidecar.schema.json")),
    sidecarJsonSchema(),
    "Run `npm run sidecar-schema`.",
  );
});

test("only the format, version, archive name and pack name are required", () => {
  const { assets: _, ...smallest } = sidecarJson();
  assert.equal(parse(smallest).pack.name, "Forest Tiles");
  for (const [field, broken] of [
    ["format", { ...smallest, format: undefined }],
    ["version", { ...smallest, version: 2 }],
    ["archive.name", { ...smallest, archive: {} }],
    ["pack.name", { ...smallest, pack: {} }],
  ] as const) {
    refuse(broken, new RegExp(`^The sidecar is not valid\\. ${field.replace(".", "\\.")} → `));
  }
});

test("every field that the spec names is accepted", () => {
  const license = {
    slug: "example-license",
    name: "Example License",
    url: "https://example.com/license",
    state: "confirmed",
    terms: { engine_restricted: { value: "yes", note: "One engine.", source_quote: "Only." } },
  };
  const provenance = { source: "human", actor: "owner", confidence: 1, accepted: true };
  const sidecar = parse(
    sidecarJson(
      {
        description: null,
        vendor: "Example Studio",
        collection: "Tilesets",
        source_url: "http://example.com/a",
        version: "1.2",
        status: "reviewed",
        tags: ["forest"],
        license,
        entitlement: {
          store: "Example Store",
          account: "me",
          order_ref: "A-1",
          purchased_at: "2026-01-02",
          seats: 1,
          receipt: "r.pdf",
          notes: "None.",
        },
      },
      [
        {
          name: "Oak",
          kind: "sprite",
          description: "A tree.",
          style: "pixel art",
          status: "ignored",
          tags: ["tree"],
          files: ["a.png", "b.png"],
          primary_file: "b.png",
          standalone: true,
          license,
          provenance,
        },
      ],
      { provenance, archive: { name: "x.zip", sha256: "a".repeat(64) } },
    ),
  );
  assert.equal(sidecar.assets?.[0]?.provenance?.accepted, true);
});

test("AC-S7 an invalid sidecar names the field and the reason", () => {
  const asset = (value: object) => sidecarJson({}, [{ files: ["a.png"], ...value }]);
  refuse(asset({ kind: "castle" }), /assets\[0\]\.kind → .*"sprite"/);
  refuse(asset({ status: "staged" }), /assets\[0\]\.status → /);
  refuse(asset({ files: [] }), /assets\[0\]\.files → /);
  refuse(asset({ primary_file: "c.png" }), /assets\[0\]\.primary_file → .*files/);
  refuse(asset({ provenance: { source: "robot", actor: "x" } }), /provenance\.source → /);
  refuse(asset({ provenance: { source: "agent", actor: "x", confidence: 2 } }), /confidence → /);
  refuse(sidecarJson({ name: "  " }), /pack\.name → /);
  refuse(sidecarJson({ license: { name: "x", terms: { resale: { value: "no" } } } }), /"resale"/);
  refuse(sidecarJson({ license: { name: "x", slug: "../x" } }), /pack\.license\.slug → /);
  refuse(sidecarJson({}, [], { extra: 1 }), /Unknown field "extra"/);
  refuse([], /not valid/);
  assertRefused("{", /not valid JSON/);
  assertRefused("", /not valid JSON/);
});

test("only http and https addresses are accepted", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://example.com",
    "http:example.com",
    "https://",
    "https://exa\nmple.com",
    "https://example.com/\u001b[31m",
  ]) {
    refuse(sidecarJson({ source_url: url }), /pack\.source_url → .*http/);
    refuse(sidecarJson({ license: { name: "x", url } }), /pack\.license\.url → .*http/);
  }
});

test("a hostile key is refused and changes no prototype", () => {
  for (const key of ["__proto__", "constructor", "toString"]) {
    const bad = `{"${key}": {"polluted": true}}`;
    assertRefused(bad, new RegExp(`Unknown field "${key}"`));
    const inTerms = JSON.stringify(sidecarJson({ license: { name: "x", terms: 0 } }));
    assertRefused(inTerms.replace('"terms":0', `"terms":${bad}`), new RegExp(key));
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("every string and list has a limit, and a refusal stays short and cheap", () => {
  const long = "x".repeat(50_000);
  const asset = (value: object) => sidecarJson({}, [{ files: ["a.png"], ...value }]);
  refuse(sidecarJson({ name: long }), /pack\.name → /);
  refuse(sidecarJson({ description: long }), /pack\.description → /);
  refuse(sidecarJson({ tags: [long] }), /pack\.tags\[0\] → /);
  refuse(sidecarJson({ source_url: `https://example.com/${long}` }), /pack\.source_url → /);
  refuse(asset({ files: [long] }), /assets\[0\]\.files\[0\] → /);
  refuse(asset({ tags: Array(1000).fill("x") }), /assets\[0\]\.tags → /);
  refuse(sidecarJson({}, [], { [long]: 1 }), /Unknown field "x+…"/);
  refuse(sidecarJson({}, Array(200_000).fill(0)), /assets → /);
  const everyEntryBad = sidecarJson(
    {},
    Array.from({ length: 1000 }, () => ({ files: Array(1000).fill(0) })),
  );
  refuse(everyEntryBad, /^The sidecar is not valid\. assets → .*paths/);
  const copies = Array(600_000).fill(0);
  refuse(
    sidecarJson({ license: { name: "Example License", copies } }),
    /^The sidecar is not valid\. pack → .*license texts/,
  );
  refuse(
    sidecarJson({}, Array(50).fill({ files: ["a"], kind: "x" })),
    /There are 45 more problems/,
  );
});

test("a sidecar can name only so many licenses, because each one becomes a record", () => {
  const assets = (count: number) =>
    Array.from({ length: 500 }, (_, n) => ({
      files: [`${n}.png`],
      license: { name: `許諾 ${"あ".repeat(n % count)}` },
    }));
  assert.equal(parse(sidecarJson({}, assets(100))).assets?.length, 500);
  assert.throws(() => parse(sidecarJson({}, assets(101))), /assets → .*100.*licenses/);
});

test("a sidecar for a pack of 8,500 described assets is accepted", () => {
  const assets = Array.from({ length: 8500 }, (_, n) => ({
    name: `Item ${n}`,
    description: "A long description of one item. ".repeat(20),
    tags: ["one", "two", "three"],
    files: [`Wrapper/PNG/set ${n % 50}/item ${n}.png`],
  }));
  assert.equal(parse(sidecarJson({}, assets)).assets?.length, 8500);
});

test("AC-S13 control characters are taken out of text, and only longer text keeps its lines", () => {
  const dirty = "\u0000 One\u001b[31m\r\ntwo\tthree\u0085four\u2028five\u007f ";
  const line = "One[31m two three four five";
  const prose = "One[31m\r\ntwo\tthreefour\u2028five";
  const license = {
    name: dirty,
    terms: { modification: { value: "yes", note: dirty, source_quote: dirty } },
  };
  const entitlement = { store: dirty, order_ref: dirty, receipt: dirty, notes: dirty };
  const provenance = { source: "agent", actor: dirty };
  const {
    pack,
    assets,
    provenance: from,
  } = parse(
    sidecarJson(
      { name: dirty, description: dirty, vendor: dirty, tags: [dirty], license, entitlement },
      [{ files: ["a.png"], name: dirty, description: dirty, style: dirty, tags: [dirty] }],
      { provenance },
    ),
  );
  const asset = assets?.[0];
  assert.deepEqual(
    [pack.name, pack.vendor, pack.tags?.[0], pack.license?.name, pack.entitlement?.store],
    Array(5).fill(line),
  );
  assert.deepEqual(
    [pack.entitlement?.order_ref, pack.entitlement?.receipt, from?.actor, asset?.name],
    Array(4).fill(line),
  );
  assert.deepEqual([asset?.style, asset?.tags?.[0]], [line, line]);
  const term = pack.license?.terms?.modification;
  assert.deepEqual(
    [pack.description, asset?.description, term?.note, term?.source_quote, pack.entitlement?.notes],
    Array(5).fill(prose),
  );
  refuse(sidecarJson({ name: "\u0007\n" }), /pack\.name → /);
});

test("text is trimmed and made well formed, but file paths are left as they are", () => {
  const sidecar = parse(
    sidecarJson({ name: " Forest \ud800 " }, [{ name: " Oak ", files: [" oak.png"] }]),
  );
  assert.equal(sidecar.pack.name, "Forest \ufffd");
  assert.equal(sidecar.assets?.[0]?.name, "Oak");
  assert.deepEqual(sidecar.assets?.[0]?.files, [" oak.png"]);
});

test("what only an export writes is accepted", () => {
  const origin = { source: "human", actor: "owner", set_at: "2026-01-02T03:04:05.678Z" };
  const details = { name: "Example License", slug: "example-license" };
  const sidecar = sidecarJson(
    {
      field_provenance: { name: 0, description: 0, tags: 0, status: null },
      tags: ["tree"],
      tag_sources: [{ tag: "tree", source: "agent", confidence: 0.5 }],
      license: { ...details, state: "confirmed", confirmed_copy: 1 },
      entitlement: { store: "Example Store", license: details },
    },
    [
      {
        files: ["a.png", "b.png"],
        grouped_by: "human",
        frames: [0, null],
        forms: [null, "shadow"],
        field_provenance: { kind: 1 },
      },
    ],
    {
      complete: true,
      origins: [
        origin,
        { source: "agent", actor: "x", evidence: "Page 1", accepted: true, accepted_at: SET_AT },
      ],
      licenses: [
        {
          ...details,
          version: "2",
          publisher: "Example Studio",
          spdx_id: "LicenseRef-Example",
          credit_text: "By Example Studio.",
          copies: [
            { text: "Terms.", source: "person", media_type: "text/html", taken_by: "human:owner" },
            { sha256: "a".repeat(64), media_type: "application/pdf", file: "license.pdf" },
          ],
        },
      ],
    },
  );
  assert.deepEqual(parse(sidecar), sidecar);
});

const SET_AT = "2026-01-02T03:04:05.678Z";

test("AC-S7 a number in a sidecar that stands for nothing is refused with its field", () => {
  const origins = [{ source: "agent", actor: "x" }];
  const files = ["a.png"];
  refuse(sidecarJson({ field_provenance: { name: 1 } }, [], { origins }), /pack\.field_provenance/);
  refuse(sidecarJson({ field_provenance: { name: 0 } }), /pack\.field_provenance/);
  refuse(
    sidecarJson({}, [{ files }, { files, field_provenance: { name: 7 } }], { origins }),
    /assets\[1\]\.field_provenance/,
  );
  refuse(sidecarJson({ field_provenance: { size: 0 } }, [], { origins }), /Unknown field "size"/);
  const license = { name: "Example License", copies: [{ text: "Terms." }] };
  refuse(sidecarJson({ license: { ...license, confirmed_copy: 1 } }), /pack\.license/);
  const named = { name: "Example License", confirmed_copy: 1 };
  refuse(
    sidecarJson({}, [{ files, license: named }], { licenses: [license] }),
    /assets\[0\]\.license/,
  );
  refuse(sidecarJson({}, [{ files, frames: [0, 1] }]), /assets\[0\]\.frames/);
  refuse(sidecarJson({}, [{ files, forms: [] }]), /assets\[0\]\.forms/);
  refuse(sidecarJson({ license: { name: "X", copies: [{ source: "person" }] } }), /copies\[0\]/);
});

test("the list of licenses has the same limit as the licenses of the assets and the pack", () => {
  const licenses = (count: number) =>
    sidecarJson({}, [], { licenses: Array.from({ length: count }, (_, n) => ({ name: `L${n}` })) });
  assert.equal(parse(licenses(101)).licenses?.length, 101);
  refuse(licenses(102), /licenses → /);
});
