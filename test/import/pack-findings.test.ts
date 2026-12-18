import assert from "node:assert/strict";
import { test } from "node:test";

import { PackFindings } from "../../src/import/pack-findings.ts";
import type { ProbeResult } from "../../src/import/probe.ts";

function model(path: string, references: readonly string[], isCut = false): ProbeResult {
  return {
    file: {
      path,
      sha256: "",
      size: 1,
      mime: "model/gltf+json",
      width: null,
      height: null,
      durationMs: null,
      frameCount: null,
      references,
      urls: [],
      isAddressOnly: false,
    },
    warning: null,
    isCut: { urls: false, references: isCut },
  };
}

const TEXTURE_WARNING =
  "Some textures of models were not matched, because at most 10,000 are read for one model and 100,000 for one pack.";

test("AC-I24 a pack keeps at most 100,000 references of its models, with one warning", () => {
  const textures = Array.from({ length: 10_000 }, (_, n) => `${n}.png`);
  const findings = new PackFindings(textures);
  for (let n = 0; n < 10; n += 1) {
    assert.equal(findings.add(model(`${n}.gltf`, textures)).references.length, 10_000);
  }
  assert.deepEqual(findings.warnings(), []);
  assert.deepEqual(findings.add(model("a.gltf", textures)).references, []);
  assert.deepEqual(findings.add(model("b.gltf", textures)).references, []);
  assert.deepEqual(findings.warnings(), [TEXTURE_WARNING]);
});

test("AC-I24 only references to files of the pack count", () => {
  const findings = new PackFindings(["oak.png"]);
  const elsewhere = Array.from({ length: 100_000 }, (_, n) => `${n}.png`);
  findings.add(model("a.gltf", elsewhere));
  assert.deepEqual(findings.add(model("b.gltf", ["x.png", "oak.png"])).references, ["oak.png"]);
  assert.deepEqual(findings.warnings(), []);
});

test("AC-I24 a model that was cut gives the same warning", () => {
  const findings = new PackFindings([]);
  findings.add(model("a.gltf", [], true));
  assert.deepEqual(findings.warnings(), [TEXTURE_WARNING]);
});
