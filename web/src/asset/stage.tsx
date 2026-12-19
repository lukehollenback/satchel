import { type ReactNode, useRef, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { lessMotion } from "../library/cells.tsx";
import { Animation, canHavePreview, chooseSize, Picture, usePreview } from "../library/preview.tsx";
import type { LoadedPreview, Size } from "../library/read-preview.ts";
import { KIND_NAMES } from "../words.ts";
import { fitPicture } from "./fit-picture.ts";
import { GROUND_LABELS, type Ground, useGround } from "./ground.ts";
import { useDensity, useRoom } from "./room.ts";

/** The longer side of the place for a picture, in pixels of the page. */
const STAGE_SIDE = 330;

export interface StageProps {
  readonly asset: AssetDetailsView;
}

/** Shows the asset itself, or its kind and why that cannot be done (AC-Q6). */
export function Stage({ asset }: StageProps) {
  const { data, error } = usePreview(asset, chooseSize(asset, STAGE_SIDE));
  if (!canHavePreview(asset)) {
    return <Unseen asset={asset}>There is no picture of this kind of file.</Unseen>;
  }
  if (data?.blob === null) return <Unseen asset={asset}>{data.reason}</Unseen>;
  if (data !== undefined) return <PictureStage asset={asset} preview={data} />;
  return error === null ? (
    <div className="stage" />
  ) : (
    <Unseen asset={asset}>{error.message}</Unseen>
  );
}

interface UnseenProps extends StageProps {
  /** A sentence that says why. */
  readonly children: ReactNode;
}

function Unseen({ asset, children }: UnseenProps) {
  return (
    <div className="stage unseen-asset">
      <b>{KIND_NAMES[asset.kind]}</b>
      <span>{children}</span>
    </div>
  );
}

interface PictureStageProps extends StageProps {
  readonly preview: LoadedPreview;
}

function PictureStage({ asset, preview }: PictureStageProps) {
  const { name, width, height, isPixelArt } = asset;
  const stage = useRef<HTMLDivElement>(null);
  const room = useRoom(stage);
  const density = useDensity();
  const [ground, setGround] = useGround();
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
  return (
    <>
      <div ref={stage} className="stage" data-ground={ground} role="img" aria-label={name}>
        {preview.isAnimated ? (
          <Animation {...picture} isPlaying={isPlaying} />
        ) : (
          <Picture {...picture} />
        )}
      </div>
      <div className="stage-acts">
        <Grounds ground={ground} onChoose={setGround} />
        {preview.isAnimated && (
          <button type="button" className="plain" onClick={() => setIsPlaying(!isPlaying)}>
            {isPlaying ? "Pause" : "Play"}
          </button>
        )}
      </div>
    </>
  );
}

interface GroundsProps {
  readonly ground: Ground;
  readonly onChoose: (ground: Ground) => void;
}

function Grounds({ ground, onChoose }: GroundsProps) {
  const grounds = Object.keys(GROUND_LABELS) as Ground[];
  return (
    <fieldset className="grounds">
      <legend>Background</legend>
      {grounds.map((each) => (
        <button
          key={each}
          type="button"
          aria-pressed={each === ground}
          onClick={() => onChoose(each)}
        >
          {GROUND_LABELS[each]}
        </button>
      ))}
    </fieldset>
  );
}
