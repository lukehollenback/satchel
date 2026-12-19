import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { ApiError, addressOf, readBytes, sendPicture } from "../api.ts";
import { lessMotion } from "../library/cells.tsx";
import { previewsOf } from "../library/preview.tsx";
import { keyOfRead } from "../queries.ts";
import { findModelFault } from "./check-model.ts";
import { type AssetFile, FILE_GONE } from "./files.ts";
import type { ModelViewerElement } from "./model-viewer.ts";
import { StageFrame, Unseen } from "./stage-frame.tsx";

export interface ModelStageProps {
  readonly asset: AssetDetailsView;
  readonly file: AssetFile;
}

/** A large model over a slow line takes longer than any other answer. */
const READ_LIMIT_MS = 600_000;

/** Where a file is by its path in the pack, so that a model finds what lies beside it. */
function pathIn(packId: string, path: string): string {
  return `/packs/${packId}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Whether the browser can draw in three dimensions at all. The viewer itself does not tell. */
function hasWebGl(): boolean {
  const context = document.createElement("canvas").getContext("webgl2");
  // A browser has only a few of them at once, and this one is not needed any more.
  context?.getExtension("WEBGL_lose_context")?.loseContext();
  return context !== null;
}

/** A model that can be turned (AC-U96). It is read and looked at before the viewer gets it. */
export function ModelStage({ asset, file }: ModelStageProps) {
  const { packId, kind } = asset;
  const [canDraw] = useState(hasWebGl);
  const path = pathIn(packId, file.path);
  const { data, error } = useQuery({
    queryKey: [path, file.id],
    queryFn: async ({ signal }) => {
      const content = await readBytes(path, signal, READ_LIMIT_MS);
      return { content, fault: findModelFault(content) };
    },
    enabled: canDraw && !file.isMissing,
    // An update of the pack brings a file with another id.
    meta: { isFixed: true },
    // It can be large, and is read anew when it is opened again.
    gcTime: 0,
  });
  if (file.isMissing) return <Unseen kind={kind}>{FILE_GONE}</Unseen>;
  if (!canDraw) {
    return <Unseen kind={kind}>This browser has no WebGL, which it needs to draw a model.</Unseen>;
  }
  if (data === undefined) {
    if (error !== null) return <Unseen kind={kind}>{error.message}</Unseen>;
    return (
      <>
        <StageFrame motion={null} />
        <Loading />
      </>
    );
  }
  if (data.fault !== null) return <Unseen kind={kind}>{data.fault}</Unseen>;
  return <DrawnModel asset={asset} address={addressOf(path)} content={data.content} />;
}

const Loading = () => <p className="quiet loading">Loading the model…</p>;

interface DrawnModelProps {
  readonly asset: AssetDetailsView;
  readonly address: string;
  readonly content: Uint8Array;
}

function DrawnModel({ asset, address, content }: DrawnModelProps) {
  const { name, kind, wantsCapture } = asset;
  const client = useQueryClient();
  const place = useRef<HTMLDivElement>(null);
  const [viewer, setViewer] = useState<ModelViewerElement | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);

  const show = useEffectEvent(async (shown: ModelViewerElement): Promise<void> => {
    // Before it moves, so that the picture is the same each time.
    if (wantsCapture) await capture(client, asset, shown);
    if (!shown.isConnected) return;
    setViewer(shown);
    if (shown.availableAnimations.length > 0 && !lessMotion.matches) {
      void shown.play();
      setIsPlaying(true);
    }
  });

  useEffect(() => {
    let close: (() => void) | null = null;
    let isGone = false;
    const open = async (): Promise<void> => {
      const { closeViewer, createViewer } = await import("./model-viewer.ts");
      if (isGone || place.current === null) return;
      const made = createViewer(
        { name, address, content },
        {
          onShown: (shown) => void show(shown),
          onFailed: (reason) => {
            if (!isGone) setProblem(reason);
          },
        },
      );
      close = () => closeViewer(made);
      place.current.append(made);
    };
    open().catch((error: unknown) => {
      console.warn(error);
      if (!isGone) setProblem("The viewer could not be loaded. Reload the page to try it again.");
    });
    return () => {
      isGone = true;
      close?.();
    };
  }, [address, content, name]);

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
      {viewer === null && <Loading />}
    </>
  );
}

/**
 * Sends a picture of a model that has none yet, and lets the cells show it (AC-U97). It names the
 * revision that was shown, because the asset may have other files by then (AC-U147).
 */
async function capture(
  client: QueryClient,
  { id, revision }: AssetDetailsView,
  viewer: ModelViewerElement,
): Promise<void> {
  const { takePicture } = await import("./model-viewer.ts");
  const picture = await takePicture(viewer);
  if (picture === null) return;
  try {
    await sendPicture(`/assets/${id}/preview?${new URLSearchParams({ revision })}`, picture);
  } catch (error) {
    // The model is shown all the same, and the next one who opens it sends a picture.
    if (error instanceof ApiError) return;
    throw error;
  }
  client.setQueryData<AssetDetailsView>(keyOfRead(`/assets/${id}`), (last) =>
    last?.revision === revision ? { ...last, wantsCapture: false } : last,
  );
  await client.invalidateQueries({ queryKey: previewsOf(id) });
}
