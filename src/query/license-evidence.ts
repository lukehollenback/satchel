import type { Context } from "../context.ts";
import { addressKey } from "../rules/evidence.ts";
import { inChunks } from "./chunks.ts";

/** What the evidence of a pack says about one license (spec §7). */
export type LicenseEvidence = "same" | "different" | "none";

/** A longer license file has terms of its own, and may name another license only in passing. */
const MAX_POINTER_BYTES = 1000;

/**
 * Compares the license files and addresses in each pack with what Satchel knows about this license
 * and the others. A pack that is not in the answer has no evidence.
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
      const pieces = judgePieces(rows, licenseId, known);
      if (pieces.length > 0) result.set(packId, pieces.every(Boolean) ? "same" : "different");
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
  readonly size: number | null;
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
      "files.sha256",
      "files.size",
    ])
    .where("license_evidence.pack_id", "in", packIds)
    .execute();
}

/** One answer for each piece of evidence in a pack: whether it belongs to the license. */
function judgePieces(
  rows: readonly EvidenceRow[],
  licenseId: string,
  known: KnownLicenses,
): readonly boolean[] {
  const pointers = new Set<string | null>();
  const pieces: boolean[] = [];
  for (const { url, fileId } of rows) {
    const owners = url === null ? undefined : known.byAddress.get(addressKey(url) ?? "");
    // Most addresses lead to a store or an author, and say nothing about a license.
    if (!owners) continue;
    pieces.push(owners.has(licenseId));
    if (owners.has(licenseId)) pointers.add(fileId);
  }
  for (const { kind, fileId, sha256, size } of rows) {
    if (kind !== "license_file") continue;
    const owners = known.byContent.get(sha256 ?? "");
    const isPointer = pointers.has(fileId) && (size ?? Infinity) <= MAX_POINTER_BYTES;
    pieces.push(owners ? owners.has(licenseId) : isPointer);
  }
  return pieces;
}

/** Which licenses have an address or a text. Several can, such as a license and its local copy. */
interface KnownLicenses {
  readonly byAddress: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byContent: ReadonlyMap<string, ReadonlySet<string>>;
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
