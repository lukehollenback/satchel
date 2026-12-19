import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { Context } from "../context.ts";
import { inSnapshot } from "../db/database.ts";
import { isNotFound } from "../library-files.ts";
import { loadWholeAssets } from "../query/asset-revision.ts";
import { NotFoundError } from "../query/errors.ts";
import type { ShownAsset } from "../query/grouping-decisions.ts";
import {
  findPreviewFailure,
  loadPreviewAsset,
  type PreviewAsset,
  recordPreviewFailure,
} from "../query/previews.ts";
import { splitPath } from "../rules/path-parts.ts";
import { draftPath, previewPath, removeDrafts } from "./cache-files.ts";
import { FileChangedError, readImportedFile } from "./read-file.ts";
import {
  capturedKey,
  PREVIEW_SIZES,
  type PreviewPlan,
  type PreviewSize,
  planPreview,
  previewKey,
} from "./recipes.ts";
import { createRenderer, type Renderer } from "./renderer.ts";
import { Slots } from "./slots.ts";

export type { PreviewSize } from "./recipes.ts";

/** A WebP file, and its name for an `ETag` header, with the quotes that belong to it. */
export interface PreviewFile {
  readonly path: string;
  readonly etag: string;
}

export type PreviewResult = PreviewFile | { readonly failed: string };

export interface PreviewStore {
  /**
   * The preview of an asset, made now if nobody asked for it before. `failed` says for a person
   * why there is none. It rejects when the signal is aborted, when there is no such asset, and when
   * the disk or the machine is the problem.
   */
  get(assetId: string, size: PreviewSize, signal: AbortSignal): Promise<PreviewResult>;
  /**
   * Whether a browser should take a picture of this asset: a model that it can open, and that has
   * none from a browser yet. Until then it is shown by its texture, or not at all.
   */
  wantsCapture(assetId: string): Promise<boolean>;
  /**
   * Keeps the picture that a browser took of a model as it was shown. Rejects with
   * `CaptureOutdatedError` or `CaptureRefusedError`.
   */
  putCaptured(shown: ShownAsset, png: Buffer): Promise<void>;
}

export interface PreviewStoreOptions {
  readonly libraryRoot: string;
  /** Holds nothing but previews. It can be emptied at any time. */
  readonly cacheDir: string;
  /** How many previews are drawn at once. */
  readonly concurrency: number;
  /** Reads with another connection, so that a preview need not wait for an import to commit. */
  readonly reading?: Context;
  readonly renderer?: Renderer;
}

/** What was sent as the picture of a model cannot be used. The message is for a person. */
export class CaptureRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptureRefusedError";
  }
}

/** The model changed since the browser showed it, so the picture may be one of other files. */
export class CaptureOutdatedError extends Error {
  constructor() {
    super("The model changed since it was shown, so its picture was not kept.");
    this.name = "CaptureOutdatedError";
  }
}

/** The formats that the model viewer of the page opens. */
const VIEWABLE_MODELS = new Set(["glb", "gltf"]);
const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_CAPTURED_BYTES = 2 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from("\x89PNG\r\n\x1a\n", "latin1");

/** A preview that is being made, and how many requests wait for it. */
interface Drawing {
  readonly result: Promise<PreviewResult>;
  readonly abort: AbortController;
  waiting: number;
}

export function createPreviewStore(ctx: Context, options: PreviewStoreOptions): PreviewStore {
  const { libraryRoot, cacheDir, concurrency, renderer = createRenderer() } = options;
  const reading = options.reading ?? ctx;
  const slots = new Slots(concurrency);
  const drawings = new Map<string, Drawing>();
  // They are never served, so a disk that cannot be cleaned now is no reason to show no previews.
  // The next start tries again.
  removeDrafts(cacheDir, ctx.newId()).catch(() => {});

  const fileOf = (key: string): PreviewFile => ({
    path: previewPath(cacheDir, key),
    etag: `"${key}"`,
  });

  async function loadAsset(assetId: string): Promise<PreviewAsset> {
    const asset = await loadPreviewAsset(reading, assetId);
    if (!asset) throw new NotFoundError("asset", assetId);
    return asset;
  }

  /** Both are from one moment, or the picture could be kept for files that it does not show. */
  async function loadShownAsset({ assetId, revision }: ShownAsset): Promise<PreviewAsset> {
    const { asset, whole } = await inSnapshot(reading, async (tx) => ({
      asset: await loadPreviewAsset(tx, assetId),
      whole: (await loadWholeAssets(tx, [assetId])).get(assetId),
    }));
    if (!asset || !whole) throw new NotFoundError("asset", assetId);
    if (whole.revision !== revision) throw new CaptureOutdatedError();
    return asset;
  }

  async function findCached(key: string): Promise<PreviewFile | null> {
    const file = fileOf(key);
    try {
      return (await lstat(file.path)).isFile() ? file : null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** Written beside its place first, so that a stop halfway leaves nothing under the final name. */
  async function store(key: string, webp: Buffer): Promise<PreviewFile> {
    const file = fileOf(key);
    const draft = draftPath(file.path, ctx.newId());
    await mkdir(dirname(file.path), { recursive: true });
    try {
      await writeFile(draft, webp, { flush: true });
      await rename(draft, file.path);
    } catch (error) {
      await rm(draft, { force: true });
      throw error;
    }
    return file;
  }

  /** What every request for this key waits for, so the cache is looked at only once as well. */
  async function make(
    key: string,
    {
      assetId,
      asset,
      plan,
      size,
    }: { assetId: string; asset: PreviewAsset; plan: PreviewPlan; size: PreviewSize },
    signal: AbortSignal,
  ): Promise<PreviewResult> {
    const cached = await findCached(key);
    if (cached) return cached;
    const known = await findPreviewFailure(reading, key);
    if (known !== null) return { failed: known };
    const { recipe, isPixelArt } = plan;
    const result = await slots.run(signal, async () => {
      if (plan.files.reduce((sum, file) => sum + file.size, 0) > MAX_SOURCE_BYTES) {
        return { failed: "Its files have more than 128 MiB, which is too much for a preview." };
      }
      const files: Buffer[] = [];
      for (const file of plan.files) {
        signal.throwIfAborted();
        const path = `${asset.packFolder}/${file.path}`;
        files.push(await readImportedFile(libraryRoot, { ...file, path }));
      }
      return renderer.render({ recipe, isPixelArt, size, files }, signal);
    });
    if ("webp" in result) return store(key, result.webp);
    await recordPreviewFailure(ctx, { key, reason: result.failed, assetId });
    return result;
  }

  function start(key: string, work: (signal: AbortSignal) => Promise<PreviewResult>): Drawing {
    const abort = new AbortController();
    const finish = async (): Promise<PreviewResult> => {
      try {
        return await work(abort.signal);
      } finally {
        if (drawings.get(key) === drawing) drawings.delete(key);
      }
    };
    const drawing: Drawing = { result: finish(), abort, waiting: 0 };
    drawings.set(key, drawing);
    // It can fail when nobody waits any more.
    drawing.result.catch(() => {});
    return drawing;
  }

  async function waitFor(key: string, drawing: Drawing, signal: AbortSignal) {
    drawing.waiting += 1;
    let leave: () => void = () => {};
    const left = new Promise<never>((_, reject) => {
      leave = () => reject(signal.reason);
      signal.addEventListener("abort", leave, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await Promise.race([drawing.result, left]);
    } finally {
      signal.removeEventListener("abort", leave);
      drawing.waiting -= 1;
      if (drawing.waiting === 0 && signal.aborted) {
        // Who comes now must not wait for something that is being stopped.
        if (drawings.get(key) === drawing) drawings.delete(key);
        drawing.abort.abort(signal.reason);
      }
    }
  }

  return {
    async get(assetId, size, signal) {
      signal.throwIfAborted();
      const asset = await loadAsset(assetId);
      if (asset.kind === "model") {
        const captured = await findCached(capturedKey(asset, size));
        if (captured) return captured;
      }
      const plan = planPreview(asset);
      if (plan === null) return { failed: "None of its files can be shown as a picture." };
      const key = previewKey(plan, size);
      for (;;) {
        const shared = drawings.get(key);
        const drawing =
          shared ?? start(key, (stop) => make(key, { assetId, asset, plan, size }, stop));
        try {
          return await waitFor(key, drawing, signal);
        } catch (error) {
          if (!(error instanceof FileChangedError) || signal.aborted) throw error;
          // The equal file of another asset is gone. The one that this request is about may be fine.
          if (!shared) return { failed: error.message };
        }
      }
    },

    async wantsCapture(assetId) {
      const asset = await loadAsset(assetId);
      if (asset.kind !== "model") return false;
      if (!asset.files.some((file) => VIEWABLE_MODELS.has(splitPath(file.path).ext))) return false;
      const found = await Promise.all(
        PREVIEW_SIZES.map((size) => findCached(capturedKey(asset, size))),
      );
      return found.includes(null);
    },

    async putCaptured(shown, png) {
      const asset = await loadShownAsset(shown);
      if (asset.kind !== "model") {
        throw new CaptureRefusedError("Only a model can get a preview from the browser.");
      }
      if (png.length > MAX_CAPTURED_BYTES) {
        throw new CaptureRefusedError("The picture has more than 2 MiB.");
      }
      if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        throw new CaptureRefusedError("The picture is not a PNG.");
      }
      for (const size of PREVIEW_SIZES) {
        const key = capturedKey(asset, size);
        if (await findCached(key)) continue;
        const { signal } = new AbortController();
        const request = { recipe: "image", isPixelArt: false, size, files: [png] } as const;
        const result = await slots.run(signal, () => renderer.render(request, signal));
        if ("failed" in result) throw new CaptureRefusedError(result.failed);
        await store(key, result.webp);
      }
    },
  };
}
