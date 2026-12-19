import { createHash } from "node:crypto";
import { z } from "zod";

import type {
  AssetRecord,
  LicenseChoice,
  LicenseRecord,
  PackRecord,
} from "../query/pack-record.ts";
import { revisionOf } from "../query/revision.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import { inTurns, type Steps } from "../turns.ts";
import type { Restored } from "./restore.ts";

/** Enough to notice any change, and short, because a pack can have a hundred licenses. */
const DIGITS = 24;

const shownSchema = z.strictObject({
  /** The pack without the states of its licenses. */
  pack: z.string(),
  /** Where the pack has each license in which state, now and once nobody confirms it any more. */
  states: z.record(z.string(), z.tuple([z.string(), z.string()])),
  /** The licenses that would change, what they were like, and where else they are. */
  licenses: z.record(z.string(), z.string()),
  /** The licenses whose copies would change, and what those were like. */
  copies: z.record(z.string(), z.string()),
  /** The terms that would not hold any more for the pack or an asset. */
  lost: z.string(),
  /** What the sidecar says in vain. */
  unused: z.string(),
});

/**
 * Stands for everything that a restore found and would have changed (spec §6.4). It is made of what
 * the restore itself read, so it cannot miss what the restore looks at. `together` are packs that
 * are restored in between, so where they have a license is no news (AC-S30).
 */
export async function revisionOfRestore(
  restored: Restored,
  together: readonly string[] = [],
): Promise<string> {
  return JSON.stringify(await inTurns(describe(restored, together)));
}

/**
 * Says whether a restore found what was shown to the person. The restore of another pack can have
 * changed a license meanwhile to just what this sidecar asks for, and taken the confirmation of the
 * old terms from this pack. Both are as the person wanted them (AC-S30).
 */
export async function isAsShown(
  revision: string,
  restored: Restored,
  together: readonly string[] = [],
): Promise<boolean> {
  let shown: z.infer<typeof shownSchema>;
  try {
    shown = shownSchema.parse(JSON.parse(revision));
  } catch {
    return false;
  }
  const found = await inTurns(describe(restored, together));
  /** What another restore did already is not to do any more, and needs no look. */
  const isSame = (key: "licenses" | "copies"): boolean =>
    Object.entries(found[key]).every(([id, hash]) => shown[key][id] === hash);
  const ids = Object.keys(shown.states);
  return (
    found.pack === shown.pack &&
    ids.length === Object.keys(found.states).length &&
    ids.every((id) => {
      const now = found.states[id]?.[0];
      return now !== undefined && shown.states[id]?.some((state) => state === now);
    }) &&
    found.lost === shown.lost &&
    found.unused === shown.unused &&
    isSame("licenses") &&
    isSame("copies")
  );
}

function* describe(
  {
    before,
    licenses,
    changedLicenses,
    copiedLicenses,
    lostLicenses,
    unused,
    isOtherArchive,
  }: Restored,
  together: readonly string[],
): Steps<z.infer<typeof shownSchema>> {
  const termsOf = (license: LicenseRecord | undefined) =>
    LICENSE_TERMS.map(({ key }) => license?.terms.get(key) ?? null);
  return {
    pack: yield* hashPack(before),
    states: hashStates(before),
    licenses: Object.fromEntries(
      [...changedLicenses].map(([id, { holders }]) => {
        const license = licenses.get(id);
        const { copies: _, terms: __, ...details } = license ?? {};
        const others = holders.filter((holder) => !together.includes(holder.packId));
        return [id, hash([details, termsOf(license), others])];
      }),
    ),
    copies: Object.fromEntries(
      [...copiedLicenses].map((id) => [
        id,
        // The sha256 stands for the text.
        hash(licenses.get(id)?.copies.map(({ text: _, ...copy }) => copy)),
      ]),
    ),
    lost: hash(lostLicenses.map((license) => [license.id, termsOf(license)])),
    unused: hash([unused, isOtherArchive]),
  };
}

const hash = (content: unknown): string => revisionOf(content).slice(0, DIGITS);

function* hashPack(pack: PackRecord): Steps<string> {
  const sum = createHash("sha256");
  const add = (entity: PackRecord | AssetRecord, ...own: unknown[]): void => {
    const { id, values, tags, license, provenance } = entity;
    const records = [...provenance].sort(([a], [b]) => (a < b ? -1 : 1));
    sum.update(JSON.stringify([id, values, tags, license?.id ?? null, records, ...own]));
  };
  add(pack, pack.entitlement);
  // One by one, because there can be a hundred thousand.
  for (const asset of pack.assets) {
    add(asset, asset.isGroupedByPerson, asset.primaryPath, asset.files);
    yield;
  }
  return sum.digest("hex").slice(0, DIGITS);
}

function hashStates(pack: PackRecord): Record<string, [string, string]> {
  const places = Map.groupBy(
    [pack, ...pack.assets].flatMap(({ id, license }): [string, LicenseChoice][] =>
      license ? [[id, license]] : [],
    ),
    ([, license]) => license.id,
  );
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
