import { formatSize } from "../format.ts";

/**
 * Why an archive or folder is too large, for a person, or null. The page says it before anything is
 * sent, and the server when an upload is opened (AC-U90).
 */
export function explainSize(
  files: readonly { readonly size: number }[],
  maxBytes: number,
): string | null {
  const bytes = files.reduce((sum, { size }) => sum + size, 0);
  if (bytes <= maxBytes) return null;
  return `This has ${formatSize(bytes)}, and an archive or folder may have at most ${formatSize(maxBytes)}. EXTRACT_MAX_BYTES raises the limit.`;
}
