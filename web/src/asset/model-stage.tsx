import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { ApiError, sendPicture } from "../api.ts";
import { lessMotion } from "../library/cells.tsx";
import { previewsOf } from "../library/preview.tsx";
import { keyOfRead } from "../queries.ts";
import { type AssetFile, FILE_GONE } from "./files.ts";
import type { ModelViewerElement } from "./model-viewer.ts";
import { StageFrame, Unseen } from "./stage-frame.tsx";

export interface ModelStageProps {
  readonly asset: AssetDetailsView;
  readonly file: AssetFile;
}

/** The address of a file by its path in the pack, so that a model finds what lies beside it. */
function addressIn(packId: string, path: string): string {
  return `/api/v1/packs/${packId}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Whether the browser can draw in three dimensions at all. The viewer itself does not tell. */
function hasWebGl(): boolean {
  const context = document.createElement("canvas").getContext("webgl2");
  // A browser has only a few of them at once, and this one is not needed any more.
  context?.getExtension("WEBGL_lose_context")?.loseContext();
  return context !== null;
}

/** A model that can be turned (AC-U96). */
export function ModelStage({ asset, file }: ModelStageProps) {
  const { id, packId, name, kind, wantsCapture } = asset;
  const client = useQueryClient();
  const place = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<ModelViewerElement | null>(null);
  const [problem, setProblem] = useState<string | null>(file.isMissing ? FILE_GONE : null);
  const [isPlaying, setIsPlaying] = useState(false);

  const show = useEffectEvent(async (shown: ModelViewerElement): Promise<void> => {
    // Before it moves, so that the picture is the same each time.
    if (wantsCapture) await capture(client, id, shown);
    if (!shown.isConnected) return;
    setViewer(shown);
    if (shown.availableAnimations.length > 0 && !lessMotion.matches) {
      void shown.play();
      setIsPlaying(true);
    }
  });

  const src = file.isMissing ? null : addressIn(packId, file.path);
  useEffect(() => {
    if (src === null) return;
    let made: ModelViewerElement | null = null;
    let isGone = false;
    const open = async (): Promise<void> => {
      if (!hasWebGl()) {
        setProblem("This browser has no WebGL, which it needs to draw a model.");
        return;
      }
      const { createViewer } = await import("./model-viewer.ts");
      if (isGone || place.current === null) return;
      made = createViewer(src, name, {
        onShown: (shown) => void show(shown),
        onFailed: (reason) => {
          if (!isGone) setProblem(reason);
        },
      });
      place.current.append(made);
    };
    open().catch((error: unknown) => {
      console.warn(error);
      if (!isGone) setProblem("The viewer could not be loaded. Reload the page to try it again.");
    });
    return () => {
      isGone = true;
      made?.remove();
    };
  }, [src, name]);

  if (problem !== null) return <Unseen kind={kind}>{problem}</Unseen>;
  const toggle = (): void => {
    if (isPlaying) viewer?.pause();
    else void viewer?.play();
    setIsPlaying(!isPlaying);
  };
  const canMove = viewer !== null && viewer.availableAnimations.length > 0;
  return (
    <>
      <StageFrame place={place} motion={canMove ? { isPlaying, onToggle: toggle } : null} />
      {viewer === null && <p className="quiet loading">Loading the model…</p>}
    </>
  );
}

/** Sends a picture of a model that has none yet, and lets the cells show it (AC-U97). */
async function capture(client: QueryClient, id: string, viewer: ModelViewerElement): Promise<void> {
  const { takePicture } = await import("./model-viewer.ts");
  const picture = await takePicture(viewer);
  if (picture === null) return;
  try {
    await sendPicture(`/assets/${id}/preview`, picture);
  } catch (error) {
    // The model is shown all the same, and the next one who opens it sends a picture.
    if (error instanceof ApiError) return;
    throw error;
  }
  client.setQueryData<AssetDetailsView>(
    keyOfRead(`/assets/${id}`),
    (last) => last && { ...last, wantsCapture: false },
  );
  await client.invalidateQueries({ queryKey: previewsOf(id) });
}
