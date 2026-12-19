import type { Size } from "../library/read-preview.ts";

export interface DrawnPicture {
  /** The size of the preview, which can be an enlarged or a reduced one. */
  readonly drawn: Size;
  /** The size of the asset itself, when it is known. */
  readonly own: Size | null;
  readonly isPixelArt: boolean;
}

/** How large `size` gets when it fills the room, as a factor. */
const scaleInto = (size: Size, room: Size): number =>
  Math.min(room.width / size.width, room.height / size.height);

const scaled = ({ width, height }: Size, scale: number): Size => ({
  width: width * scale,
  height: height * scale,
});

/** Whether the preview shows exactly the asset, enlarged by a whole number. */
function isEnlarged(drawn: Size, own: Size): boolean {
  const times = drawn.width / own.width;
  return Number.isInteger(times) && own.height * times === drawn.height;
}

/**
 * The size in which a picture is shown, in pixels of the page. Pixel art takes a whole number of
 * real pixels for each of its own, so that all of them are as large as the others (AC-U93). Some
 * screens have 1.5 or 2 real pixels for one of the page, which is their density.
 */
export function fitPicture(
  { drawn, own, isPixelArt }: DrawnPicture,
  room: Size,
  density: number,
): Size {
  // The frames of an animation can have several sizes, and then only the drawn one counts.
  const size = own !== null && (!isPixelArt || isEnlarged(drawn, own)) ? own : drawn;
  const scale = scaleInto(size, room);
  const times = Math.floor(scale * density);
  if (isPixelArt && times >= 1) return scaled(size, times / density);
  return scaled(size, isPixelArt ? scale : Math.min(scale, 1));
}
