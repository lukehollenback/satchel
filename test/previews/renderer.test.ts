import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

import type { RenderRequest } from "../../src/previews/render.ts";
import { createRenderer, type RenderResult } from "../../src/previews/renderer.ts";
import { type FontShape, makeFont, toWoff } from "../support/fonts.ts";
import { makeLyingPng, makePng, readPicture } from "../support/media.ts";
import { createWorkspace } from "../support/workspace.ts";

const workspace = await createWorkspace();
after(() => workspace.dispose());

const STUCK = fileURLToPath(new URL("../support/stuck-renderer.ts", import.meta.url));
const HOARDING = fileURLToPath(new URL("../support/hoarding-renderer.ts", import.meta.url));
const never = new AbortController().signal;

const request = (
  file: Buffer | string,
  recipe: RenderRequest["recipe"] = "image",
): RenderRequest => ({ recipe, isPixelArt: false, size: 256, files: [Buffer.from(file)] });

function webpOf(result: RenderResult): Buffer {
  return "webp" in result ? result.webp : assert.fail(result.failed);
}

test("a process draws one preview after the other", async () => {
  const renderer = createRenderer();
  const red = webpOf(await renderer.render(request(await makePng(10, 10, "red")), never));
  assert.equal((await readPicture(red)).width, 10);
  const failed = await renderer.render(request(await makeLyingPng(50_000, 50_000)), never);
  assert.deepEqual(failed, {
    failed: "The image has 50000 by 50000 pixels, which is too many.",
  });

  const stuck = createRenderer({ program: STUCK });
  const pid = async () => webpOf(await stuck.render(request("draw"), never)).toString();
  const first = await pid();
  assert.equal(await pid(), first);
  const [a, b] = await Promise.all([pid(), pid()]);
  assert.notEqual(a, b);
});

test("AC-Q11 a drawing that takes too long is ended and fails", async () => {
  const renderer = createRenderer({ program: STUCK, timeLimitMs: 100 });
  assert.deepEqual(await renderer.render(request("hang"), never), {
    failed: "Drawing it took longer than 0.1 seconds.",
  });
});

test("AC-Q11 a file that crashes the drawing fails, and the next one is drawn", async () => {
  const renderer = createRenderer({ program: STUCK });
  assert.deepEqual(await renderer.render(request("crash"), never), {
    failed: "Drawing it crashed the program that draws previews.",
  });
  webpOf(await renderer.render(request("draw"), never));
});

test("AC-Q11 a crash of a process that has drawn before is not blamed on the next file", async () => {
  const renderer = createRenderer({ program: STUCK });
  const pid = async (order: string) =>
    webpOf(await renderer.render(request(order), never)).toString();
  const first = await pid("draw");
  const second = await pid("crash when used");
  assert.notEqual(second, first);
  // The new process is kept like any other.
  assert.equal(await pid("draw"), second);
});

test("AC-Q11 the memory that another file left behind is not blamed on the next one", async () => {
  // Reading this one needs some 150 MB for a while, which is fine alone and too much on top of
  // what was left.
  const large = await sharp({
    create: { width: 4000, height: 4000, channels: 3, background: "red" },
  })
    .jpeg({ progressive: true, chromaSubsampling: "4:4:4" })
    .toBuffer();
  const renderer = createRenderer({ program: HOARDING, memoryLimitBytes: 300_000_000 });
  webpOf(await renderer.render(request(await makePng(10, 10)), never));
  const picture = webpOf(await renderer.render(request(large), never));
  assert.equal((await readPicture(picture)).width, 256);
});

test("AC-Q11 a file that ran out of time is not drawn again", async () => {
  const log = join((await workspace.sandbox()).dir, "log");
  const renderer = createRenderer({ program: STUCK, timeLimitMs: 2000 });
  webpOf(await renderer.render(request(`draw\n${log}`), never));
  assert.deepEqual(await renderer.render(request(`hang\n${log}`), never), {
    failed: "Drawing it took longer than 2 seconds.",
  });
  // One line for each of the two drawings, by the same process.
  const [first, ...others] = (await readFile(log, "utf8")).trim().split("\n");
  assert.deepEqual(others, [first]);
});

test("AC-Q11 a picture inside an SVG cannot use up the memory", async () => {
  // 256 MB without compression, in a file of some hundred kilobytes.
  const picture = (await makePng(8000, 8000)).toString("base64");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20">
    <image width="20" height="20" href="data:image/png;base64,${picture}"/></svg>`;
  const small = request(await makePng(10, 10));
  const renderer = createRenderer({ memoryLimitBytes: 250_000_000 });
  assert.deepEqual(await renderer.render(request(svg), never), {
    failed: "Drawing it needed more than 250 MB of memory.",
  });
  webpOf(await renderer.render(small, never));
});

test("a process that says it is done for is not used again", async () => {
  const renderer = createRenderer({ program: STUCK });
  const pid = async (order: string) =>
    webpOf(await renderer.render(request(order), never)).toString();
  const first = await pid("draw");
  assert.equal(await pid("last"), first);
  assert.notEqual(await pid("draw"), first);
});

test("AC-Q12 a process that ended before it could be killed is not used again", async (t) => {
  const { kill } = ChildProcess.prototype;
  // Windows refuses to kill a process that has just ended itself, and then Node does not mark it.
  t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal: "SIGKILL") {
    kill.call(this, signal);
    Object.assign(this, { killed: false });
    return false;
  });
  const renderer = createRenderer({ program: STUCK });
  const last = webpOf(await renderer.render(request("last"), never));
  assert.notDeepEqual(webpOf(await renderer.render(request("draw"), never)), last);
});

test("AC-Q11 a process that reports several errors does not end Satchel", async (t) => {
  const { kill } = ChildProcess.prototype;
  // Node reports each signal that cannot be sent as an error of the process.
  t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess, signal: "SIGKILL") {
    this.emit("error", new Error("kill EPERM"));
    this.emit("error", new Error("kill EPERM"));
    return kill.call(this, signal);
  });
  const renderer = createRenderer({ program: STUCK });
  webpOf(await renderer.render(request("draw"), never));
  const abort = new AbortController();
  const drawing = renderer.render(request("hang"), abort.signal);
  abort.abort(new Error("nobody waits"));
  await assert.rejects(drawing, /nobody waits/);
});

test("AC-Q12 a process that ends for another reason says nothing about the file", async () => {
  const renderer = createRenderer({ program: STUCK });
  await assert.rejects(renderer.render(request("leave"), never), /could not be drawn.*early \(3\)/);
  const missing = createRenderer({ program: `${STUCK}.missing` });
  await assert.rejects(missing.render(request("draw"), never), /could not be drawn/);
});

test("AC-Q16 an aborted drawing is ended", async () => {
  const renderer = createRenderer({ program: STUCK });
  // The process runs already, so it gets the order to hang before it is ended.
  webpOf(await renderer.render(request("draw"), never));
  const abort = new AbortController();
  const drawing = renderer.render(request("hang"), abort.signal);
  abort.abort(new Error("nobody waits"));
  // The process hangs, so this only settles because it was ended.
  await assert.rejects(drawing, /nobody waits/);
  await assert.rejects(renderer.render(request("draw"), abort.signal), /nobody waits/);
});

const drawFont = async (font: Buffer) => createRenderer().render(request(font, "font"), never);

test("AC-Q14 each font is drawn with itself, also when both have one name", async () => {
  const font = (shape: FontShape) => makeFont(shape, [" ", "~"]);
  const [block, triangle, woff, again] = await Promise.all(
    [font("block"), font("triangle"), toWoff(font("triangle")), font("block")].map(async (bytes) =>
      webpOf(await drawFont(bytes)),
    ),
  );
  assert.ok(block && triangle && woff && again);
  assert.ok(!block.equals(triangle));
  assert.ok(triangle.equals(woff));
  assert.ok(block.equals(again));

  // Nothing but the two fonts has letters that are full boxes and triangles. So the number of dark
  // pixels in the rows of the line tells that they were used, and not a font of the system.
  const rows = async (webp: Buffer) => {
    const picture = await readPicture(webp);
    assert.deepEqual([picture.width, picture.height], [256, 128]);
    assert.deepEqual(picture.at(1, 1), [255, 255, 255, 255]);
    const dark = Array.from(
      { length: 128 },
      (_, y) =>
        Array.from({ length: 256 }, (_, x) => x).filter((x) => (picture.at(x, y)[0] ?? 0) < 128)
          .length,
    );
    const used = dark.filter((count) => count > 0);
    assert.ok(used.length > 8, `${used.length} rows`);
    return used.slice(1, -1);
  };
  const boxes = await rows(block);
  assert.ok(Math.max(...boxes) - Math.min(...boxes) <= 10, `boxes: ${boxes}`);
  assert.ok(Math.min(...boxes) > 128, `boxes: ${boxes}`);
  const points = await rows(triangle);
  assert.ok((points.at(-1) ?? 0) > 3 * (points[0] ?? 0), `triangles: ${points}`);
});

test("AC-Q14 a font that cannot be drawn fails, and no other font is shown", async () => {
  const font = makeFont("block", [" ", "~"]);
  // Its table of characters can be read, but it has no outlines.
  const hollow = Buffer.from(font);
  hollow.write("xxxx", hollow.indexOf("glyf"), "latin1");
  hollow.write("yyyy", hollow.indexOf("head"), "latin1");
  assert.deepEqual(await drawFont(hollow), { failed: "The font could not be drawn." });
  assert.deepEqual(await drawFont(Buffer.from("no font")), {
    failed: "It is not a font that can be read.",
  });
});

test("drawing leaves nothing in the system's temp folder", async () => {
  await drawFont(makeFont("block", [" ", "~"]));
  assert.deepEqual(
    (await readdir(workspace.temp)).filter((name) => name.startsWith("satchel-")),
    [],
  );
});
