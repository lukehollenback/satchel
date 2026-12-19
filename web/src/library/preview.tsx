import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import type { AssetCardView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { isViewableModel, KIND_NAMES, nameOfFile } from "../words.ts";
import { type PreviewSize, readPreview, type Size } from "./read-preview.ts";

/** Long enough to scroll back and forth. The server and the browser have them afterwards too. */
const KEPT_MS = 60_000;

/** A preview that is on the disk is there sooner, and then nothing flashes before it. */
const MOMENT_MS = 1000;

/** The smaller one is sharp up to 256 real pixels. An animation is only small, or it loads long. */
export function chooseSize({ kind }: AssetCardView, side: number): PreviewSize {
  if (kind === "animation" || kind === "spritesheet") return 256;
  return side * devicePixelRatio > 256 ? 1024 : 256;
}

/** Whether there can be a picture. A browser may have taken one of a model (spec §8). */
export function canHavePreview({ kind, path, previewKey }: AssetCardView): boolean {
  return previewKey !== null || (kind === "model" && isViewableModel(path));
}

/** Reads the picture of an asset, unless it is known that there is none or it is not wanted yet. */
export function usePreview(card: AssetCardView, size: PreviewSize, isWanted = true) {
  return useQuery({
    queryKey: [...previewsOf(card.id), card.previewKey, size],
    queryFn: ({ signal }) => readPreview(card.id, size, signal),
    enabled: isWanted && canHavePreview(card),
    // Another picture has another key, except that of a model, which `previewsOf` is for.
    meta: { isFixed: true },
    gcTime: KEPT_MS,
    // While the size changes, the picture of the last size stays.
    placeholderData: keepPreviousData,
  });
}

/** The start of the keys of all pictures of an asset. */
export const previewsOf = (assetId: string) => ["preview", assetId] as const;

export interface PreviewProps {
  readonly card: AssetCardView;
  /** The longer side of its place, in pixels of the page. */
  readonly side: number;
  /** An animation shows its first frame otherwise (AC-Q7). */
  readonly isPlaying: boolean;
}

/** The picture of an asset, or its kind and file name when there is none (AC-Q6). */
export function Preview(props: PreviewProps) {
  // Nothing is kept for what has no picture, which can be most of a pack.
  if (!canHavePreview(props.card)) return <NoPreview card={props.card} />;
  return <ReadPreview {...props} />;
}

function ReadPreview({ card, side, isPlaying }: PreviewProps) {
  const { data, isError } = usePreview(card, chooseSize(card, side));
  if (data?.blob === null || isError) return <NoPreview card={card} />;
  if (data === undefined) return <Waiting card={card} />;
  const className = card.isPixelArt ? "pixel-art" : undefined;
  if (!data.isAnimated) return <Picture blob={data.blob} className={className} />;
  return <Animation blob={data.blob} className={className} isPlaying={isPlaying} />;
}

/** Says what will be there when the picture takes longer than a moment (AC-U104). */
function Waiting({ card }: { readonly card: AssetCardView }) {
  return useMoment() ? <NoPreview card={card} /> : null;
}

/** Whether something takes so long that a person has to be told what is missing (AC-U104). */
export function useMoment(): boolean {
  const [isLong, setIsLong] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsLong(true), MOMENT_MS);
    return () => clearTimeout(timer);
  }, []);
  return isLong;
}

function NoPreview({ card: { kind, path } }: { readonly card: AssetCardView }) {
  return (
    <span className="no-preview">
      <b>
        <Glyph name={kind} />
        {KIND_NAMES[kind]}
      </b>
      <span dir="auto">{nameOfFile(path)}</span>
    </span>
  );
}

export interface PictureProps {
  readonly blob: Blob;
  readonly className?: string | undefined;
  readonly style?: Partial<Size> | undefined;
  /** Told when it can be seen, with the size that the file has. */
  readonly onReady?: ((size: Size) => void) | undefined;
}

// The text alternative of each of these is on what is around it.

export function Picture({ blob, className, style, onReady }: PictureProps) {
  const show = useCallback(
    (image: HTMLImageElement) => {
      const url = URL.createObjectURL(blob);
      image.src = url;
      return () => URL.revokeObjectURL(url);
    },
    [blob],
  );
  return (
    <img
      ref={show}
      alt=""
      decoding="async"
      className={className}
      style={style}
      onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) =>
        onReady?.({ width, height })
      }
    />
  );
}

export interface AnimationProps extends PictureProps {
  readonly isPlaying: boolean;
}

export function Animation({ isPlaying, onReady, ...picture }: AnimationProps) {
  const [isReady, setIsReady] = useState(false);
  if (!isPlaying && isReady) setIsReady(false);
  return (
    <>
      {/* It stays until the other one can be seen, so that the cell is never empty. */}
      {!(isPlaying && isReady) && <Still {...picture} onReady={onReady} />}
      {isPlaying && (
        <Picture
          {...picture}
          onReady={(size) => {
            setIsReady(true);
            onReady?.(size);
          }}
        />
      )}
    </>
  );
}

/** The first frame. Only a copy of it stands still, because a browser plays each animated image. */
function Still({ blob, className, style, onReady }: PictureProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const tell = useEffectEvent((size: Size) => onReady?.(size));
  useEffect(() => {
    let isGone = false;
    const draw = async (): Promise<void> => {
      const frame = await createImageBitmap(blob);
      const element = canvas.current;
      if (!isGone && element !== null) {
        element.width = frame.width;
        element.height = frame.height;
        element.getContext("2d")?.drawImage(frame, 0, 0);
        tell({ width: frame.width, height: frame.height });
      }
      frame.close();
    };
    void draw();
    return () => {
      isGone = true;
    };
  }, [blob]);
  return <canvas ref={canvas} className={className} style={style} />;
}
