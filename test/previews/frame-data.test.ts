import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

import { parseFrameData } from "../../src/previews/frame-data.ts";

const parse = (data: unknown) =>
  parseFrameData(Buffer.from(typeof data === "string" ? data : JSON.stringify(data)));
const box = (x: number, y = 0, w = 8, h = 8) => ({ frame: { x, y, w, h } });
const plain = { turn: 0, left: 0, top: 0, fullWidth: 8, fullHeight: 8, delayMs: null };
const first = { x: 0, y: 0, width: 8, height: 8, ...plain };
const second = { ...first, x: 8 };

test("JSON frame data is read as a list, by name, and inside a list of one image", () => {
  assert.deepEqual(parse({ frames: [box(0), box(8)] }), [first, second]);
  assert.deepEqual(parse({ frames: { "b.png": box(0), "a.png": box(8) } }), [first, second]);
  assert.deepEqual(parse({ textures: [{ frames: [box(0), box(8)] }] }), [first, second]);
  assert.deepEqual(parse(`\uFEFF${JSON.stringify({ frames: [box(0)] })}`), [first]);
});

test("JSON frame data keeps times, cut borders and turned frames", () => {
  const frame = {
    ...box(0, 0, 4, 6),
    rotated: true,
    spriteSourceSize: { x: 1, y: 2, w: 4, h: 6 },
    sourceSize: { w: 8, h: 9 },
    duration: 250,
  };
  assert.deepEqual(parse({ frames: [frame, { ...box(8), duration: 1 }] }), [
    {
      x: 0,
      y: 0,
      width: 6,
      height: 4,
      turn: 270,
      left: 1,
      top: 2,
      fullWidth: 8,
      fullHeight: 9,
      delayMs: 250,
    },
    { ...second, delayMs: 20 },
  ]);
});

test("XML frame data is read with its cut borders", () => {
  const xml = `<?xml version="1.0"?>
    <TextureAtlas imagePath="hero.png">
      <SubTexture name="a" x="0" y="0" width="8" height="8"/>
      <SubTexture name="b" x="8" y="0" width="4" height="6"
        frameX="-2" frameY="-1" frameWidth="8" frameHeight="8"/>
    </TextureAtlas>`;
  assert.deepEqual(parse(xml), [first, { ...first, x: 8, width: 4, height: 6, left: 2, top: 1 }]);
});

test("atlas frame data is read in its older and its current wording", () => {
  const older = `hero.png
size: 16,8
format: RGBA8888
a
  rotate: false
  xy: 0, 0
  size: 8, 8
  orig: 8, 8
  offset: 0, 0
  index: 0
b
  rotate: true
  xy: 8, 0
  size: 4, 6
  orig: 8, 9
  offset: 1, 2
  index: 1
`;
  const current = `hero.png
size:16,8
a
bounds:0,0,8,8
b
bounds:8,0,4,6
offsets:1,2,8,9
rotate:90`;
  // The offset counts from the bottom, so one of 2 leaves 9 - 2 - 6 above.
  const turned = {
    ...first,
    x: 8,
    width: 6,
    height: 4,
    turn: 90,
    left: 1,
    top: 1,
    fullHeight: 9,
  };
  assert.deepEqual(parse(older), [first, turned]);
  assert.deepEqual(parse(current), [first, turned]);
});

test("no more than 60 frames are read", () => {
  const boxes = Array.from({ length: 70 }, (_, n) => box(n * 8));
  assert.equal(parse({ frames: boxes })?.length, 60);
  const xml = boxes.map((_, n) => `<SubTexture x="${n}" y="0" width="1" height="1"/>`).join("");
  assert.equal(parse(`<TextureAtlas>${xml}</TextureAtlas>`)?.length, 60);
  const atlas = boxes.map((_, n) => `f\nbounds:${n},0,1,1`).join("\n");
  assert.equal(parse(`a.png\n${atlas}`)?.length, 60);
});

test("data that is not understood, impossible or about several images gives no frames", () => {
  for (const data of [
    "",
    "{",
    "{}",
    "notes about this sheet",
    { frames: [{ ...box(0), sourceSize: { w: 1e9, h: 1e9 } }] },
    { frames: [box(-1)] },
    { frames: [box(0.5)] },
    { frames: [box(0, 0, 0, 8)] },
    { frames: [{ ...box(0), sourceSize: { w: 4, h: 4 } }] },
    { textures: [{ frames: [box(0)] }, { frames: [box(0)] }] },
    "<TextureAtlas></TextureAtlas>",
    '<TextureAtlas><SubTexture x="" y="0" width="8" height="8"/></TextureAtlas>',
    '<TextureAtlas><SubTexture x="0" y="0" width="8" height="8" rotated="true"/></TextureAtlas>',
    '<TextureAtlas/><TextureAtlas><SubTexture x="0" y="0" width="8" height="8"/></TextureAtlas>',
    "a.png\na\nbounds:0,0,8,8\n\nb.png\nb\nbounds:0,0,8,8",
    "a.png\na\nbounds:0,0,8,8\nrotate:45",
  ]) {
    assert.equal(parse(data), null, JSON.stringify(data));
  }
  assert.equal(parseFrameData(Buffer.alloc(1024 * 1024 + 1, " ")), null);
});

test("AC-Q11 data made of unfinished tags is read in a moment", () => {
  const started = performance.now();
  parse(`<TextureAtlas>${"<SubTexture ".repeat(80_000)}`);
  parse(`<TextureAtlas>${`<SubTexture ${"a ".repeat(900)}>`.repeat(500)}`);
  // A dot does not match the separator, so an expression would try each of the spaces again.
  parse(`a.png\na\na:${" ".repeat(120_000)}x\u2028y`);
  parse(`a.png\n${" ".repeat(500_000)}a`);
  parse(`{"frames":[${"{},".repeat(300_000)}{}]}`);
  assert.ok(performance.now() - started < 5000);
});

test("AC-Q11 wrong frames take little memory", async () => {
  // Each is about 1 MiB. The process has 64 MB for all of its objects, and ends when it needs more.
  const program = `
    import { parseFrameData } from ${JSON.stringify(new URL("../../src/previews/frame-data.ts", import.meta.url))};
    const numbers = "1,".repeat(500_000) + "1";
    const named = Array.from({ length: 90_000 }, (_, n) => '"' + n + 'a":1').join();
    for (const data of [
      '{"frames":[' + numbers + "]}",
      '{"frames":[' + "{},".repeat(340_000) + "{}]}",
      '{"frames":{' + named + "}}",
      '{"textures":[' + numbers + "]}",
      '{"textures":[{"frames":[' + numbers + "]}]}",
    ]) console.log(data.length <= 1024 * 1024 && parseFrameData(Buffer.from(data)));`;
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--max-old-space-size=64",
    "--input-type=module",
    "--eval",
    program,
  ]);
  assert.deepEqual(stdout.trim().split(/\r?\n/), Array(5).fill("null"));
});
