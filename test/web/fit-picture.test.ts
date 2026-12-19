import assert from "node:assert/strict";
import { test } from "node:test";

import { fitPicture } from "../../web/src/asset/fit-picture.ts";

const ROOM = { width: 330, height: 270 };

test("AC-U93 pixel art is enlarged by whole numbers of real pixels", () => {
  for (const density of [1, 1.25, 1.5, 2, 3]) {
    for (const [width, height] of [
      [16, 16],
      [32, 48],
      [17, 5],
      [100, 90],
      [128, 128],
    ] as const) {
      // As the server draws it, enlarged by the largest whole number that fits into 1024.
      const times = Math.floor(1024 / Math.max(width, height));
      const drawn = { width: width * times, height: height * times };
      const own = { width, height };
      const shown = fitPicture({ drawn, own, isPixelArt: true }, ROOM, density);
      const scale = (shown.width * density) / width;
      assert.ok(Math.abs(scale - Math.round(scale)) < 1e-9, `${width} at ${density} → ${scale}`);
      assert.ok(Math.abs((shown.height * density) / height - scale) < 1e-9);
      assert.ok(shown.width <= ROOM.width && shown.height <= ROOM.height);
      const next = Math.round(scale) + 1;
      const isFull =
        (next * width) / density > ROOM.width || (next * height) / density > ROOM.height;
      assert.ok(isFull, "There is no larger one.");
    }
  }
});

test("an animation whose frames are not of one size is enlarged as it was drawn", () => {
  const drawn = { width: 60, height: 44 };
  const own = { width: 25, height: 40 };
  const shown = fitPicture({ drawn, own, isPixelArt: true }, ROOM, 1);
  assert.deepEqual(shown, { width: 300, height: 220 });
});

test("pixel art that is larger than its place, and every other picture, is made to fit", () => {
  const large = { width: 1000, height: 500 };
  for (const isPixelArt of [true, false]) {
    const shown = fitPicture({ drawn: large, own: large, isPixelArt }, ROOM, 1);
    assert.deepEqual(shown, { width: 330, height: 165 });
  }
});

test("a picture that is no pixel art is not shown larger than it is", () => {
  const drawn = { width: 64, height: 32 };
  assert.deepEqual(fitPicture({ drawn, own: drawn, isPixelArt: false }, ROOM, 1), drawn);
  // A drawing without a size of its own has the one that it was drawn with.
  const svg = fitPicture(
    { drawn: { width: 1024, height: 1024 }, own: null, isPixelArt: false },
    ROOM,
    1,
  );
  assert.deepEqual(svg, { width: 270, height: 270 });
});
