import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import sharp from "sharp";

import { type RenderRequest, renderPreview } from "../../src/previews/render.ts";
import {
  makeGif,
  makeLyingPng,
  makePng,
  type Picture,
  pngFromPixels,
  readPicture,
} from "../support/media.ts";

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];

async function draw(
  recipe: RenderRequest["recipe"],
  files: readonly Buffer[],
  options: Partial<RenderRequest> = {},
): Promise<Picture> {
  return readPicture(
    await renderPreview({ recipe, files, size: 256, isPixelArt: false, ...options }, ""),
  );
}

const sizeOf = ({ width, height }: Picture) => [width, height];

const isNear = (actual: readonly number[], expected: readonly number[]): boolean =>
  actual.every((value, index) => Math.abs(value - (expected[index] ?? 0)) <= 6);

/** A picture of single pixels with many colors, some of them half transparent. */
async function pixelPicture(width: number, height: number) {
  const pixels = Buffer.alloc(width * height * 4);
  for (let n = 0; n < width * height; n += 1) {
    pixels.writeUInt32BE(((n * 2654435761) | 0x80) >>> 0, n * 4);
  }
  return { pixels, png: await pngFromPixels(width, height, pixels) };
}

test("an image is made smaller to fit, and never larger", async () => {
  const wide = await draw("image", [await makePng(1000, 500, "red")]);
  assert.deepEqual([wide.format, ...sizeOf(wide)], ["webp", 256, 128]);
  assert.ok(isNear(wide.at(128, 64), RED));
  assert.deepEqual(sizeOf(await draw("image", [await makePng(200, 100)])), [200, 100]);
  assert.deepEqual(sizeOf(await draw("image", [await makePng(3000, 2)])), [256, 1]);
  const large = { size: 1024 } as const;
  assert.deepEqual(sizeOf(await draw("image", [await makePng(2048, 1024)], large)), [1024, 512]);
});

test("a photo that is stored on its side is shown upright", async () => {
  const image = sharp(await makePng(400, 200, "red")).withMetadata({ orientation: 6 });
  assert.deepEqual(sizeOf(await draw("image", [await image.jpeg().toBuffer()])), [128, 256]);
});

test("AC-Q13 pixel art keeps hard edges, in whole steps and with its own colors", async () => {
  const { pixels, png } = await pixelPicture(24, 10);
  const shown = await draw("image", [png], { isPixelArt: true });
  assert.deepEqual(sizeOf(shown), [240, 100]);
  for (let y = 0; y < 100; y += 1) {
    for (let x = 0; x < 240; x += 1) {
      const start = (Math.floor(y / 10) * 24 + Math.floor(x / 10)) * 4;
      assert.deepEqual(shown.at(x, y), [...pixels.subarray(start, start + 4)], `${x},${y}`);
    }
  }
});

test("AC-Q13 pixel art that is reduced gets no new color", async () => {
  const { pixels, png } = await pixelPicture(700, 300);
  const own = new Set<string>();
  for (let at = 0; at < pixels.length; at += 4) own.add(pixels.toString("hex", at, at + 4));
  const shown = await draw("image", [png], { isPixelArt: true });
  assert.deepEqual(sizeOf(shown), [256, 110]);
  assert.deepEqual(
    [...shown.colors].filter((color) => !own.has(color)),
    [],
  );

  // WebP and JPEG have a quick way to shrink that mixes neighbours.
  const stripes = Buffer.alloc(1024 * 64 * 4, 255);
  for (let at = 0; at < stripes.length; at += 8) stripes.fill(0, at, at + 3);
  const webp = await sharp(stripes, { raw: { width: 1024, height: 64, channels: 4 } })
    .webp({ lossless: true })
    .toBuffer();
  const reduced = await draw("image", [webp], { isPixelArt: true });
  for (const color of reduced.colors) assert.ok(["000000ff", "ffffffff"].includes(color), color);
});

test("an SVG is drawn at the size that is needed", async () => {
  const svg = (side: number) =>
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 2" width="${side}" height="${side}">
        <rect width="1" height="2" fill="red"/></svg>`,
    );
  for (const side of [2, 24, 60_000]) {
    const shown = await draw("image", [svg(side)]);
    assert.deepEqual(sizeOf(shown), [256, 256], `${side}`);
    // The edge between the two halves is sharp, so it was not enlarged from a small picture.
    assert.ok(isNear(shown.at(120, 128), RED), `${side}: ${shown.at(120, 128)}`);
    assert.equal(shown.at(136, 128)[3], 0, `${side}`);
  }
});

test("an SVG with the name of a PNG is drawn as one, also among pixel art", async () => {
  // The name makes it pixel art, and only the content tells that it is none.
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">
      <rect width="8" height="16" fill="red"/><rect x="8" width="8" height="16" fill="blue"/></svg>`,
  );
  const isPixelArt = true;
  const still = await draw("image", [svg], { isPixelArt });
  const played = await draw("frames", [svg, await makePng(16, 16, "blue")], { isPixelArt });
  for (const shown of [still, played]) {
    assert.deepEqual(sizeOf(shown), [256, 256]);
    assert.deepEqual([shown.at(120, 250), shown.at(136, 250)], [RED, BLUE]);
  }
});

test("AC-Q11 an SVG that refers to other files or addresses reads none", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "satchel-svg-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const red = await makePng(20, 20, "red");
  const file = join(folder, "red.png");
  await writeFile(file, red);
  let requests = 0;
  const server = createServer((_, response) => {
    requests += 1;
    response.end(red);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/red.png`;
  const svg = (link: string) =>
    Buffer.from(`<?xml version="1.0"?>
      <!DOCTYPE svg [<!ENTITY other SYSTEM "${link}">]>
      <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
        width="20" height="20">
        <style>@import url("${link}");</style>
        <image width="20" height="20" href="${link}" xlink:href="${link}"/>
        <use href="${link}#a"/></svg>`);
  const cwd = process.cwd();
  process.chdir(folder);
  try {
    for (const link of ["red.png", file, pathToFileURL(file).href, address]) {
      const shown = await draw("image", [svg(link)]);
      assert.deepEqual([...shown.colors], ["00000000"], link);
    }
  } finally {
    process.chdir(cwd);
  }
  assert.equal(requests, 0);
  // A picture inside the SVG itself is shown, so the test above would see one that was read.
  const inside = await draw("image", [svg(`data:image/png;base64,${red.toString("base64")}`)]);
  assert.ok(isNear(inside.at(128, 128), RED));
});

test("AC-Q11 a small file that claims a huge image fails without using the memory", async () => {
  const before = process.resourceUsage().maxRSS;
  for (const recipe of ["image", "frames", "sheet"] as const) {
    const png = await makeLyingPng(50_000, 50_000);
    await assert.rejects(draw(recipe, [png, png]), /50000 by 50000 pixels, which is too many/);
  }
  // The image would need 10 GB. `maxRSS` is in KiB.
  assert.ok(process.resourceUsage().maxRSS - before < 200 * 1024);
});

test("AC-Q11 a broken file fails", async () => {
  const png = (await pixelPicture(64, 64)).png;
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.from("no image"),
    png.subarray(0, 60),
    png.subarray(0, png.length / 2),
    await makeLyingPng(400, 400),
  ]) {
    await assert.rejects(draw("image", [bytes]));
  }
});

test("AC-Q7 frames become an animated WebP in order", async () => {
  const colors = ["#ff0000", "#00ff00", "#0000ff", "#ffffff"];
  const frames = await Promise.all(colors.map((color) => makePng(16, 8, color)));
  const shown = await draw("frames", frames, { isPixelArt: true });
  assert.deepEqual([shown.format, ...sizeOf(shown)], ["webp", 256, 128]);
  assert.deepEqual(shown.delays, [100, 100, 100, 100]);
  assert.deepEqual(
    colors.map((_, n) => `#${Buffer.from(shown.at(9, 9, n)).toString("hex", 0, 3)}`),
    colors,
  );
});

test("AC-Q7 frames of different sizes and kinds are centered on one canvas", async () => {
  const gray = await sharp(await makePng(4, 4, "white"))
    .grayscale()
    .png()
    .toBuffer();
  const frames = [await makePng(8, 4, "red"), gray, await makePng(8, 4, "blue")];
  const shown = await draw("frames", frames, { isPixelArt: true });
  assert.deepEqual(sizeOf(shown), [256, 128]);
  assert.deepEqual(shown.at(0, 0, 0), RED);
  assert.deepEqual([shown.at(63, 60, 1), shown.at(64, 60, 1)], [CLEAR, [255, 255, 255, 255]]);
  assert.deepEqual([shown.at(191, 60, 1)[3], shown.at(192, 60, 1)[3]], [255, 0]);
  assert.deepEqual(shown.at(255, 127, 2), BLUE);
});

test("AC-Q7 an animated image plays its first 60 frames at its own speed", async () => {
  // Encoders merge frames that look alike, so each has a color of its own.
  const pixels = Buffer.alloc(4 * 4 * 70 * 4, 255);
  for (let n = 0; n < 4 * 4 * 70; n += 1)
    pixels.writeUIntBE(Math.floor(n / 16) * 230_000, n * 4, 3);
  const raw = { width: 4, height: 4 * 70, channels: 4, pageHeight: 4 } as const;
  const long = await sharp(pixels, { raw }).webp({ lossless: true }).toBuffer();
  assert.equal((await readPicture(long)).delays.length, 70);
  const shown = await draw("image", [long], { isPixelArt: true });
  assert.deepEqual(sizeOf(shown), [256, 256]);
  assert.equal(shown.delays.length, 60);
  assert.deepEqual(shown.at(9, 9, 59), [...pixels.subarray(59 * 64, 59 * 64 + 4)]);
  const slow = await sharp(await makeGif(3), { animated: true })
    .gif({ delay: [250, 0, 400] })
    .toBuffer();
  assert.deepEqual((await draw("image", [slow])).delays, [250, 100, 400]);
});

/** Red and blue halves in one sheet of 16 by 8 pixels. */
const halves = async () => {
  const pixels = Buffer.alloc(16 * 8 * 4);
  for (let n = 0; n < 16 * 8; n += 1) pixels.set(n % 16 < 8 ? RED : BLUE, n * 4);
  return pngFromPixels(16, 8, pixels);
};
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

test("a sheet with frame data plays, and one without is a still", async () => {
  const box = (x: number) => ({ frame: { x, y: 0, w: 8, h: 8 } });
  const data = json({ frames: [{ ...box(8), duration: 300 }, box(0)] });
  const shown = await draw("sheet", [await halves(), data], { isPixelArt: true });
  assert.deepEqual([...sizeOf(shown), ...shown.delays], [256, 256, 300, 100]);
  assert.deepEqual([shown.at(9, 9, 0), shown.at(9, 9, 1)], [BLUE, RED]);

  for (const other of [json({ frames: [box(0), box(9)] }), json({}), Buffer.from("notes")]) {
    const still = await draw("sheet", [await halves(), other], { isPixelArt: true });
    assert.deepEqual([...sizeOf(still), ...still.delays], [256, 128]);
  }

  // A skeleton and the frames of another image are no frame data of this one.
  const skeleton = json({ skeleton: { hash: "x" }, bones: [{ name: "root" }] });
  const elsewhere = json({ frames: [box(0), box(9)] });
  // Data with one frame or none has nothing to play, and does not hide what comes after it.
  const none = [json({ frames: [] }), json({ frames: {} }), json({ frames: [box(0)] })];
  const others = [skeleton, elsewhere, ...none];
  const files = [await halves(), ...others, data, json({ frames: [box(0), box(0)] })];
  const played = await draw("sheet", files, { isPixelArt: true });
  assert.deepEqual(played.delays, [300, 100]);
  const still = await draw("sheet", [await halves(), json({ frames: [box(0)] })]);
  assert.deepEqual([...sizeOf(still), ...still.delays], [16, 8]);
});

test("AC-Q11 a sheet that is too large to be unpacked with its frames is a still", async () => {
  const box = (x: number) => ({ frame: { x, y: 0, w: 8, h: 8 } });
  const data = json({ frames: [box(0), box(8)] });
  // A JPEG is made smaller while it is read, so as a still it needs little memory.
  const sheet = await sharp(await makePng(5800, 5800, "red"))
    .flatten()
    .jpeg({ optimiseCoding: false })
    .toBuffer();
  const shown = await draw("sheet", [sheet, data]);
  assert.deepEqual([...sizeOf(shown), ...shown.delays], [256, 256]);
});

test("a frame that was cut and turned to save room is shown as it was drawn", async () => {
  // The upright frame is 2 wide and 3 high, with one red pixel at its top left, in a 4 by 4 frame.
  // A sheet that turned it clockwise has that pixel at the top right, and the reverse at the
  // bottom left.
  const stored = async (redAt: number) => {
    const pixels = Buffer.alloc(3 * 2 * 4);
    for (let n = 0; n < 6; n += 1) pixels.set(n === redAt ? RED : BLUE, n * 4);
    return pngFromPixels(3, 2, pixels);
  };
  const place = { spriteSourceSize: { x: 1, y: 1 }, sourceSize: { w: 4, h: 4 } };
  const frame = { frame: { x: 0, y: 0, w: 2, h: 3 }, rotated: true, ...place };
  const region = "a\nbounds:0,0,2,3\noffsets:1,0,4,4\nrotate:90";
  for (const [redAt, data] of [
    [2, json({ frames: [frame, frame] })],
    [3, Buffer.from(`a.png\n${region}\n${region}`)],
  ] as const) {
    const shown = await draw("sheet", [await stored(redAt), data], { isPixelArt: true });
    const pixel = (x: number, y: number) => shown.at(x * 64 + 9, y * 64 + 9);
    assert.deepEqual([pixel(0, 1), pixel(1, 0), pixel(3, 1)], [CLEAR, CLEAR, CLEAR]);
    assert.deepEqual([pixel(1, 1), pixel(2, 1), pixel(1, 3), pixel(2, 3)], [RED, BLUE, BLUE, BLUE]);
  }
});
