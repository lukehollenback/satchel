// Measures AC-A18: how long shelves take while a pack of many files is imported. It starts the real
// program on a library of its own in the temp folder, and asks from another process as a browser
// does. Run nothing else meanwhile.
//
//   node scripts/bench-serve.ts [files]
//
// The program needs the built pages, so run `npm run build` once before.

import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import sharp from "sharp";
import yazl from "yazl";

import { startServeProgram } from "./serve-program.ts";

const LIMIT_MS = 250;
const PAUSE_MS = 10;
/** A request starts this often, also while others wait, so one long block counts for all it holds up. */
const EVERY_MS = 20;
const BASE_PACKS = 30;
const files = Number(process.argv[2] ?? 20_000);

const root = await mkdtemp(join(tmpdir(), "satchel-bench-serve-"));
const downloads = join(root, "library", "downloads");
await mkdir(downloads, { recursive: true });
await mkdir(join(root, "data"));

const png = await sharp({
  create: { width: 16, height: 16, channels: 4, background: "#336699" },
})
  .png()
  .toBuffer();

/** Every file has other bytes, as in a real pack. Bytes after the end of a PNG change nothing. */
async function writePack(name: string, count: number): Promise<void> {
  const zip = new yazl.ZipFile();
  for (let n = 0; n < count; n += 1) {
    const bytes = Buffer.concat([png, Buffer.from(`${name} ${n}`)]);
    zip.addBuffer(bytes, `Folder ${n % 50}/Stone Wall ${n % 7} ${n}.png`, { compress: false });
  }
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(join(root, name)));
  await rename(join(root, name), join(downloads, name));
}

async function ask(url: string): Promise<{ readonly ms: number; readonly body: unknown }> {
  const began = performance.now();
  const response = await fetch(url);
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(body));
  return { ms: performance.now() - began, body };
}

const pause = () => new Promise((done) => setTimeout(done, PAUSE_MS));

for (let n = 0; n < BASE_PACKS; n += 1) await writePack(`base-${n}.zip`, 100);
const program = await startServeProgram(root);
try {
  const api = `${program.address}/api/v1`;
  const activity = async () =>
    (await ask(`${api}/activity`)).body as { running: unknown[]; imports: unknown[] };
  while ((await activity()).imports.length < BASE_PACKS) await pause();

  const imported = program.waitForLine(/^(Imported|Failed) → big\.zip/);
  await writePack("big.zip", files);
  while ((await activity()).running.length === 0) await pause();
  let result = "";
  imported.then((line) => {
    result = line;
  });
  const began = performance.now();
  const samples: { readonly at: number; readonly ms: number }[] = [];
  const asking: Promise<void>[] = [];
  const timer = setInterval(() => {
    const at = performance.now() - began;
    asking.push(ask(`${api}/shelves`).then(({ ms }) => void samples.push({ at, ms })));
  }, EVERY_MS);
  while (result === "") await pause();
  const seconds = ((performance.now() - began) / 1000).toFixed(1);
  clearInterval(timer);
  await Promise.all(asking);
  const sorted = samples.map((sample) => sample.ms).sort((a, b) => a - b);
  const percentile = (part: number): string =>
    (sorted[Math.ceil(sorted.length * part) - 1] ?? 0).toFixed(1);
  console.log(result);
  console.log(`Import ${seconds} s, ${sorted.length} requests.`);
  console.log(`p50 ${percentile(0.5)} ms, p95 ${percentile(0.95)} ms, max ${percentile(1)} ms.`);
  const slow = samples.filter((sample) => sample.ms > LIMIT_MS).length;
  console.log(`Over ${LIMIT_MS} ms → ${slow} requests.`);
  if (Number(percentile(0.95)) > LIMIT_MS) process.exitCode = 1;
} finally {
  await program.stop();
  await rm(root, { recursive: true, force: true });
}
