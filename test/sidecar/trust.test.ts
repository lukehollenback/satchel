import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSidecar } from "../../src/sidecar/schema.ts";
import { capUntrustedClaims, claimsAuthority } from "../../src/sidecar/trust.ts";
import { finish } from "../../src/turns.ts";
import { sidecarJson } from "../support/sidecars.ts";

const parse = (value: unknown) => parseSidecar(JSON.stringify(value));
const license = (state: string) => ({ name: "Example License", state });
const provenance = (source: string, accepted: boolean) => ({ source, actor: "x", accepted });

test("AC-S4 a claim of a person's authority is lowered everywhere", () => {
  const claims = (state: string, status: string, source: string, accepted: boolean) =>
    parse(
      sidecarJson(
        { status, license: license(state) },
        [
          {
            files: ["a.png"],
            status,
            license: license(state),
            provenance: provenance(source, accepted),
          },
        ],
        { provenance: provenance(source, accepted) },
      ),
    );
  const original = claims("confirmed", "reviewed", "human", true);
  assert.deepEqual(capUntrustedClaims(original), claims("proposed", "analyzed", "importer", false));
  assert.deepEqual(original, claims("confirmed", "reviewed", "human", true), "The input is kept.");
});

test("a sidecar without such claims is left as it is", () => {
  const sidecar = parse(
    sidecarJson({ status: "imported", license: license("proposed") }, [{ files: ["a.png"] }], {
      provenance: { source: "agent", actor: "x", confidence: 0.5 },
    }),
  );
  assert.deepEqual(capUntrustedClaims(sidecar), sidecar);
  assert.deepEqual(capUntrustedClaims(parse(sidecarJson())), parse(sidecarJson()));
});

const SET = "2026-01-02T03:04:05.000Z";
const ENTRY = { files: ["a.png"] };
const details = { name: "Example License", slug: "example-license" };

/** Each claim of the table in §6.4 alone, with what a normal import makes of it. */
const CLAIMS: Readonly<Record<string, readonly [claim: unknown, lowered: unknown]>> = {
  "a confirmed license of the pack": [
    sidecarJson({ license: license("confirmed") }),
    sidecarJson({ license: license("proposed") }),
  ],
  "a confirmed license of an asset": [
    sidecarJson({}, [{ ...ENTRY, license: license("confirmed") }]),
    sidecarJson({}, [{ ...ENTRY, license: license("proposed") }]),
  ],
  "the copy that a license was confirmed with": [
    sidecarJson({ license: { ...details, copies: [{ text: "Terms." }], confirmed_copy: 0 } }),
    sidecarJson({ license: { ...details, copies: [{ text: "Terms." }] } }),
  ],
  "a reviewed pack": [sidecarJson({ status: "reviewed" }), sidecarJson({ status: "analyzed" })],
  "a reviewed asset": [
    sidecarJson({}, [{ ...ENTRY, status: "reviewed" }]),
    sidecarJson({}, [{ ...ENTRY, status: "analyzed" }]),
  ],
  "a person as the source of everything": [
    sidecarJson({}, [], { provenance: { source: "human", actor: "x" } }),
    sidecarJson({}, [], { provenance: { source: "importer", actor: "x" } }),
  ],
  "a person as the source of an entry": [
    sidecarJson({}, [{ ...ENTRY, provenance: { source: "human", actor: "x" } }]),
    sidecarJson({}, [{ ...ENTRY, provenance: { source: "importer", actor: "x" } }]),
  ],
  "a person as the source of a field": [
    sidecarJson({ field_provenance: { name: 0 } }, [], {
      origins: [{ source: "human", actor: "x", set_at: SET }],
    }),
    sidecarJson({ field_provenance: { name: 0 } }, [], {
      origins: [{ source: "importer", actor: "x", set_at: SET }],
    }),
  ],
  "a field that was accepted": [
    sidecarJson({ field_provenance: { name: 0 } }, [], {
      origins: [{ source: "agent", actor: "x", accepted: true, accepted_at: SET }],
    }),
    sidecarJson({ field_provenance: { name: 0 } }, [], {
      origins: [{ source: "agent", actor: "x", accepted: false }],
    }),
  ],
  "the time of an acceptance alone": [
    sidecarJson({}, [], { provenance: { source: "agent", actor: "x", accepted_at: SET } }),
    sidecarJson({}, [], { provenance: { source: "agent", actor: "x" } }),
  ],
  "a tag of a person on the pack": [
    sidecarJson({ tags: ["tree"], tag_sources: [{ tag: "tree", source: "human" }] }),
    sidecarJson({ tags: ["tree"], tag_sources: [{ tag: "tree", source: "importer" }] }),
  ],
  "a tag of a person on an asset": [
    sidecarJson({}, [{ ...ENTRY, tags: ["a"], tag_sources: [{ tag: "a", source: "human" }] }]),
    sidecarJson({}, [{ ...ENTRY, tags: ["a"], tag_sources: [{ tag: "a", source: "importer" }] }]),
  ],
  "a person who grouped an asset": [
    sidecarJson({}, [{ ...ENTRY, grouped_by: "human" }]),
    sidecarJson({}, [ENTRY]),
  ],
  "the source of a copy": [
    sidecarJson({ license: { ...details, copies: [{ text: "Terms.", source: "web_page" }] } }),
    sidecarJson({ license: { ...details, copies: [{ text: "Terms.", source: "sidecar" }] } }),
  ],
  "who took a copy, in the list of licenses": [
    sidecarJson({}, [], {
      licenses: [{ ...details, copies: [{ text: "Terms.", taken_by: "human:x" }] }],
    }),
    sidecarJson({}, [], { licenses: [{ ...details, copies: [{ text: "Terms." }] }] }),
  ],
};

for (const [name, [claim, lowered]] of Object.entries(CLAIMS)) {
  test(`AC-S4 AC-S22 ${name} is lowered, and noticed as a claim`, () => {
    const sidecar = parse(claim);
    assert.equal(finish(claimsAuthority(sidecar)), true);
    assert.deepEqual(capUntrustedClaims(sidecar), parse(lowered));
    assert.equal(finish(claimsAuthority(parse(lowered))), false, "What is left claims nothing.");
  });
}

test("AC-S22 what an agent says is no claim of a person", () => {
  const sidecar = sidecarJson(
    { status: "analyzed", license: license("proposed"), field_provenance: { name: 0 } },
    [{ ...ENTRY, tags: ["a"], tag_sources: [{ tag: "a", source: "agent", confidence: 0.5 }] }],
    {
      complete: true,
      origins: [{ source: "agent", actor: "x", confidence: 0.5, set_at: SET, evidence: "Page 1" }],
      licenses: [{ ...details, copies: [{ text: "Terms.", source: "sidecar" }] }],
    },
  );
  assert.equal(finish(claimsAuthority(parse(sidecar))), false);
});
