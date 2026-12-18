const BREAKS = /\r\n|[\t\n\v\f\r\x85\u2028\u2029]/g;
const CONTROLS = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/**
 * Makes untrusted text safe to print on one line of a terminal. Names inside an archive can hold
 * escape sequences, line breaks that fake a second line, or characters that reverse the text.
 */
export function toPrintable(text: string): string {
  return text.replace(BREAKS, " ").replace(CONTROLS, "\uFFFD");
}

/** Ends a message of another program, which often has no period, so that more can follow it. */
export function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
