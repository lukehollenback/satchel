// Makes a large library of random packs for measuring (AC-Q4, AC-U1). It writes through the query
// layer, so the database is what imports would leave, but no file is on the disk.
//
// node scripts/make-synthetic-library.ts <new folder> [assets] [packs]
//
// The folder then works as a library → LIBRARY_ROOT=<folder>/library DATA_DIR=<folder>/data.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { type Context, IMPORTER } from "../src/context.ts";
import { createContext, inTransaction, openDatabase } from "../src/db/database.ts";
import { insertPackContents, type NewAsset, type NewFile } from "../src/query/assets.ts";
import { ensureLicense, type LicenseState, setPackLicense } from "../src/query/licenses.ts";
import { assignPackGroup } from "../src/query/pack-groups.ts";
import { createStagedPack, refreshPackStatus, tryReserveRootPath } from "../src/query/packs.ts";
import { listPackAssets } from "../src/query/regroup.ts";
import { refreshPackSearch } from "../src/query/search-index.ts";
import { replaceTags } from "../src/query/tags.ts";
import { pick, seededRandom } from "../test/support/generated-packs.ts";

const SEED = 20_261_218;
const LARGE_PACKS = [50_000, 8_500];
const FRAMES = 8;
const TAGS_PER_ASSET = 3;
const WORDS_PER_DESCRIPTION = 12;
const SYLLABLES = "ba ce di fo gu ha ke li mo nu pa re si to vu wa ye zi dra gor lum nek".split(
  " ",
);
const IMAGE_KINDS = ["icon", "icon", "sprite", "sprite", "tileset", "ui", "background"];
const STATES: readonly LicenseState[] = ["unknown", "proposed", "confirmed"];

const random = seededRandom(SEED);
const randomInt = (below: number): number => Math.floor(random() * below);

const WORDS = Array.from({ length: 8000 }, () =>
  Array.from({ length: 2 + randomInt(2) }, () => pick(random, SYLLABLES)).join(""),
);

/** A few words are in many names and most words in few, as in real text. */
function word(): string {
  return WORDS[Math.floor(WORDS.length * random() ** 4)] as string;
}

/** The vocabulary of tags is small, and some of them are on many assets. */
const TAGS = WORDS.slice(0, 200);
const tag = (): string => TAGS[Math.floor(TAGS.length * random() ** 2)] as string;

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Sizes that add up to `assets`: the large ones first, then many small packs and a few big ones. */
function packSizes(assets: number, packs: number): readonly number[] {
  const large = LARGE_PACKS.filter((size) => size * 4 <= assets);
  const weights = Array.from({ length: packs - large.length }, () => random() ** 3 + 0.01);
  const weight = weights.reduce((sum, value) => sum + value, 0);
  const rest = assets - large.reduce((sum, size) => sum + size, 0);
  const small = weights.map((value) => Math.max(1, Math.floor((value / weight) * rest)));
  const missing = rest - small.reduce((sum, size) => sum + size, 0);
  return [...large, ...small.map((size, index) => size + (index === 0 ? Math.max(0, missing) : 0))];
}

function makeFile(path: string, side: number | null): NewFile {
  return {
    path,
    sha256: createHash("sha256").update(`${path}${random()}`).digest("hex"),
    size: 1000 + randomInt(100_000),
    mime: path.endsWith(".png") ? "image/png" : "application/octet-stream",
    width: side,
    height: side,
    durationMs: null,
    frameCount: null,
    references: [],
  };
}

/** One asset and its files: most are one image, others frames, an image with its source, or sound. */
function makeAsset(folder: string, number: number): { asset: NewAsset; files: NewFile[] } {
  const name = [word(), word()].map(capital);
  const base = `${folder}/${name.join("_")}_${number}`;
  const shape = random();
  const paths =
    shape < 0.1
      ? Array.from({ length: FRAMES }, (_, frame) => `${base}_0${frame}.png`)
      : shape < 0.2
        ? [`${base}.png`, `${base}.psd`]
        : [`${base}.${shape < 0.25 ? "wav" : "png"}`];
  const kind = shape < 0.1 ? "animation" : paths[0]?.endsWith("wav") ? "audio_sfx" : null;
  const side = pick(random, [16, 32, 64, 256, 512]);
  return {
    asset: {
      name: `${name.join(" ")} ${number}`,
      kind: kind ?? pick(random, IMAGE_KINDS),
      status: random() < 0.02 ? "ignored" : "imported",
      primary: paths[0] as string,
      members: paths.map((path, index) => ({
        path,
        frameIndex: kind === "animation" ? index : null,
        form: null,
      })),
    },
    files: paths.map((path) => makeFile(path, path.endsWith("png") ? side : null)),
  };
}

/** Descriptions come from sidecars and agents, so no function writes them in bulk. */
async function describeAssets({ db }: Context, packId: string): Promise<void> {
  const assets = await db.selectFrom("assets").select("id").where("pack_id", "=", packId).execute();
  for (const { id } of assets) {
    const description = Array.from({ length: WORDS_PER_DESCRIPTION }, word).join(" ");
    await db.updateTable("assets").set({ description }).where("id", "=", id).execute();
  }
}

async function addPack(
  ctx: Context,
  index: number,
  size: number,
  licenseIds: readonly string[],
): Promise<void> {
  await inTransaction(ctx, async (tx) => {
    const name = `${capital(word())} ${capital(word())} ${1 + randomInt(30)}`;
    const packId = await createStagedPack(tx, name, `synthetic-${index}`);
    await tryReserveRootPath(tx, packId, `packs/${index}`);
    const folders = Array.from({ length: 1 + randomInt(8) }, () =>
      Array.from({ length: 2 + randomInt(3) }, () => capital(word())).join("/"),
    );
    const made = Array.from({ length: size }, (_, number) =>
      makeAsset(pick(random, folders), number + 1),
    );
    await insertPackContents(
      tx,
      packId,
      made.map(({ asset }) => asset),
      made.flatMap(({ files }) => files),
    );
    await describeAssets(tx, packId);
    await assignPackGroup(tx, "collection", packId, `Collection ${index % 12}`);
    await assignPackGroup(tx, "vendor", packId, `Vendor ${index % 40}`);
    await replaceTags(tx, "pack", [
      { id: packId, tags: [tag(), tag()], source: "importer", confidence: null },
    ]);
    const assets = await listPackAssets(tx, packId);
    await replaceTags(
      tx,
      "asset",
      assets.map(({ id }) => ({
        id,
        tags: Array.from({ length: TAGS_PER_ASSET }, tag),
        source: "importer",
        confidence: null,
      })),
    );
    await setPackLicense(tx, packId, pick(random, licenseIds), pick(random, STATES));
    await refreshPackStatus(tx, packId);
    await refreshPackSearch(tx, packId);
  });
}

async function makeLibrary(root: string, assets: number, packs: number): Promise<void> {
  if (existsSync(root)) throw new Error(`"${root}" exists already. Name a new folder.`);
  await mkdir(join(root, "library", "downloads"), { recursive: true });
  await mkdir(join(root, "data"));
  const db = await openDatabase(join(root, "data", "satchel.sqlite"));
  try {
    const ctx = createContext(db, IMPORTER);
    const licenseIds: string[] = [];
    for (const name of ["MIT License", "CC0 1.0", "Synthetic Store License"]) {
      licenseIds.push((await ensureLicense(ctx, { name })).licenseId);
    }
    const sizes = packSizes(assets, packs);
    for (const [index, size] of sizes.entries()) {
      await addPack(ctx, index, size, licenseIds);
      if ((index + 1) % 200 === 0) console.log(`${index + 1} of ${sizes.length} packs`);
    }
  } finally {
    await db.destroy();
  }
}

const [folder, assets = "400000", packs = "1400"] = process.argv.slice(2);
if (folder === undefined) throw new Error("Name a new folder for the library.");
await makeLibrary(resolve(folder), Number(assets), Number(packs));
