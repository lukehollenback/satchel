import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type ProbeResult, probeFile } from "../../src/import/probe.ts";
import { writeTree } from "../support/importing.ts";
import { makeGif, makeGlb, makePng, makeWav } from "../support/media.ts";

async function probe(
  path: string,
  data: string | Buffer,
  limits?: { readonly audioTimeoutMs: number },
): Promise<ProbeResult> {
  const root = await mkdtemp(join(tmpdir(), "satchel-probe-"));
  try {
    await writeTree(root, { [path]: data });
    return await probeFile(root, path, limits);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("an image gets its type, size and dimensions", async () => {
  const data = await makePng(12, 7);
  const { file, warning } = await probe("art/Oak.PNG", data);
  assert.equal(warning, null);
  assert.equal(file.path, "art/Oak.PNG");
  assert.equal(file.size, data.length);
  assert.deepEqual([file.mime, file.width, file.height], ["image/png", 12, 7]);
  assert.equal(file.frameCount, null);
  assert.match(file.sha256, /^[0-9a-f]{64}$/);
});

test("an animated image gets its frame count and the size of one frame", async () => {
  const { file } = await probe("spin.gif", await makeGif(3));
  assert.deepEqual([file.width, file.height, file.frameCount], [4, 4, 3]);
});

test("audio gets its duration", async () => {
  const { file } = await probe("beep.wav", makeWav(2));
  assert.deepEqual([file.mime, file.durationMs], ["audio/wav", 2000]);
});

test("an unknown type is cataloged as plain bytes, without a warning", async () => {
  const { file, warning } = await probe("data.xyz", "bytes");
  assert.deepEqual([file.mime, warning], ["application/octet-stream", null]);
});

test("AC-I21 each unreadable media file gives a warning that names it", async () => {
  const broken = ["a.png", "b.gif", "c.wav", "d.mp3", "e.ogg", "f.flac", "g.glb", "h.gltf"];
  for (const path of broken) {
    const { file, warning } = await probe(path, "this is plain text");
    assert.ok(warning?.includes(`"${path}"`), `${path} gave ${warning}`);
    assert.equal(file.size, 18);
  }
});

test("texture references are resolved against the model's folder and nothing else", async () => {
  const json = {
    images: [
      { uri: "../textures/Oak%20Bark.png" },
      { uri: "./leaf.png" },
      { uri: "data:image/png;base64,AAAA" },
      { uri: "https://example.com/remote.png" },
      { uri: "../../outside.png" },
      { uri: "/etc/hosts.png" },
      { uri: "bad%ZZname.png" },
      { bufferView: 1 },
    ],
  };
  const expected = ["textures/Oak Bark.png", "models/leaf.png", "models/bad%ZZname.png"];
  for (const [path, data] of [
    ["models/tree.gltf", JSON.stringify(json)],
    ["models/tree.glb", makeGlb(json)],
  ] as const) {
    const { file, warning } = await probe(path, data);
    assert.equal(warning, null);
    assert.deepEqual(file.references, expected, path);
  }
});

test("a model whose text is over 1 MiB is not read, and says so", async () => {
  const json = { images: [{ uri: "a.png" }], extras: "x".repeat(1024 * 1024) };
  for (const [path, data] of [
    ["big.gltf", JSON.stringify(json)],
    ["big.glb", makeGlb(json)],
  ] as const) {
    const { file, warning } = await probe(path, data);
    assert.deepEqual(file.references, []);
    assert.match(warning ?? "", /1 MiB/);
  }
});

test("AC-I17 addresses are read from text and shortcut files of any common encoding", async () => {
  const url = "https://example.com/license";
  const texts: Record<string, string | Buffer> = {
    "a.txt": `See ${url}.`,
    "b.url": `[InternetShortcut]\r\nURL=${url}\r\n`,
    "c.webloc": `<!DOCTYPE plist PUBLIC "x" "http://example.com/plist.dtd"><string>${url}</string>`,
    "d.html": `<!doctype html><a href="${url}">License</a>`,
    "e.rtf": `{\\field{\\*\\fldinst{HYPERLINK "${url}"}}}`,
    "f.txt": Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(url, "utf16le")]),
    "g.webloc": Buffer.concat([Buffer.from("bplist00"), Buffer.from(`${url}\x08\x0b`)]),
    "h.md": `[License](${url})`,
  };
  for (const [path, data] of Object.entries(texts)) {
    assert.deepEqual((await probe(path, data)).file.urls, [url], path);
  }
  assert.deepEqual((await probe("big.txt", url.padEnd(1024 * 1024 + 1))).file.urls, []);
  assert.deepEqual((await probe("data.bin", url)).file.urls, []);
  // Without an extension only a license file is read, and only when it is text.
  assert.deepEqual((await probe("Docs/LICENSE", `See ${url}`)).file.urls, [url]);
  assert.deepEqual((await probe("LICENSE", `${url} \0\x01`)).file.urls, []);
  assert.deepEqual((await probe("LICENSE", url.padEnd(1024 * 1024 + 1))).file.urls, []);
  assert.deepEqual((await probe("notes", url)).file.urls, []);
});

test("a model full of hostile texture references is read quickly", async () => {
  const climbing = `${"../".repeat(300_000)}a.png`;
  const uris = [climbing, "x".repeat(1025), "ok.png"];
  const { file } = await probe("a.gltf", JSON.stringify({ images: uris.map((uri) => ({ uri })) }));
  assert.deepEqual(file.references, ["ok.png"]);
});

test("AC-I24 at most 10,000 images of one model are read, and a cut is told", async () => {
  const model = (count: number) =>
    JSON.stringify({ images: Array.from({ length: count }, (_, n) => ({ uri: `${n}.png` })) });
  for (const [count, isCut] of [
    [10_000, false],
    [10_001, true],
  ] as const) {
    const { file, isCut: told } = await probe("b.gltf", model(count));
    assert.equal(file.references.length, 10_000);
    assert.deepEqual(told, { urls: false, references: isCut });
  }
});

test("AC-I24 at most 50 different addresses of one file are kept, and a cut is told", async () => {
  const text = (count: number) =>
    Array.from({ length: count * 2 }, (_, n) => `https://example.com/${n % count}`).join("\n");
  for (const [count, isCut] of [
    [50, false],
    [51, true],
  ] as const) {
    const { file, warning, isCut: told } = await probe("a.txt", text(count));
    assert.equal(file.urls.length, 50);
    assert.equal(file.urls.at(-1), "https://example.com/49");
    assert.deepEqual([told, warning], [{ urls: isCut, references: false }, null]);
  }
});

test("audio that takes too long to read is stopped with a warning", { timeout: 5000 }, async () => {
  // This much of this byte keeps the parser searching for many seconds.
  const hostile = Buffer.alloc(6 * 1024 * 1024, 0xff);
  const { file, warning } = await probe("noise.mp3", hostile, { audioTimeoutMs: 50 });
  assert.equal(file.durationMs, null);
  assert.equal(file.size, hostile.length);
  assert.match(warning ?? "", /"noise\.mp3".*too long/);
});

test("AC-I17 an address over 2,048 characters is not kept", async () => {
  const longest = `https://example.com/${"a".repeat(2028)}`;
  assert.equal(longest.length, 2048);
  const { file } = await probe("a.txt", `${longest} ${longest}b`);
  assert.deepEqual(file.urls, [longest]);
});
