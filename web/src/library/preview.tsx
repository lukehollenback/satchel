import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import type { AssetCardView } from "../../../src/api/contract.ts";
import { KIND_NAMES } from "../words.ts";
import { type PreviewSize, readPreview } from "./read-preview.ts";

/** Long enough to scroll back and forth. The server and the browser have them afterwards too. */
const KEPT_MS = 60_000;

/** A preview that is on the disk is there sooner, and then nothing flashes before it. */
const MOMENT_MS = 1000;

/** The smaller one is sharp up to 256 real pixels. An animation is only small, or it loads long. */
function chooseSize({ kind }: AssetCardView, side: number): PreviewSize {
  if (kind === "animation" || kind === "spritesheet") return 256;
  return side * devicePixelRatio > 256 ? 1024 : 256;
}

export interface PreviewProps {
  readonly card: AssetCardView;
  /** The longer side of its place, in pixels of the page. */
  readonly side: number;
  /** An animation shows its first frame otherwise (AC-Q7). */
  readonly isPlaying: boolean;
}

/** The picture of an asset, or its kind and file name when there is none (AC-Q6). */
export function Preview({ card, side, isPlaying }: PreviewProps) {
  const size = chooseSize(card, side);
  const { data, isError } = useQuery({
    queryKey: ["preview", card.id, card.previewKey, size],
    queryFn: ({ signal }) => readPreview(card.id, size, signal),
    enabled: card.previewKey !== null,
    // Another picture has another key.
    meta: { isFixed: true },
    gcTime: KEPT_MS,
    // While the size changes, the picture of the last size stays.
    placeholderData: keepPreviousData,
  });
  if (card.previewKey === null || data === null || isError) return <NoPreview card={card} />;
  if (data === undefined) return <Waiting card={card} />;
  const className = card.isPixelArt ? "pixel-art" : undefined;
  if (!data.isAnimated) return <Picture blob={data.blob} className={className} />;
  return <Animation blob={data.blob} className={className} isPlaying={isPlaying} />;
}

/** Says what will be there when the picture takes longer than a moment (AC-U104). */
function Waiting({ card }: { readonly card: AssetCardView }) {
  const [isLong, setIsLong] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsLong(true), MOMENT_MS);
    return () => clearTimeout(timer);
  }, []);
  return isLong ? <NoPreview card={card} /> : null;
}

function NoPreview({ card: { kind, path } }: { readonly card: AssetCardView }) {
  return (
    <span className="no-preview">
      <b>{KIND_NAMES[kind]}</b>
      <span dir="auto">{path.slice(path.lastIndexOf("/") + 1)}</span>
    </span>
  );
}

interface PictureProps {
  readonly blob: Blob;
  readonly className: string | undefined;
}

// The text alternative of each of these is on the link around it.

function Picture({ blob, className, onLoad }: PictureProps & { readonly onLoad?: () => void }) {
  const show = useCallback(
    (image: HTMLImageElement) => {
      const url = URL.createObjectURL(blob);
      image.src = url;
      return () => URL.revokeObjectURL(url);
    },
    [blob],
  );
  return <img ref={show} alt="" decoding="async" className={className} onLoad={onLoad} />;
}

function Animation({ blob, className, isPlaying }: PictureProps & { readonly isPlaying: boolean }) {
  const [isReady, setIsReady] = useState(false);
  if (!isPlaying && isReady) setIsReady(false);
  return (
    <>
      {/* It stays until the other one can be seen, so that the cell is never empty. */}
      {!(isPlaying && isReady) && <Still blob={blob} className={className} />}
      {isPlaying && <Picture blob={blob} className={className} onLoad={() => setIsReady(true)} />}
    </>
  );
}

/** The first frame. Only a copy of it stands still, because a browser plays each animated image. */
function Still({ blob, className }: PictureProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let isGone = false;
    const draw = async (): Promise<void> => {
      const frame = await createImageBitmap(blob);
      const element = canvas.current;
      if (!isGone && element !== null) {
        element.width = frame.width;
        element.height = frame.height;
        element.getContext("2d")?.drawImage(frame, 0, 0);
      }
      frame.close();
    };
    void draw();
    return () => {
      isGone = true;
    };
  }, [blob]);
  return <canvas ref={canvas} className={className} />;
}
