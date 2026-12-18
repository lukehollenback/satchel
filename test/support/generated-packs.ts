import { makePng } from "./media.ts";
import { sidecarJson } from "./sidecars.ts";

type Json = Record<string, unknown>;

/** Numbers from 0 up to 1 that are the same on every run (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

export function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

/** A word without digits, so no pack looks like a version of another one. */
export function wordFor(index: number): string {
  return `${index}`.replace(/\d/g, (digit) => "abcdefghij"[Number(digit)] ?? "");
}

/** Files that the rules group in each way they know: frames, versions of one image, and alone. */
export async function generatedPack(word: string): Promise<Record<string, string | Buffer>> {
  const image = await makePng(8, 8);
  const frames = [0, 1, 2, 3, 4].map((n) => `${word}/Walk_0${n}.png`);
  const versions = ["shadow", "without_shadow"].flatMap((folder) =>
    [1, 2].map((n) => `icons-${word}/${folder}/${n}.png`),
  );
  const loose = ["a", "b", "c", "d"].map((name) => `${name}-${word}.dat`);
  return Object.fromEntries([
    ...[...frames, ...versions].map((path) => [path, image]),
    ...[...loose, `${word}/readme.txt`].map((path) => [path, path]),
  ]);
}

/** Random groups, standalone files and descriptions, which may overlap. */
export function generatedSidecar(
  random: () => number,
  paths: readonly string[],
  licenses: readonly string[] = [],
): Json {
  const license = (chance: number): Json =>
    licenses.length > 0 && random() < chance ? { license: { name: pick(random, licenses) } } : {};
  const entries = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, index) => {
    const size = 1 + Math.floor(random() * 4);
    const files = [...new Set(Array.from({ length: size }, () => pick(random, paths)))];
    return {
      files,
      ...(random() < 0.6 && { name: `Entry ${index}` }),
      ...(random() < 0.3 && { standalone: true }),
      ...(random() < 0.3 && { kind: "animation" }),
      ...(random() < 0.3 && { status: pick(random, ["imported", "analyzed", "ignored"]) }),
      ...(random() < 0.3 && { tags: ["tagged"] }),
      ...license(0.4),
    };
  });
  return sidecarJson({ ...(random() < 0.4 && { status: "analyzed" }), ...license(0.4) }, entries);
}
