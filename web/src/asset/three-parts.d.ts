// The package has no types. These are the parts of it that the viewer uses.

declare module "three/examples/jsm/libs/meshopt_decoder.module.js" {
  export const MeshoptDecoder: object;
}

declare module "three/examples/jsm/loaders/GLTFLoader.js" {
  interface NamedPart {
    /** Left out for one that is in the model itself. */
    readonly uri?: string;
  }

  /** Reads one model. */
  export interface GLTFParser {
    readonly json: {
      readonly buffers: readonly NamedPart[];
      readonly images: readonly NamedPart[];
    };
    loadBuffer(index: number): Promise<ArrayBuffer>;
    /** Gives null for one that could not be read. */
    loadTextureImage(texture: number, image: number, loader: object): Promise<object | null>;
  }

  /** What was read, with the things of three in it. */
  export interface Gltf {
    readonly scenes: readonly { traverse(look: (thing: object) => void): void }[];
  }

  export type Plugin = (parser: GLTFParser) => object;

  export class GLTFLoader {
    dracoLoader: object | null;
    ktx2Loader: object | null;
    meshoptDecoder: object | null;
    pluginCallbacks: Plugin[];
    register(plugin: Plugin): this;
    parseAsync(content: ArrayBuffer, folder: string): Promise<Gltf>;
  }
}
