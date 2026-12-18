import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSidecar } from "../../src/sidecar/schema.ts";
import { capUntrustedClaims } from "../../src/sidecar/trust.ts";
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
