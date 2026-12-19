/// <reference types="vite/client" />
import { ModelViewerElement } from "@google/model-viewer";
import {
  $loader,
  CachingGLTFLoader,
} from "@google/model-viewer/lib/three-components/CachingGLTFLoader.js";
import { Renderer } from "@google/model-viewer/lib/three-components/Renderer.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { GLTFLoader, type GLTFParser, type Gltf } from "three/examples/jsm/loaders/GLTFLoader.js";

import { nameOfFile } from "../words.ts";
import { findSceneFault } from "./check-model.ts";

// Only loaded with the first model, because it is larger than all of the pages (AC-U96).

/** Where the build puts what unpacks Draco and KTX2. */
declare const DECODERS_PATH: string;

declare global {
  interface Window {
    /** The viewer reads its options here each time that one is made. */
    ModelViewerElement?: object;
  }
}

window.ModelViewerElement = {
  dracoDecoderLocation: DECODERS_PATH,
  ktx2TranscoderLocation: DECODERS_PATH,
};

const UNREADABLE = "The file could not be read as a model.";

/** How often a picture is taken again while nothing was drawn yet. */
const MAX_TRIES = 60;

interface SharedLoader extends GLTFLoader {
  load(address: string, onLoad: (model: Gltf) => void, _: unknown, onError: OnError): void;
}

type OnError = (error: unknown) => void;

// All viewers share one loader, which keeps what it read by the address, also a model that lacks a
// part and one that failed. So each viewer has an address of its own, and what is opened under it is
// read here, from bytes that were looked at. Nothing of one model can reach another (AC-U140).
const shared = (Renderer.singleton.loader as unknown as { readonly [$loader]: SharedLoader })[
  $loader
];
const opened = new Map<string, () => Promise<Gltf>>();
let lastNumber = 0;

shared.load = (address, onLoad, _, onError) => {
  // Without one, the viewer was closed before it began, and nobody waits for it.
  opened.get(address)?.().then(onLoad, onError);
};

export interface ModelSource {
  /** The name for who cannot see it. */
  readonly name: string;
  /** Of the file in its pack, so that what lies beside it is found. */
  readonly address: string;
  readonly content: Uint8Array;
}

export interface ModelEvents {
  readonly onShown: (viewer: ModelViewerElement) => void;
  /** With a sentence for a person. */
  readonly onFailed: (reason: string) => void;
}

export type { ModelViewerElement };

/** What keeps a model from being shown, as a sentence for a person. */
class ModelProblem extends Error {}

/** Makes a viewer, which begins to read the model when it is put into the page. */
export function createViewer(source: ModelSource, events: ModelEvents): ModelViewerElement {
  let hasFailed = false;
  const fail = (reason: string): void => {
    if (hasFailed) return;
    hasFailed = true;
    events.onFailed(reason);
  };
  lastNumber += 1;
  const address = `${source.address}#${lastNumber}`;
  opened.set(address, async () => {
    try {
      return await readModel(source);
    } catch (error) {
      // The viewer tells only that it failed, and not why.
      fail(error instanceof ModelProblem ? error.message : UNREADABLE);
      throw error;
    }
  });

  const viewer = new ModelViewerElement();
  viewer.alt = source.name;
  viewer.cameraControls = true;
  viewer.interactionPrompt = "none";
  viewer.touchAction = "pan-y";
  viewer.loading = "eager";
  viewer.addEventListener("load", () => {
    // It comes all the same, and the model would be an empty box (AC-U140).
    if (hasLostGraphics()) {
      fail("Reload the page to see the model.");
      return;
    }
    const { x, y, z } = viewer.getDimensions();
    if (Math.max(x, y, z) > 0) {
      if (!hasFailed) events.onShown(viewer);
    } else {
      fail("The file could not be read as a model.");
    }
  });
  viewer.addEventListener("error", (event) => {
    const { detail } = event as unknown as CustomEvent<{ readonly type: string }>;
    fail(detail.type === "webglcontextlost" ? "Open the model again to see it." : UNREADABLE);
  });
  viewer.src = address;
  return viewer;
}

/** All viewers draw with one graphics context, which the browser can take away and give back. */
function hasLostGraphics(): boolean {
  const { canRender, threeRenderer } = Renderer.singleton;
  return !canRender || threeRenderer.getContext().isContextLost();
}

/** Takes a viewer out of the page, and frees what it holds. */
export function closeViewer(viewer: ModelViewerElement): void {
  const { src } = viewer;
  viewer.remove();
  if (src === null) return;
  opened.delete(src);
  void CachingGLTFLoader.delete(src);
}

async function readModel({ address, content }: ModelSource): Promise<Gltf> {
  const loader = new GLTFLoader();
  loader.dracoLoader = shared.dracoLoader;
  loader.ktx2Loader = shared.ktx2Loader;
  // The viewer has no other way to one that is in the build.
  loader.meshoptDecoder = MeshoptDecoder;
  loader.pluginCallbacks = [...shared.pluginCallbacks];
  const missing: (string | undefined)[] = [];
  loader.register((parser) => noteMissing(parser, missing));
  const folder = address.slice(0, address.lastIndexOf("/") + 1);
  const model = await loader.parseAsync(content.buffer as ArrayBuffer, folder);
  // A model without its textures is drawn in black or white, and looks as if it had to be so.
  if (missing.length > 0) throw new ModelProblem(describeMissing(missing[0]));
  const fault = findSceneFault(model.scenes);
  if (fault !== null) throw new ModelProblem(fault);
  return model;
}

/** The parser goes on without a texture that it cannot read, and does not say which file it lacks. */
function noteMissing(parser: GLTFParser, missing: (string | undefined)[]): object {
  const { buffers, images } = parser.json;
  const loadTextureImage = parser.loadTextureImage.bind(parser);
  parser.loadTextureImage = async (texture, image, loader) => {
    const found = await loadTextureImage(texture, image, loader);
    if (found === null) missing.push(images[image]?.uri);
    return found;
  };
  const loadBuffer = parser.loadBuffer.bind(parser);
  parser.loadBuffer = async (index) => {
    try {
      return await loadBuffer(index);
    } catch (cause) {
      throw new ModelProblem(describeMissing(buffers[index]?.uri), { cause });
    }
  };
  return { name: "satchel-missing-parts" };
}

function describeMissing(uri: string | undefined): string {
  if (uri === undefined || /^(blob|data):/i.test(uri)) {
    return "A part of the model could not be read.";
  }
  return `${nameOfFile(decode(uri))} could not be read, and the model needs it.`;
}

/** Many programs write the name of a file as it is, and then a percent sign begins no code. */
function decode(uri: string): string {
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}

const nextFrame = (): Promise<unknown> => new Promise((resolve) => requestAnimationFrame(resolve));

/**
 * Takes a picture of what the viewer shows, or null when it shows nothing. A slow computer tells
 * that a model is there before it drew it, and the first picture is the one that Satchel keeps.
 */
export async function takePicture(viewer: ModelViewerElement): Promise<Blob | null> {
  for (let tries = 0; tries < MAX_TRIES && viewer.isConnected; tries += 1) {
    const picture = await viewer.toBlob({ mimeType: "image/png", idealAspect: true });
    if (!(await isEmpty(picture))) return picture;
    await nextFrame();
  }
  // Who closed the model does not miss it.
  if (viewer.isConnected) console.warn(`Nothing was drawn for a picture of ${viewer.alt}.`);
  return null;
}

async function isEmpty(picture: Blob): Promise<boolean> {
  const image = await createImageBitmap(picture);
  const { width, height } = image;
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (context === null) throw new Error("The browser gives no place to draw on.");
  context.drawImage(image, 0, 0);
  image.close();
  const { data } = context.getImageData(0, 0, width, height);
  // Each pixel has four values, and the last one says whether it can be seen.
  return !data.some((value, index) => index % 4 === 3 && value > 0);
}
