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
  const [size, limit] = [formatSize(bytes), formatSize(maxBytes)];
  // A little too much is often written like the limit itself.
  const has = size === limit ? "This has" : `This has ${size},`;
  return `${has} more than the limit of ${limit}. EXTRACT_MAX_BYTES raises it.`;
}
