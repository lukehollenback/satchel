import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

// Small glTF models, also packed in each of the ways that need something to unpack them. All of them
// are one square that fills most of the view and has one color.

const DRACO_ENCODER = import.meta.resolve("three/examples/jsm/libs/draco/gltf/draco_encoder.js");

/** Two triangles, seen from both sides. */
const CORNERS = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
const TEXTURE_PLACES = [0, 1, 1, 1, 1, 0, 0, 0];
const TRIANGLES = [0, 1, 2, 0, 2, 3];
const [FLOAT, UNSIGNED_SHORT] = [5126, 5123];

type Json = Record<string, unknown>;

const floats = (values: readonly number[]): Buffer => Buffer.from(new Float32Array(values).buffer);
const shorts = (values: readonly number[]): Buffer => Buffer.from(new Uint16Array(values).buffer);

/** Puts the parts after each other, each at a multiple of 16, and says where they are. */
function join(parts: readonly Buffer[]) {
  const places: { byteOffset: number; byteLength: number }[] = [];
  const padded: Buffer[] = [];
  let length = 0;
  for (const part of parts) {
    places.push({ byteOffset: length, byteLength: part.length });
    const whole = Math.ceil(part.length / 16) * 16;
    padded.push(part, Buffer.alloc(whole - part.length));
    length += whole;
  }
  return { bytes: Buffer.concat(padded), places };
}

/** A GLB with its JSON and, behind it, the bytes of its first buffer. */
function packGlb(json: Json, bytes: Buffer): Buffer {
  const text = JSON.stringify(json);
  const head = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, " "));
  const chunk = (type: string, content: Buffer): Buffer => {
    const start = Buffer.alloc(8);
    start.writeUInt32LE(content.length, 0);
    start.write(type, 4);
    return Buffer.concat([start, content]);
  };
  const chunks = Buffer.concat([chunk("JSON", head), chunk("BIN\0", bytes)]);
  const start = Buffer.alloc(12);
  start.write("glTF", 0);
  start.writeUInt32LE(2, 4);
  start.writeUInt32LE(start.length + chunks.length, 8);
  return Buffer.concat([start, chunks]);
}

const SCENE = {
  asset: { version: "2.0" },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ mesh: 0 }],
};
const BOUNDS = { min: [-1, -1, 0], max: [1, 1, 0] };
const ACCESSORS = [
  { bufferView: 0, componentType: FLOAT, count: 4, type: "VEC3", ...BOUNDS },
  { bufferView: 1, componentType: FLOAT, count: 4, type: "VEC2" },
  { bufferView: 2, componentType: UNSIGNED_SHORT, count: 6, type: "SCALAR" },
];
const PRIMITIVE = { attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 };
const MESHES = [{ primitives: [PRIMITIVE] }];

/** Shown as it is, without any light. */
const material = (look: Json): Json => ({
  doubleSided: true,
  pbrMetallicRoughness: { metallicFactor: 0, ...look },
  extensions: { KHR_materials_unlit: {} },
});

const RED = [material({ baseColorFactor: [1, 0, 0, 1] })];
const TEXTURED = [material({ baseColorTexture: { index: 0 } })];

const SQUARE = [floats(CORNERS), floats(TEXTURE_PLACES), shorts(TRIANGLES)];

/** A red square, with nothing that has to be unpacked. */
export function plainModel(): Buffer {
  const { bytes, places } = join(SQUARE);
  const json = {
    ...SCENE,
    extensionsUsed: ["KHR_materials_unlit"],
    buffers: [{ byteLength: bytes.length }],
    bufferViews: places.map((place) => ({ buffer: 0, ...place })),
    accessors: ACCESSORS,
    meshes: MESHES,
    materials: RED,
  };
  return packGlb(json, bytes);
}

/** A glTF file that has its buffer and its texture in files beside it. */
export function modelWithFiles(bufferUri: string, textureUri: string) {
  const { bytes, places } = join(SQUARE);
  const json = {
    ...SCENE,
    extensionsUsed: ["KHR_materials_unlit"],
    buffers: [{ byteLength: bytes.length, uri: bufferUri }],
    bufferViews: places.map((place) => ({ buffer: 0, ...place })),
    accessors: ACCESSORS,
    meshes: MESHES,
    materials: TEXTURED,
    textures: [{ source: 0 }],
    images: [{ uri: textureUri }],
  };
  return { gltf: JSON.stringify(json), buffer: bytes };
}

/** A red square whose shape is packed with Draco. */
export async function dracoModel(): Promise<Buffer> {
  const { bytes, id } = await packWithDraco();
  const packed = { bufferView: 0, attributes: { POSITION: id } };
  const primitive = {
    attributes: { POSITION: 0 },
    indices: 1,
    material: 0,
    extensions: { KHR_draco_mesh_compression: packed },
  };
  const json = {
    ...SCENE,
    extensionsUsed: ["KHR_materials_unlit", "KHR_draco_mesh_compression"],
    extensionsRequired: ["KHR_draco_mesh_compression"],
    buffers: [{ byteLength: bytes.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bytes.length }],
    accessors: [
      { componentType: FLOAT, count: 4, type: "VEC3", ...BOUNDS },
      { componentType: UNSIGNED_SHORT, count: 6, type: "SCALAR" },
    ],
    meshes: [{ primitives: [primitive] }],
    materials: RED,
  };
  return packGlb(json, bytes);
}

interface DracoBytes {
  GetValue(index: number): number;
}

/** The part of the encoder that is used here. */
interface DracoEncoding {
  readonly Encoder: new () => { EncodeMeshToDracoBuffer(mesh: object, out: DracoBytes): number };
  readonly MeshBuilder: new () => {
    AddFacesToMesh(mesh: object, count: number, indices: Uint32Array): void;
    AddFloatAttributeToMesh(
      mesh: object,
      type: number,
      count: number,
      size: number,
      values: Float32Array,
    ): number;
  };
  readonly Mesh: new () => object;
  readonly DracoInt8Array: new () => DracoBytes;
  readonly POSITION: number;
}

type DracoStart = (options: { onModuleLoaded(draco: DracoEncoding): void }) => void;

/** With the encoder that comes with three. */
async function packWithDraco(): Promise<{ readonly bytes: Buffer; readonly id: number }> {
  const source = await readFile(fileURLToPath(DRACO_ENCODER), "utf8");
  const start = runInNewContext(`${source}; DracoEncoderModule`, { console }) as DracoStart;
  // In an object of its own, because it looks like a promise and never ends when it is awaited.
  const { draco } = await new Promise<{ readonly draco: DracoEncoding }>((resolve) => {
    start({ onModuleLoaded: (loaded) => resolve({ draco: loaded }) });
  });
  const [encoder, builder] = [new draco.Encoder(), new draco.MeshBuilder()];
  const [mesh, out] = [new draco.Mesh(), new draco.DracoInt8Array()];
  builder.AddFacesToMesh(mesh, TRIANGLES.length / 3, new Uint32Array(TRIANGLES));
  const corners = new Float32Array(CORNERS);
  const count = CORNERS.length / 3;
  const id = builder.AddFloatAttributeToMesh(mesh, draco.POSITION, count, 3, corners);
  const length = encoder.EncodeMeshToDracoBuffer(mesh, out);
  return { bytes: Buffer.from(Array.from({ length }, (_, n) => out.GetValue(n) & 0xff)), id };
}

/**
 * Packs at most 16 vertices as EXT_meshopt_compression does. Each byte of a vertex is written as
 * the difference to the same byte of the vertex before it, and no difference is made smaller.
 */
export function packWithMeshopt(vertices: Buffer, stride: number): Buffer {
  const count = vertices.length / stride;
  const parts: Buffer[] = [Buffer.from([0xa0])];
  for (let byte = 0; byte < stride; byte += 1) {
    // "As it is" for the one group of 16 that there is.
    const group = Buffer.alloc(17);
    group[0] = 0b11;
    for (let n = 1; n < count; n += 1) {
      const [before = 0, value = 0] = [
        vertices[(n - 1) * stride + byte],
        vertices[n * stride + byte],
      ];
      const step = (value - before) & 0xff;
      // Zigzag, so that the sign is in the lowest bit.
      group[1 + n] = step & 0x80 ? ((0xff - step) << 1) | 1 : step << 1;
    }
    parts.push(group);
  }
  // It ends with the first vertex, and the end has at least 32 bytes.
  parts.push(Buffer.alloc(Math.max(0, 32 - stride)), vertices.subarray(0, stride));
  return Buffer.concat(parts);
}

/** A red square whose corners are packed with Meshopt. */
export function meshoptModel(): Buffer {
  const corners = floats(CORNERS);
  const [, ...others] = SQUARE;
  const { bytes, places } = join([packWithMeshopt(corners, 12), ...others]);
  const [packed, ...otherPlaces] = places;
  const unpacked = { byteStride: 12, count: 4, mode: "ATTRIBUTES" };
  const json = {
    ...SCENE,
    extensionsUsed: ["KHR_materials_unlit", "EXT_meshopt_compression"],
    extensionsRequired: ["EXT_meshopt_compression"],
    buffers: [
      { byteLength: bytes.length },
      { byteLength: corners.length, extensions: { EXT_meshopt_compression: { fallback: true } } },
    ],
    bufferViews: [
      {
        buffer: 1,
        byteLength: corners.length,
        byteStride: 12,
        extensions: { EXT_meshopt_compression: { buffer: 0, ...packed, ...unpacked } },
      },
      ...otherPlaces.map((place) => ({ buffer: 0, ...place })),
    ],
    accessors: ACCESSORS,
    meshes: MESHES,
    materials: RED,
  };
  return packGlb(json, bytes);
}

type Color = readonly [red: number, green: number, blue: number];

/** A KTX2 texture of one color in the UASTC format of Basis Universal, 4 × 4 pixels large. */
export function makeBasisTexture(color: Color): Buffer {
  // A block of one color begins with a code of 5 bits, and then has 8 bits for each channel.
  let bits = 0b10111n;
  for (const [index, value] of [...color, 255].entries()) {
    bits |= BigInt(value) << BigInt(5 + index * 8);
  }
  const block = Buffer.alloc(16);
  block.writeBigUInt64LE(bits, 0);

  const description = Buffer.alloc(44);
  description.writeUInt32LE(description.length, 0);
  description.writeUInt16LE(2, 8);
  description.writeUInt16LE(40, 10);
  const [uastc, bt709, srgb] = [166, 1, 2];
  description.set([uastc, bt709, srgb, 0, 3, 3, 0, 0, 16], 12);
  description[30] = 127;
  description.writeUInt32LE(0xffffffff, 40);

  const header = Buffer.alloc(104);
  Buffer.from("ab4b5458203230bb0d0a1a0a", "hex").copy(header);
  const fields = [0, 1, 4, 4, 0, 0, 1, 1, 0, header.length, description.length];
  for (const [index, value] of fields.entries()) header.writeUInt32LE(value, 12 + index * 4);
  // Where the block is. It begins at a multiple of 16.
  const { bytes, places } = join([Buffer.concat([header, description]), block]);
  header.writeBigUInt64LE(BigInt(places[1]?.byteOffset ?? 0), 80);
  header.writeBigUInt64LE(BigInt(block.length), 88);
  header.writeBigUInt64LE(BigInt(block.length), 96);
  header.copy(bytes);
  return bytes;
}

/** A square with a texture of one color that is packed with Basis Universal. */
export function basisModel(color: Color): Buffer {
  const { bytes, places } = join([...SQUARE, makeBasisTexture(color)]);
  const json = {
    ...SCENE,
    extensionsUsed: ["KHR_materials_unlit", "KHR_texture_basisu"],
    extensionsRequired: ["KHR_texture_basisu"],
    buffers: [{ byteLength: bytes.length }],
    bufferViews: places.map((place) => ({ buffer: 0, ...place })),
    accessors: ACCESSORS,
    meshes: MESHES,
    materials: TEXTURED,
    textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }],
    images: [{ mimeType: "image/ktx2", bufferView: 3 }],
  };
  return packGlb(json, bytes);
}
