import { decodeText } from "../../../src/rules/plain-text.ts";

/** The server refuses more than this (spec §7.1). */
export const MAX_TEXT_BYTES = 1024 * 1024;
const REPLACEMENT = "\ufffd";
/** What no text has, but nearly every other file. */
const BINARY = /[^\P{Cc}\t\n\f\r\x80-\x9f]/u;

export type TextFile = { readonly text: string } | { readonly problem: string };

/** Reads a license text that a person chose, or says why it is none (AC-U33). */
export async function readTextFile(file: File): Promise<TextFile> {
  if (file.size > MAX_TEXT_BYTES) return { problem: "This file is larger than 1 MiB." };
  const text = decodePlainText(new Uint8Array(await file.arrayBuffer()));
  if (text === null) {
    return {
      problem: "This file holds no plain text. Open it, copy its text and paste it here.",
    };
  }
  return { text };
}

/** Null when the bytes are no plain text. */
export function decodePlainText(bytes: Uint8Array): string | null {
  let text = decodeText(bytes);
  // Before it was UTF-8, most text was written as Windows still does it at times.
  if (text.includes(REPLACEMENT)) text = decodeText(bytes, "windows-1252");
  return BINARY.test(text) ? null : text;
}
