import type { Context } from "../context.ts";
import { readFormerNames } from "../query/former-names.ts";
import { PACK_GROUP_TABLES, type PackGroupKind } from "../query/pack-groups.ts";
import { foldName } from "../rules/words.ts";
import { mapInSteps, type Steps } from "../turns.ts";
import { type Described, provenanceOf } from "./references.ts";
import type { Sidecar, SidecarAsset } from "./schema.ts";

/** The present name of something, null for a tag that is gone, or undefined for any other name. */
type Meaning = (name: string) => string | null | undefined;

/**
 * The sidecar with the names that its collection, vendor and tags have now. A person can have
 * changed them since it was written, and whoever restores it did not type the old ones (spec §6.4, AC-S34). So
 * they are taken as an import takes them. Licenses are up to `LicenseRestore`.
 */
export async function findPresentNames(
  ctx: Context,
): Promise<(sidecar: Sidecar) => Steps<Sidecar>> {
  const tag = await readMeanings(ctx, "tag");
  const collection = await readMeanings(ctx, "collection");
  const vendor = await readMeanings(ctx, "vendor");
  return function* (sidecar) {
    const { pack } = sidecar;
    const presentCollection = pack.collection ? collection(pack.collection) : undefined;
    const presentVendor = pack.vendor ? vendor(pack.vendor) : undefined;
    return {
      ...sidecar,
      pack: {
        ...withPresentTags(sidecar, pack, tag),
        ...(presentCollection && { collection: presentCollection }),
        ...(presentVendor && { vendor: presentVendor }),
      },
      ...(sidecar.assets && {
        assets: yield* mapInSteps(sidecar.assets, (asset) => withPresentTags(sidecar, asset, tag)),
      }),
    };
  };
}

async function readMeanings(ctx: Context, entity: "tag" | PackGroupKind): Promise<Meaning> {
  const former = await readFormerNames(ctx, entity);
  if (former.size === 0) return () => undefined;
  const table = entity === "tag" ? "tags" : PACK_GROUP_TABLES[entity];
  const rows = await ctx.db.selectFrom(table).select(["id", "name"]).execute();
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return (name) => {
    const id = former.get(foldName(name));
    return typeof id === "string" ? names.get(id) : id;
  };
}

/**
 * When none of the tags is left, the sidecar says nothing about tags. Of several that are one tag
 * now, the one with the present name says who gave it, or else the one of a person.
 */
function withPresentTags<T extends Described & Pick<SidecarAsset, "tags" | "tag_sources">>(
  sidecar: Sidecar,
  described: T,
  meaningOf: Meaning,
): T {
  const { tags, tag_sources, field_provenance, ...rest } = described;
  if (!tags?.some((tag) => meaningOf(tag) !== undefined)) return described;
  const sources = new Map(tag_sources?.map((given) => [foldName(given.tag), given]));
  const writer = provenanceOf(sidecar, described, "tags")?.source;
  const present = new Map<string, { name: string; from: string; rank: number }>();
  for (const from of tags) {
    const meaning = meaningOf(from);
    const name = meaning === undefined ? from : meaning;
    if (name === null) continue;
    const isOfPerson = (sources.get(foldName(from))?.source ?? writer) === "human";
    const rank = meaning === undefined ? 0 : isOfPerson ? 1 : 2;
    const other = present.get(foldName(name));
    if (!other || rank < other.rank) present.set(foldName(name), { name, from, rank });
  }
  const { tags: _, ...others } = field_provenance ?? {};
  const kept = [...present.values()];
  if (kept.length === 0) return { ...rest, field_provenance: others } as T;
  return {
    ...rest,
    ...(field_provenance && { field_provenance }),
    tags: kept.map(({ name }) => name),
    tag_sources: kept.flatMap(({ name, from }) => {
      const given = sources.get(foldName(from));
      return given ? [{ ...given, tag: name }] : [];
    }),
  } as T;
}
