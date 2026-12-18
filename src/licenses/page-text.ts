import { type Token, Tokenizer, TokenizerMode } from "parse5";

import { cleanText, decodeText, isBlank } from "../rules/plain-text.ts";

/** How far into a page its own statement about its encoding is looked for, as browsers do. */
const ENCODING_SCAN_BYTES = 1024;

/**
 * The text of a page or file as plain text, or null when it holds none that can be read. Markup,
 * scripts and styles are gone, and whatever is left is only ever text (AC-L15). `mediaType` may
 * name an encoding, as in the header of a web page.
 */
export function toPlainText(body: Buffer, mediaType: string): string | null {
  const type = mediaTypeOf(mediaType);
  if (type !== "text/html" && type !== "text/plain" && type !== "text/markdown") return null;
  const isHtml = type === "text/html";
  const content = decode(body, encodingOf(mediaType) ?? (isHtml ? encodingInPage(body) : null));
  // No text holds this character, so it is something else under the name of a text.
  if (!isHtml && content.includes("\0")) return null;
  const text = cleanText(isHtml ? htmlToText(content) : content);
  return isBlank(text) ? null : text;
}

/** `text/html; charset=utf-8` → `text/html`. */
export function mediaTypeOf(contentType: string): string {
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
}

function encodingOf(contentType: string): string | null {
  return /;\s*charset\s*=\s*"?([^\s";]+)/i.exec(contentType)?.[1] ?? null;
}

function encodingInPage(body: Buffer): string | null {
  const start = body.toString("latin1", 0, ENCODING_SCAN_BYTES);
  return /<meta[^>]*\scharset\s*=\s*["']?([^\s"'/>;]+)/i.exec(start)?.[1] ?? null;
}

function decode(body: Buffer, encoding: string | null): string {
  if (encoding !== null) {
    try {
      return decodeText(body, encoding);
    } catch (error) {
      // A name that nobody knows says nothing, so the content decides.
      if (!(error instanceof RangeError)) throw error;
    }
  }
  const text = decodeText(body);
  // Old editors wrote the encoding of Windows, where a byte such as that of `©` is no valid UTF-8.
  return text.includes("\uFFFD") ? decodeText(body, "windows-1252") : text;
}

/** What follows the start tag of these is not markup. */
const CONTENT_MODES: ReadonlyMap<string, Tokenizer["state"]> = new Map([
  ["script", TokenizerMode.SCRIPT_DATA],
  ...["style", "xmp", "iframe", "noembed", "noframes", "noscript"].map(
    (name) => [name, TokenizerMode.RAWTEXT] as const,
  ),
  ["title", TokenizerMode.RCDATA],
  ["textarea", TokenizerMode.RCDATA],
  ["plaintext", TokenizerMode.PLAINTEXT],
]);
/** Elements whose content a reader of the page does not see. */
const UNSEEN = new Set("script style title iframe noembed noframes noscript".split(" "));
const PICTURES = new Set(["svg", "math"]);
const PREFORMATTED = new Set("pre textarea xmp plaintext".split(" "));
/** Elements with an empty line around them. */
const PARAGRAPHS = new Set(
  "blockquote dl h1 h2 h3 h4 h5 h6 hr ol p plaintext pre table textarea ul xmp".split(" "),
);
/** Elements that only start on a line of their own. */
const LINES = new Set(
  "address article aside body caption center dd details div dt fieldset figcaption figure footer form header li main nav section summary tr".split(
    " ",
  ),
);
const CELLS = new Set(["td", "th"]);

/**
 * Reads the page as a stream of tags and text, and never builds a tree of it. The page comes from a
 * stranger, and a tree of a page made for it can take minutes and all memory, while this takes time
 * in proportion to the page.
 */
function htmlToText(page: string): string {
  const layout = new TextLayout();
  let unseen: string | null = null;
  let isPicture = false;
  let preformatted = 0;

  const setPicture = (value: boolean): void => {
    isPicture = value;
    tokenizer.inForeignNode = value;
    if (!value) unseen = null;
  };
  const separate = (name: string): void => {
    if (PARAGRAPHS.has(name)) layout.breakLine(2);
    else if (LINES.has(name)) layout.breakLine(1);
    else if (CELLS.has(name)) layout.addSpace();
  };
  const write = ({ chars }: Token.CharacterToken): void => {
    if (unseen === null) layout.write(chars, preformatted > 0);
  };

  const tokenizer = new Tokenizer(
    {},
    {
      onStartTag: ({ tagName: name, selfClosing }) => {
        if (isPicture && (PARAGRAPHS.has(name) || LINES.has(name))) setPicture(false);
        if (PICTURES.has(name) && !selfClosing) setPicture(true);
        const mode = isPicture ? undefined : CONTENT_MODES.get(name);
        if (mode !== undefined) tokenizer.state = mode;
        // Only inside a picture can such an element end in its own tag.
        if (UNSEEN.has(name) && !(isPicture && selfClosing)) unseen ??= name;
        if (unseen !== null) return;
        separate(name);
        if (name === "br") layout.breakLine(1, true);
        if (name === "li") layout.write("- ", false);
        if (PREFORMATTED.has(name)) preformatted += 1;
      },
      onEndTag: ({ tagName: name }) => {
        if (PICTURES.has(name)) setPicture(false);
        if (unseen !== null) {
          if (unseen === name) unseen = null;
          return;
        }
        separate(name);
        if (PREFORMATTED.has(name)) preformatted = Math.max(0, preformatted - 1);
      },
      onCharacter: write,
      onWhitespaceCharacter: write,
      onNullCharacter: () => {},
      onComment: () => {},
      onDoctype: () => {},
      onEof: () => {},
    },
  );
  tokenizer.write(page, true);
  return layout.text();
}

/** Puts text together with at most one empty line and one space between its parts. */
class TextLayout {
  readonly #parts: string[] = [];
  #breaks = 0;
  #hasSpace = false;

  /** Starts a new line, or a new paragraph with 2. `isForced` adds to breaks that wait already. */
  breakLine(count: 1 | 2, isForced = false): void {
    this.#breaks = isForced ? Math.min(2, this.#breaks + count) : Math.max(this.#breaks, count);
    this.#hasSpace = false;
  }

  addSpace(): void {
    this.#hasSpace = true;
  }

  write(text: string, isPreformatted: boolean): void {
    if (isPreformatted) {
      this.#separate();
      this.#parts.push(text);
      return;
    }
    const words = text.replace(/[ \t\n\f\r\u00A0]+/g, " ");
    if (words.startsWith(" ")) this.#hasSpace = true;
    const content = words.trim();
    if (content === "") return;
    this.#separate();
    this.#parts.push(content);
    this.#hasSpace = words.endsWith(" ");
  }

  text(): string {
    return this.#parts.join("").trim();
  }

  #separate(): void {
    const isStart = this.#parts.length === 0;
    if (!isStart && this.#breaks > 0) this.#parts.push("\n".repeat(this.#breaks));
    else if (!isStart && this.#hasSpace) this.#parts.push(" ");
    this.#breaks = 0;
    this.#hasSpace = false;
  }
}
