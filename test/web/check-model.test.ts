import assert from "node:assert/strict";
import { test } from "node:test";

import { countDrawn, findModelFault } from "../../web/src/asset/check-model.ts";
import { makeGlb } from "../support/media.ts";
import {
  basisModel,
  dracoModel,
  meshoptModel,
  modelWithFiles,
  plainModel,
} from "../support/models.ts";

const FLOAT = 5126;
const UNREADABLE = /could not be read as a model/;
const CLAIMS_TOO_MUCH = /more than the file holds/;
const TOO_MANY_POINTS = /more than 10 million points/;
const TOO_MUCH_UNPACKED = /unpacks to more than 256 MiB/;

type Json = Record<string, unknown>;

const corners = (count: number, more: Json = {}): Json => ({
  componentType: FLOAT,
  type: "VEC3",
  count,
  ...more,
});

/** A model with one mesh of these accessors, the first of which has its corners. */
const modelOf = (accessors: readonly unknown[], more: Json = {}): Json => ({
  asset: { version: "2.0" },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  accessors,
  ...more,
});

const faultOf = (json: unknown): string | null => findModelFault(makeGlb(json));

/** One buffer beside the model with this many bytes, which one view has whole. */
const heldBytes = (byteLength: number, view: Json = {}): Json => ({
  buffers: [{ byteLength, uri: "shape.bin" }],
  bufferViews: [{ buffer: 0, byteLength, ...view }],
});

test("AC-U141 a model that holds what it claims is opened, however it is packed", async () => {
  const models = {
    plain: plainModel(),
    draco: await dracoModel(),
    meshopt: meshoptModel(),
    basis: basisModel([0, 200, 0]),
    text: Buffer.from(modelWithFiles("shape.bin", "wall.png").gltf),
  };
  for (const [name, bytes] of Object.entries(models)) {
    assert.equal(findModelFault(bytes), null, name);
  }
  // The last corner needs no room behind it, also when the corners lie between other values.
  const strided = corners(3, { bufferView: 0, byteOffset: 12 });
  assert.equal(faultOf(modelOf([strided], heldBytes(72, { byteStride: 24 }))), null);
  assert.equal(faultOf(modelOf([corners(10_000_000)])), null);
});

test("AC-U141 a model that claims more than its file holds is not opened", () => {
  const sparse = (count: number, more: Json = {}) => ({
    count,
    indices: { bufferView: 0, componentType: 5123, ...more },
    values: { bufferView: 0 },
  });
  const cases: Readonly<Record<string, Json>> = {
    "more corners than the view has": modelOf(
      [corners(4, { bufferView: 0 })],
      heldBytes(3 * 12 + 11),
    ),
    "corners behind the end": modelOf(
      [corners(3, { bufferView: 0, byteOffset: 1 })],
      heldBytes(36),
    ),
    "corners far apart": modelOf(
      [corners(3, { bufferView: 0 })],
      heldBytes(36, { byteStride: 24 }),
    ),
    "a view that is larger than its buffer": modelOf([corners(4, { bufferView: 0 })], {
      buffers: [{ byteLength: 12, uri: "shape.bin" }],
      bufferViews: [{ buffer: 0, byteLength: 48 }],
    }),
    "a buffer in the file that is not there": modelOf([corners(900_000_000, { bufferView: 0 })], {
      buffers: [{ byteLength: 10_800_000_000 }],
      bufferViews: [{ buffer: 0, byteLength: 10_800_000_000 }],
    }),
    "changes to more corners than there are": modelOf(
      [corners(2, { sparse: sparse(3) })],
      heldBytes(48),
    ),
    "changes that the file does not hold": modelOf(
      [corners(100, { sparse: sparse(5) })],
      heldBytes(48),
    ),
    "packed bytes that are not there": modelOf([corners(4, { bufferView: 0 })], {
      buffers: [{ byteLength: 12, uri: "shape.bin" }],
      bufferViews: [
        {
          buffer: 0,
          byteLength: 48,
          extensions: {
            EXT_meshopt_compression: { buffer: 0, byteLength: 13, byteStride: 12, count: 4 },
          },
        },
      ],
    }),
  };
  for (const [name, json] of Object.entries(cases)) {
    assert.match(faultOf(json) ?? "", CLAIMS_TOO_MUCH, name);
  }
});

test("AC-U141 a model above the limits is not opened", () => {
  const square = [{ attributes: { POSITION: 0 } }];
  const repeated = { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } };
  const held = heldBytes(12_000_000);
  const few = corners(1_000_000, { bufferView: 0 });
  const packed = (name: string): Json => ({
    buffers: [{ byteLength: 100, uri: "shape.bin" }],
    bufferViews: [
      {
        buffer: 0,
        byteLength: 120_000_000,
        extensions: { [name]: { buffer: 0, byteLength: 100, byteStride: 12, count: 25_000_000 } },
      },
    ],
  });
  const points: Readonly<Record<string, Json>> = {
    "60 million without any bytes": modelOf([corners(60_000_000)]),
    "900 million without any bytes": modelOf([corners(900_000_000)]),
    "the largest number": modelOf([corners(Number.MAX_SAFE_INTEGER)]),
    "a mesh in many places": modelOf([few], {
      ...held,
      nodes: Array.from({ length: 11 }, () => ({ mesh: 0 })),
    }),
    "a mesh that is repeated": modelOf([few, corners(11)], {
      ...held,
      nodes: [{ mesh: 0, extensions: repeated }],
    }),
    "many parts": modelOf([few], {
      ...held,
      meshes: [{ primitives: Array.from({ length: 11 }, () => square[0]) }],
    }),
    "few corners in many triangles": modelOf(
      [corners(3), { componentType: 5121, type: "SCALAR", count: 10_000_001 }],
      { meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }] },
    ),
  };
  for (const [name, json] of Object.entries(points)) {
    assert.match(faultOf(json) ?? "", TOO_MANY_POINTS, name);
  }
  const bytes: Readonly<Record<string, Json>> = {
    "large values": modelOf([corners(3), { componentType: FLOAT, type: "MAT4", count: 5_000_000 }]),
    "many lists": modelOf([corners(3), ...Array.from({ length: 3 }, () => corners(9_000_000))]),
    "a packed view": modelOf([corners(3)], packed("EXT_meshopt_compression")),
    "a view that is packed in the newer way": modelOf(
      [corners(3)],
      packed("KHR_meshopt_compression"),
    ),
  };
  for (const [name, json] of Object.entries(bytes)) {
    assert.match(faultOf(json) ?? "", TOO_MUCH_UNPACKED, name);
  }
});

test("AC-U141 a file that is no model is told, whatever it holds", () => {
  const glb = plainModel();
  const cutOff = glb.subarray(0, 40);
  const withLength = (length: number): Buffer => {
    const changed = Buffer.from(glb);
    changed.writeUInt32LE(length, 12);
    return changed;
  };
  const files: Readonly<Record<string, Buffer>> = {
    nothing: Buffer.alloc(0),
    "a short start": Buffer.from("glTF"),
    "a start that is cut off": cutOff,
    "a part that claims 4 GiB": withLength(0xffffffff),
    "a part without any JSON": withLength(0),
    "text that is no JSON": Buffer.from("{"),
    "a deep list": Buffer.from("[".repeat(200_000)),
  };
  for (const [name, bytes] of Object.entries(files)) {
    assert.match(findModelFault(bytes) ?? "", UNREADABLE, name);
  }
  const held = heldBytes(48);
  const contents: Readonly<Record<string, unknown>> = {
    null: null,
    "a number": 7,
    "a list": [],
    "accessors that are no list": modelOf([], { accessors: 3 }),
    "an accessor that is nothing": modelOf([null]),
    "a negative number": modelOf([corners(-1)]),
    "half a corner": modelOf([corners(1.5)]),
    "a number as text": modelOf([{ ...corners(1), count: "900000000" }]),
    "an unknown type": modelOf([{ ...corners(3), type: "constructor" }]),
    "an unknown size": modelOf([{ ...corners(3), componentType: 1 }]),
    "a view that is not there": modelOf([corners(3, { bufferView: 4 })], held),
    "a view before the first": modelOf([corners(3, { bufferView: -1 })], held),
    "a mesh that is not there": modelOf([corners(3)], { nodes: [{ mesh: 9 }] }),
    "a mesh without parts": modelOf([corners(3)], { meshes: [{ primitives: "" }] }),
    "corners that are not there": modelOf([], {}),
  };
  for (const [name, json] of Object.entries(contents)) {
    assert.match(faultOf(json) ?? "", UNREADABLE, name);
  }
  // A number that is too large for JavaScript is infinite.
  const text = JSON.stringify(modelOf([corners(7)])).replace('"count":7', '"count":1e999');
  assert.match(findModelFault(Buffer.from(text)) ?? "", UNREADABLE);
});

test("AC-U141 what a model really draws is counted after it was unpacked", () => {
  const shape = (corners: number, triangles?: number) => ({
    attributes: { position: { count: corners } },
    index: triangles === undefined ? null : { count: triangles * 3 },
  });
  const things = [
    {},
    { geometry: shape(5) },
    { geometry: shape(4, 2) },
    { geometry: shape(4, 2), count: 100 },
    { geometry: { attributes: {}, index: null } },
  ];
  const scene = { traverse: (look: (thing: object) => void) => things.forEach(look) };
  assert.equal(countDrawn([scene, scene]), 2 * (5 + 6 + 600));
});
