/** How much of a file `isAnimatedWebp` needs. */
export const WEBP_HEADER_BYTES = 21;

const ANIMATION_FLAG = 0b10;

/** Whether a WebP file has several frames. Only one with the extended header can have them. */
export function isAnimatedWebp(header: Uint8Array): boolean {
  const text = String.fromCharCode(...header.subarray(0, 16));
  const isExtended = /^RIFF.{4}WEBPVP8X$/s.test(text);
  return isExtended && ((header[20] ?? 0) & ANIMATION_FLAG) !== 0;
}
