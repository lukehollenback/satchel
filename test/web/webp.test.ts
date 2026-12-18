import assert from "node:assert/strict";
import { test } from "node:test";

import sharp from "sharp";

import { isAnimatedWebp, WEBP_HEADER_BYTES } from "../../web/src/library/webp.ts";
import { makeGif, makePng } from "../support/media.ts";

test("AC-Q7 the header of a WebP file says whether it moves", async () => {
  const isAnimated = (file: Buffer) => isAnimatedWebp(file.subarray(0, WEBP_HEADER_BYTES));
  const gif = await makeGif(4);
  const png = await makePng(8, 8, "#33669980");
  assert.equal(isAnimated(await sharp(gif, { animated: true }).webp().toBuffer()), true);
  assert.equal(isAnimated(await sharp(gif).webp().toBuffer()), false);
  assert.equal(isAnimated(await sharp(png).webp().toBuffer()), false);
  assert.equal(isAnimated(await sharp(png).webp().withMetadata().toBuffer()), false);
  assert.equal(isAnimated(gif), false);
  assert.equal(isAnimated(Buffer.alloc(0)), false);
});
