import type { Context } from "../context.ts";
import { addressKey } from "../rules/evidence.ts";
import { inChunks } from "./chunks.ts";

/**
 * What the evidence of a pack says about one license (spec §7). Only `same` may be preselected for
 * a confirmation. `mentioned` means that just an address outside a license file leads to it.
 */
export type LicenseEvidence = "same" | "mentioned" | "different" | "none";

/** Room for a byte order mark and one line end in a license file that holds only an address. */
const MAX_BYTES_AROUND_ADDRESS = 5;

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

/** One piece for another license, or a license file that fits none, outweighs all the others. */
function judgePack(
  rows: readonly EvidenceRow[],
  licenseId: string,
  known: KnownLicenses,
): LicenseEvidence {
  /** The most bytes that a file can have and still hold nothing but the license's address. */
  const pointerSizes = new Map<string | null, number>();
  let evidence: LicenseEvidence = "none";
  for (const { url, fileId } of rows) {
    const owners = url === null ? undefined : known.byAddress.get(addressKey(url) ?? "");
    // Most addresses lead to a store or an author, and say nothing about a license.
    if (url === null || !owners) continue;
    if (!owners.has(licenseId)) return "different";
    evidence = "mentioned";
    if (hasWords(url, known.fragments.get(licenseId))) continue;
    const size = Buffer.byteLength(url) + MAX_BYTES_AROUND_ADDRESS;
    pointerSizes.set(fileId, Math.max(size, pointerSizes.get(fileId) ?? 0));
  }
  for (const { kind, fileId, sha256, size } of rows) {
    if (kind !== "license_file") continue;
    const owners = known.byContent.get(sha256 ?? "");
    // Any other text in the file can have terms of its own, even a short one (AC-L23).
    const pointerSize = pointerSizes.get(fileId);
    const isPointer = size !== null && pointerSize !== undefined && size <= pointerSize;
    if (!(owners ? owners.has(licenseId) : isPointer)) return "different";
    evidence = "same";
  }
  return evidence;
}

/** Whether an address has parts that lead nowhere else and can say something, such as `#no-ai`. */
function hasWords(url: string, ownFragment: string | undefined): boolean {
  const { username, password, hash } = new URL(url);
  return username !== "" || password !== "" || (hash !== "" && hash !== ownFragment);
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
