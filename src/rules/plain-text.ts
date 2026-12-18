const CONTROLS = /(?![\t\n\r])\p{Cc}/gu;
/** The last one is a Braille pattern without dots, which is drawn as a space. */
const INVISIBLE = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/**
 * Text as it may be stored and shown on several lines: without control characters, except line
 * breaks and tabs. Half of a character pair would not survive storage.
 */
export function cleanText(text: string): string {
  return text.toWellFormed().replace(CONTROLS, "");
}

/** Drops what nobody can see: controls, formats such as spaces without width, and fillers. */
export function dropInvisible(text: string): string {
  return text.replace(INVISIBLE, "");
}

/** Whether there is nothing to read. */
export function isBlank(text: string): boolean {
  return dropInvisible(text).trim() === "";
}

/**
 * Decodes as UTF-8 or the given encoding, unless a byte order mark says UTF-16, which Windows
 * editors still write.
 */
export function decodeText(bytes: Uint8Array, encoding = "utf-8"): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  return new TextDecoder(encoding).decode(bytes);
}
