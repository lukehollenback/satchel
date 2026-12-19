import { createHash } from "node:crypto";
import { z } from "zod";

import type { AssetRecord, LicenseChoice, PackRecord } from "../query/pack-record.ts";
import { revisionOf } from "../query/revision.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import type { Restored } from "./restore.ts";

/** Enough to notice any change, and short, because a pack can have a hundred licenses. */
const DIGITS = 24;

const shownSchema = z.strictObject({
  /** The pack without the states of its licenses. */
  pack: z.string(),
  /** Where the pack has each license in which state, now and once nobody confirms it any more. */
  states: z.record(z.string(), z.tuple([z.string(), z.string()])),
  /** The licenses that would change, and what they were like. */
  licenses: z.record(z.string(), z.string()),
});

/**
 * Stands for everything that a restore found and would have changed (spec §6.4). It is made of what
 * the restore itself read, so it cannot miss what the restore looks at.
 */
export function revisionOfRestore(restored: Restored): string {
  return JSON.stringify(describe(restored));
}

/**
 * Says whether a restore found what was shown to the person. The restore of another pack can have
 * changed a license meanwhile to just what this sidecar asks for, and taken the confirmation of the
 * old terms from this pack. Both are as the person wanted them (AC-S30).
 */
export function isAsShown(revision: string, restored: Restored): boolean {
  let shown: z.infer<typeof shownSchema>;
  try {
    shown = shownSchema.parse(JSON.parse(revision));
  } catch {
    return false;
  }
  const found = describe(restored);
  const ids = Object.keys(shown.states);
  return (
    found.pack === shown.pack &&
    ids.length === Object.keys(found.states).length &&
    ids.every((id) => {
      const now = found.states[id]?.[0];
      return now !== undefined && shown.states[id]?.some((state) => state === now);
    }) &&
    Object.entries(found.licenses).every(([id, license]) => shown.licenses[id] === license)
  );
}

function describe({ before, licenses, changedLicenses }: Restored): z.infer<typeof shownSchema> {
  return {
    pack: hashPack(before),
    states: hashStates(before),
    licenses: Object.fromEntries(
      [...changedLicenses].map(([id, { confirmedIn }]) => {
        const { copies: _, terms = new Map(), ...details } = licenses.get(id) ?? {};
        const listed = LICENSE_TERMS.map(({ key }) => terms.get(key) ?? null);
        return [id, revisionOf([details, listed, confirmedIn]).slice(0, DIGITS)];
      }),
    ),
  };
}

function hashPack(pack: PackRecord): string {
  const hash = createHash("sha256");
  const add = (entity: PackRecord | AssetRecord, ...own: unknown[]): void => {
    const { id, values, tags, license, provenance } = entity;
    const records = [...provenance].sort(([a], [b]) => (a < b ? -1 : 1));
    hash.update(JSON.stringify([id, values, tags, license?.id ?? null, records, ...own]));
  };
  add(pack, pack.entitlement);
  // One by one, because there can be a hundred thousand.
  for (const asset of pack.assets) {
    add(asset, asset.isGroupedByPerson, asset.primaryPath, asset.files);
  }
  return hash.digest("hex").slice(0, DIGITS);
}

function hashStates(pack: PackRecord): Record<string, [string, string]> {
  const places = Map.groupBy(
    [pack, ...pack.assets].flatMap(({ id, license }): [string, LicenseChoice][] =>
      license ? [[id, license]] : [],
    ),
    ([, license]) => license.id,
  );
  const hash = (content: unknown): string => revisionOf(content).slice(0, DIGITS);
  return Object.fromEntries(
    [...places].map(([licenseId, choices]) => [
      licenseId,
      [
        hash(choices.map(([id, { state, confirmedCopyId }]) => [id, state, confirmedCopyId])),
        hash(
          choices.map(([id, { state, confirmedCopyId }]) =>
            state === "confirmed" ? [id, "proposed", null] : [id, state, confirmedCopyId],
          ),
        ),
      ],
    ]),
  );
}
