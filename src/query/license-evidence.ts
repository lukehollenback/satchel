import type { Context } from "../context.ts";
import { addressKey, hasHiddenWords } from "../rules/evidence.ts";
import { inChunks } from "./chunks.ts";

/**
 * What the evidence of a pack says about one license (spec §7). Only `same` may be preselected for
 * a confirmation. `mentioned` means that just an address outside a license file leads to it.
 */
export type LicenseEvidence = "same" | "mentioned" | "different" | "none";

/**
 * Compares the license files and addresses in each pack with what Satchel knows about this license
 * and the others. A pack that is not in the answer has none.
 */
export async function compareEvidence(
  ctx: Context,
  licenseId: string,
  packIds: readonly string[],
): Promise<ReadonlyMap<string, LicenseEvidence>> {
  const known = await loadKnownLicenses(ctx);
  const result = new Map<string, LicenseEvidence>();
  for (const chunk of inChunks(packIds)) {
    for (const [packId, rows] of Map.groupBy(await listEvidence(ctx, chunk), (row) => row.packId)) {
      result.set(packId, judgePack(rows, licenseId, known));
    }
  }
  return result;
}

interface EvidenceRow {
  readonly packId: string;
  readonly kind: string;
  readonly url: string | null;
  readonly fileId: string | null;
  readonly sha256: string | null;
  readonly isAddressOnly: number;
}

function listEvidence(ctx: Context, packIds: readonly string[]): Promise<EvidenceRow[]> {
  return ctx.db
    .selectFrom("license_evidence")
    .leftJoin("files", "files.id", "license_evidence.file_id")
    .select([
      "license_evidence.pack_id as packId",
      "license_evidence.kind",
      "license_evidence.url",
      "license_evidence.file_id as fileId",
      "license_evidence.is_address_only as isAddressOnly",
      "files.sha256",
    ])
    .where("license_evidence.pack_id", "in", packIds)
    .execute();
}

/** The license files of a pack as they were imported. */
export function listLicenseFiles(
  { db }: Context,
  packId: string,
): Promise<{ readonly path: string; readonly size: number; readonly sha256: string }[]> {
  return db
    .selectFrom("license_evidence")
    .innerJoin("files", "files.id", "license_evidence.file_id")
    .select(["files.rel_path as path", "files.size", "files.sha256"])
    .where("license_evidence.pack_id", "=", packId)
    .where("license_evidence.kind", "=", "license_file")
    .execute();
}

/** One piece for another license, or a license file that fits none, outweighs all the others. */
function judgePack(
  rows: readonly EvidenceRow[],
  licenseId: string,
  known: KnownLicenses,
): LicenseEvidence {
  /** The files that name the license's address, without words of their own inside it. */
  const namedIn = new Set<string | null>();
  let evidence: LicenseEvidence = "none";
  for (const { url, fileId } of rows) {
    const key = url === null ? null : addressKey(url);
    const owners = key === null ? undefined : known.byAddress.get(key);
    // Most addresses lead to a store or an author, and say nothing about a license.
    if (url === null || !owners) continue;
    if (!owners.has(licenseId)) return "different";
    evidence = "mentioned";
    if (!hasHiddenWords(url, known.fragments.get(licenseId))) namedIn.add(fileId);
  }
  for (const { kind, fileId, sha256, isAddressOnly } of rows) {
    if (kind !== "license_file") continue;
    const owners = known.byContent.get(sha256 ?? "");
    // Any other text in the file can have terms of its own, even a short one (AC-L23).
    const isPointer = isAddressOnly === 1 && namedIn.has(fileId);
    if (!(owners ? owners.has(licenseId) : isPointer)) return "different";
    evidence = "same";
  }
  return evidence;
}

/** Which licenses have an address or a text. Several can, such as a license and its local copy. */
interface KnownLicenses {
  readonly byAddress: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byContent: ReadonlyMap<string, ReadonlySet<string>>;
  /** The part after `#` in the own address of each license that has an address. */
  readonly fragments: ReadonlyMap<string, string>;
}

async function loadKnownLicenses({ db }: Context): Promise<KnownLicenses> {
  const licenses = await db.selectFrom("licenses").select(["id", "url"]).execute();
  const copies = await db
    .selectFrom("license_copies")
    .leftJoin("files", "files.id", "license_copies.file_id")
    .select([
      "license_copies.license_id as id",
      "license_copies.url",
      "license_copies.sha256",
      // The content of the file itself, whatever the copy made of it.
      "files.sha256 as fileSha256",
    ])
    .execute();
  return {
    byAddress: ownersBy(
      [...licenses, ...copies].map(({ id, url }) => [url === null ? null : addressKey(url), id]),
    ),
    byContent: ownersBy(
      copies.flatMap(({ id, sha256, fileSha256 }) => [
        [sha256, id],
        [fileSha256, id],
      ]),
    ),
    fragments: new Map(
      licenses.flatMap(({ id, url }) => (url === null ? [] : [[id, URL.parse(url)?.hash ?? ""]])),
    ),
  };
}

function ownersBy(
  pairs: readonly (readonly [string | null, string])[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const owners = new Map<string, Set<string>>();
  for (const [key, id] of pairs) {
    if (key === null) continue;
    const ids = owners.get(key);
    if (ids) ids.add(id);
    else owners.set(key, new Set([id]));
  }
  return owners;
}
