import { useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { lessMotion } from "../library/cells.tsx";
import {
  Animation,
  canHavePreview,
  chooseSize,
  Picture,
  useMoment,
  usePreview,
} from "../library/preview.tsx";
import type { LoadedPreview, Size } from "../library/read-preview.ts";
import { soundOf, viewableModelOf } from "./files.ts";
import { fitPicture } from "./fit-picture.ts";
import { ModelStage } from "./model-stage.tsx";
import { useDensity, useRoom } from "./room.ts";
import { SoundStage } from "./sound-stage.tsx";
import { StageFrame, Unseen } from "./stage-frame.tsx";

/** The longer side of the place for a picture, in pixels of the page. */
const STAGE_SIDE = 330;

export interface StageProps {
  readonly asset: AssetDetailsView;
}

/** Shows the asset itself, or its kind and why that cannot be done (AC-Q6). */
export function Stage({ asset }: StageProps) {
  const [sound, model] = [soundOf(asset), viewableModelOf(asset)];
  if (sound !== undefined) return <SoundStage asset={asset} file={sound} />;
  if (model !== undefined) {
    // A model of other files is another one, and asks for a new picture.
    const files = asset.files.map(({ id }) => id).join();
    return <ModelStage key={files} asset={asset} file={model} />;
  }
  return <PreviewStage asset={asset} />;
}

function PreviewStage({ asset }: StageProps) {
  const { kind } = asset;
  const { data, error } = usePreview(asset, chooseSize(asset, STAGE_SIDE));
  if (!canHavePreview(asset)) {
    return <Unseen kind={kind}>There is no picture of this kind of file.</Unseen>;
  }
  if (data?.blob === null) return <Unseen kind={kind}>{data.reason}</Unseen>;
  if (data !== undefined) return <PictureStage asset={asset} preview={data} />;
  return error === null ? <Waiting kind={kind} /> : <Unseen kind={kind}>{error.message}</Unseen>;
}

function Waiting({ kind }: Pick<AssetDetailsView, "kind">) {
  if (!useMoment()) return <div className="stage" />;
  return <Unseen kind={kind}>The picture is not there yet.</Unseen>;
}

interface PictureStageProps extends StageProps {
  readonly preview: LoadedPreview;
}

function PictureStage({ asset, preview }: PictureStageProps) {
  const { name, width, height, isPixelArt } = asset;
  const stage = useRef<HTMLDivElement>(null);
  const room = useRoom(stage);
  const density = useDensity();
  const [isPlaying, setIsPlaying] = useState(!lessMotion.matches);
  const [drawn, setDrawn] = useState<Size | null>(null);
  const own = width && height ? { width, height } : null;
  const size = room && drawn && fitPicture({ drawn, own, isPixelArt }, room, density);
  const picture = {
    blob: preview.blob,
    // It is not seen before its size is known, so it does not jump.
    className: `${isPixelArt ? "pixel-art" : ""}${size ? "" : " unready"}`,
    style: size ?? undefined,
    onReady: setDrawn,
  };
  const motion = { isPlaying, onToggle: () => setIsPlaying(!isPlaying) };
  return (
    <StageFrame place={stage} label={name} motion={preview.isAnimated ? motion : null}>
      {preview.isAnimated ? (
        <Animation {...picture} isPlaying={isPlaying} />
      ) : (
        <Picture {...picture} />
      )}
    </StageFrame>
  );
}
