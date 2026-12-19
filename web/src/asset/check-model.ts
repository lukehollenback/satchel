// Looks at a model before the viewer gets it. A file is untrusted, and one of 300 bytes can claim
// so many points that the page would stand still (spec §11, AC-U141).

/** The points that are drawn, with each repetition. Ten million take about a second. */
const MAX_POINTS = 10_000_000;
/** What is made of the file without being in it. */
const MAX_UNPACKED_MIB = 256;

const UNREADABLE = "The file could not be read as a model.";
const CLAIMS_TOO_MUCH = "The model claims more than the file holds, so it was not opened.";
const ELSEWHERE = "so it was not opened. Download the file to open it in another program.";
const TOO_MANY_POINTS = `The model has more than ${MAX_POINTS / 1_000_000} million points, ${ELSEWHERE}`;
const TOO_MUCH_UNPACKED = `The model unpacks to more than ${MAX_UNPACKED_MIB} MiB, ${ELSEWHERE}`;

const MAGIC = "glTF";
const [HEADER_BYTES, CHUNK_HEADER_BYTES] = [12, 8];
const [JSON_CHUNK, BINARY_CHUNK] = [0x4e4f534a, 0x004e4942];
const MESHOPT = ["EXT_meshopt_compression", "KHR_meshopt_compression"] as const;
const INSTANCING = "EXT_mesh_gpu_instancing";

/** How many numbers an element has, by its type. */
const SIZES: ReadonlyMap<unknown, number> = new Map([
  ["SCALAR", 1],
  ["VEC2", 2],
  ["VEC3", 3],
  ["VEC4", 4],
  ["MAT2", 4],
  ["MAT3", 9],
  ["MAT4", 16],
]);
/** How many bytes a number has, by the code that WebGL has for it. */
const NUMBER_BYTES: ReadonlyMap<unknown, number> = new Map([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4],
]);

type Json = Readonly<Record<string, unknown>>;

/** With the sentence for a person. */
class ModelFault extends Error {}

/** Why a model must not be opened, as a sentence for a person, or null. */
export function findModelFault(file: Uint8Array): string | null {
  try {
    checkClaims(readParts(file));
    return null;
  } catch (error) {
    if (error instanceof ModelFault) return error.message;
    throw error;
  }
}

interface Shape {
  readonly geometry?: {
    readonly attributes: { readonly position?: { readonly count: number } };
    readonly index: { readonly count: number } | null;
  };
  /** Of one that is repeated. */
  readonly count?: number;
}

interface Scene {
  traverse(look: (thing: Shape) => void): void;
}

/** The points of what was unpacked. Draco has its own numbers, which no accessor has to tell. */
export function countDrawn(scenes: readonly Scene[]): number {
  let points = 0;
  for (const scene of scenes) {
    scene.traverse(({ geometry, count = 1 }) => {
      points += (geometry?.index?.count ?? geometry?.attributes.position?.count ?? 0) * count;
    });
  }
  return points;
}

/** Why a model that was unpacked must not be drawn, or null. */
export function findSceneFault(scenes: readonly Scene[]): string | null {
  return countDrawn(scenes) > MAX_POINTS ? TOO_MANY_POINTS : null;
}

interface Parts {
  readonly model: Json;
  /** What the file has for its first buffer. */
  readonly binaryBytes: number;
}

function readParts(file: Uint8Array): Parts {
  const text = new TextDecoder();
  if (text.decode(file.subarray(0, MAGIC.length)) !== MAGIC) {
    return { model: parse(text.decode(file)), binaryBytes: 0 };
  }
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let model: Json | undefined;
  let binaryBytes = 0;
  let place = HEADER_BYTES;
  while (place + CHUNK_HEADER_BYTES <= file.length) {
    const [length, type] = [view.getUint32(place, true), view.getUint32(place + 4, true)];
    const content = file.subarray(place + CHUNK_HEADER_BYTES, place + CHUNK_HEADER_BYTES + length);
    if (type === JSON_CHUNK) model = parse(text.decode(content));
    if (type === BINARY_CHUNK) binaryBytes = content.length;
    place += CHUNK_HEADER_BYTES + length;
  }
  if (model === undefined) throw new ModelFault(UNREADABLE);
  return { model, binaryBytes };
}

function parse(text: string): Json {
  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch {
    throw new ModelFault(UNREADABLE);
  }
  return toObject(content);
}

function checkClaims({ model, binaryBytes }: Parts): void {
  const buffers = toList(model.buffers).map(({ uri, byteLength }, index) =>
    uri === undefined && index === 0 ? binaryBytes : toCount(byteLength),
  );
  let unpacked = 0;
  const views = toList(model.bufferViews).map((view) => {
    const packing = packingOf(view);
    const { buffer, byteOffset, byteLength } = packing ?? view;
    assertHeld(toCount(byteOffset, 0) + toCount(byteLength), at(buffers, buffer));
    const stride = toCount(view.byteStride, 0);
    if (packing === undefined) return { length: toCount(byteLength), stride };
    const length = toCount(packing.count) * toCount(packing.byteStride);
    unpacked += length;
    return { length, stride };
  });
  const assertInView = (index: unknown, offset: unknown, count: number, bytes: number): void => {
    const { length, stride } = at(views, index);
    const step = stride === 0 ? bytes : stride;
    const needed = count === 0 ? 0 : step * (count - 1) + bytes;
    assertHeld(toCount(offset, 0) + needed, length);
  };

  const counts = toList(model.accessors).map((accessor) => {
    const { bufferView, byteOffset, componentType, type } = accessor;
    const count = toCount(accessor.count);
    const bytes = find(SIZES, type) * find(NUMBER_BYTES, componentType);
    if (bufferView === undefined) unpacked += count * bytes;
    else assertInView(bufferView, byteOffset, count, bytes);
    if (accessor.sparse !== undefined) {
      const sparse = toObject(accessor.sparse);
      const [indices, values] = [toObject(sparse.indices), toObject(sparse.values)];
      const changed = toCount(sparse.count);
      assertHeld(changed, count);
      const indexBytes = find(NUMBER_BYTES, indices.componentType);
      assertInView(indices.bufferView, indices.byteOffset, changed, indexBytes);
      assertInView(values.bufferView, values.byteOffset, changed, bytes);
    }
    return count;
  });

  if (countPoints(model, counts) > MAX_POINTS) throw new ModelFault(TOO_MANY_POINTS);
  if (unpacked > MAX_UNPACKED_MIB * 2 ** 20) throw new ModelFault(TOO_MUCH_UNPACKED);
}

/** What says how a view is packed with Meshopt, if it is. */
function packingOf({ extensions }: Json): Json | undefined {
  if (extensions === undefined) return undefined;
  const all = toObject(extensions);
  const name = MESHOPT.find((each) => all[each] !== undefined);
  return name && toObject(all[name]);
}

function countPoints(model: Json, counts: readonly number[]): number {
  const meshes = toList(model.meshes).map(({ primitives }) => {
    let points = 0;
    for (const { attributes, indices } of toList(primitives)) {
      const corners = indices ?? toObject(attributes).POSITION;
      if (corners !== undefined) points += at(counts, corners);
    }
    return points;
  });
  let points = 0;
  for (const { mesh, extensions } of toList(model.nodes)) {
    if (mesh === undefined) continue;
    const repeated = extensions === undefined ? undefined : toObject(extensions)[INSTANCING];
    const times = repeated === undefined ? 1 : countRepeated(toObject(repeated), counts);
    points += at(meshes, mesh) * times;
  }
  return points;
}

function countRepeated({ attributes }: Json, counts: readonly number[]): number {
  const all = Object.values(toObject(attributes)).map((index) => at(counts, index));
  return all.reduce((most, count) => Math.max(most, count), 0);
}

function assertHeld(claimed: number, held: number): void {
  if (claimed > held) throw new ModelFault(CLAIMS_TOO_MUCH);
}

function toObject(value: unknown): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ModelFault(UNREADABLE);
  }
  return value as Json;
}

function toList(value: unknown): readonly Json[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ModelFault(UNREADABLE);
  return value.map(toObject);
}

/** A whole number from 0 on. `missing` stands for one that is left out. */
function toCount(value: unknown, missing?: number): number {
  const count = value === undefined ? missing : value;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new ModelFault(UNREADABLE);
  }
  return count;
}

function at<T>(list: readonly T[], index: unknown): T {
  const item = list[toCount(index)];
  if (item === undefined) throw new ModelFault(UNREADABLE);
  return item;
}

function find(sizes: ReadonlyMap<unknown, number>, name: unknown): number {
  const size = sizes.get(name);
  if (size === undefined) throw new ModelFault(UNREADABLE);
  return size;
}
