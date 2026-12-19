import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";

import { withoutCodeAsText, withStyleSheet } from "../../web/build/model-parts.ts";
import { makeBasisTexture } from "../support/models.ts";

const FOLDER = new URL(
  ".",
  import.meta.resolve("three/examples/jsm/libs/basis/basis_transcoder.js"),
);
const readPart = (name: string) => readFile(fileURLToPath(new URL(name, FOLDER)));

/** Unpacks a texture where code from text is forbidden, as it is on the pages. */
async function transcode(code: string, texture: Buffer): Promise<readonly number[]> {
  const wasmBinary = await readPart("basis_transcoder.wasm");
  const codeGeneration = { strings: false, wasm: true };
  const place = createContext({ wasmBinary, texture, console }, { codeGeneration });
  const work = `${code}
    new Promise((resolve, reject) => {
      const Module = {
        wasmBinary: new Uint8Array(wasmBinary),
        onAbort: reject,
        onRuntimeInitialized() {
          try {
            Module.initializeBasis();
            const file = new Module.KTX2File(new Uint8Array(texture));
            if (!file.isValid() || !file.startTranscoding()) throw new Error("It is no texture.");
            const RGBA32 = 13;
            const pixels = new Uint8Array(file.getImageTranscodedSizeInBytes(0, 0, 0, RGBA32));
            if (!file.transcodeImage(pixels, 0, 0, 0, RGBA32, 0, -1, -1)) throw new Error("It failed.");
            file.close();
            file.delete();
            resolve([...pixels.slice(0, 4)]);
          } catch (error) {
            reject(error);
          }
        },
      };
      Promise.resolve(BASIS(Module)).catch(reject);
    })`;
  return [...(await runInContext(work, place))];
}

test("AC-U96 the transcoder of the build needs no code that is made from text", async () => {
  const original = (await readPart("basis_transcoder.js")).toString("utf8");
  const texture = makeBasisTexture([10, 200, 30]);
  assert.deepEqual(await transcode(withoutCodeAsText(original), texture), [10, 200, 30, 255]);
  await assert.rejects(transcode(original, texture), /Code generation from strings disallowed/);
});

test("the build stops at any change of a file that it rewrites", async () => {
  const CHANGED = /is not the file that the build knows/;
  const transcoder = (await readPart("basis_transcoder.js")).toString("utf8");
  // In what writes the invoker, in the middle of the caller, and where nothing is replaced.
  for (const part of ["function createJsInvoker(", "argPackAdvance", "noExitRuntime"]) {
    assert.ok(transcoder.includes(part), part);
    const changed = transcoder.replace(part, `${part} `);
    assert.throws(() => withoutCodeAsText(changed), CHANGED, part);
  }
  const url = import.meta.resolve("@google/model-viewer/lib/template.js");
  const template = await readFile(fileURLToPath(url), "utf8");
  assert.match(withStyleSheet(template), /new CSSStyleSheet/);
  assert.throws(
    () => withStyleSheet(template.replace("</style>", "</style><style></style>")),
    CHANGED,
  );
});
