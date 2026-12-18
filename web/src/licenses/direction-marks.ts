/** Characters that nobody sees and that turn the text after them: marks, embeddings, overrides, isolates. */
const DIRECTIONS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Writes each character that changes the direction of text as its code, such as "[U+202E]". With it
 * a text from outside could read as something that it does not say (AC-U75).
 */
export function markDirections(text: string): string {
  return text.replace(DIRECTIONS, (character) => {
    const code = character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
    return `[U+${code}]`;
  });
}
