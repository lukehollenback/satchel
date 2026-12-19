/// <reference types="vite/client" />
import { ModelViewerElement } from "@google/model-viewer";
import { $loader } from "@google/model-viewer/lib/three-components/CachingGLTFLoader.js";
import { Renderer } from "@google/model-viewer/lib/three-components/Renderer.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";

import { nameOfFile } from "../words.ts";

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

/** How often a picture is taken again while nothing was drawn yet. */
const MAX_TRIES = 60;

/** The part of the loader of three that is set here. */
interface WithLoader {
  readonly [$loader]: {
    setMeshoptDecoder(decoder: object): void;
    readonly manager: { onError: (url: string) => void };
  };
}

export interface ModelEvents {
  readonly onShown: (viewer: ModelViewerElement) => void;
  /** With a sentence for a person. */
  readonly onFailed: (reason: string) => void;
}

export type { ModelViewerElement };

/** Makes a viewer, which begins to load when it is put into the page. */
export function createViewer(src: string, name: string, events: ModelEvents): ModelViewerElement {
  let hasFailed = false;
  const fail = (reason: string): void => {
    if (hasFailed) return;
    hasFailed = true;
    events.onFailed(reason);
  };
  // The viewer keeps it to itself, and has no other way to a decoder that is in the build.
  const { [$loader]: loader } = Renderer.singleton.loader as unknown as WithLoader;
  loader.setMeshoptDecoder(MeshoptDecoder);
  // A model without its textures is drawn in black or white, and looks as if it had to be so.
  loader.manager.onError = (url) => fail(describeMissing(url));

  const viewer = new ModelViewerElement();
  viewer.alt = name;
  viewer.cameraControls = true;
  viewer.interactionPrompt = "none";
  viewer.touchAction = "pan-y";
  viewer.loading = "eager";
  viewer.addEventListener("load", () => {
    const { x, y, z } = viewer.getDimensions();
    if (Math.max(x, y, z) > 0) {
      if (!hasFailed) events.onShown(viewer);
    } else {
      fail("The file could not be read as a model, or it has nothing in it.");
    }
  });
  viewer.addEventListener("error", (event) => {
    const { detail } = event as unknown as CustomEvent<{ readonly type: string }>;
    fail(
      detail.type === "webglcontextlost"
        ? "The browser stopped drawing the model. Open it again."
        : "The file could not be read as a model.",
    );
  });
  viewer.src = src;
  return viewer;
}

function describeMissing(url: string): string {
  if (url.startsWith("blob:") || url.startsWith("data:")) {
    return "A picture in the model could not be read.";
  }
  const name = decodeURIComponent(nameOfFile(new URL(url, location.href).pathname));
  return `${name} could not be read, and the model needs it.`;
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
