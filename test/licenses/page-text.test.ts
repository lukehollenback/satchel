import assert from "node:assert/strict";
import { test } from "node:test";

import { toPlainText } from "../../src/licenses/page-text.ts";

const html = (text: string, type = "text/html"): string | null =>
  toPlainText(Buffer.from(text), type);

test("AC-L15 scripts, styles and markup go, entities are decoded, and lines stay apart", () => {
  const page = `<!DOCTYPE html><html><head><title>Shop</title><style>p { color: red }</style>
    <script>alert("<p>no</p>")</script></head>
    <body onload="steal()"><h1>Example&nbsp;License</h1><p>You may use
    it &amp; change it&mdash;in <b>any</b> game.</p><!-- hidden -->
    <ul><li>Credit us</li><li>No resale</li></ul>
    <noscript>Turn on scripts</noscript><iframe>frame</iframe>
    <table><tr><td>Seats</td><td>1</td></tr></table>
    <p>Show &lt;script&gt;alert(1)&lt;/script&gt; as text.<br>End.</p>
    <script>never closed`;
  assert.equal(
    html(page),
    [
      "Example License",
      "",
      "You may use it & change it\u2014in any game.",
      "",
      "- Credit us",
      "- No resale",
      "",
      "Seats 1",
      "",
      "Show <script>alert(1)</script> as text.",
      "End.",
    ].join("\n"),
  );
});

test("AC-L15 text that is laid out by hand keeps its lines", () => {
  assert.equal(html("<p>Terms</p><pre>a\n  b\n\nc</pre><p>End</p>"), "Terms\n\na\n  b\n\nc\n\nEnd");
});

test("a picture inside a page does not swallow the text after it", () => {
  const picture = `<svg><title/><style/><style>.a{}</style><title>Logo</title><path d="M0 0"/></svg>`;
  assert.equal(html(`${picture}<p>Terms</p>`), "Terms");
  assert.equal(html("<svg><style>.a{}<p>Terms</p>"), "Terms", "a picture that was never closed");
});

test("plain text and Markdown stay as they are, without control characters", () => {
  const text = "# Terms\r\n\r\n<b>Use</b> &amp; change.\n\tNo\u001b[31m resale.\n";
  for (const type of ["text/plain", "text/markdown"]) {
    assert.equal(html(text, type), text.replace("\u001b", ""));
  }
});

test("the encoding comes from a mark, the header or the page, and is guessed last", () => {
  const latin = Buffer.from("\u00a9 2026 \u0093Studio\u0094", "latin1");
  const expected = "\u00a9 2026 \u201cStudio\u201d";
  assert.equal(toPlainText(latin, "text/plain"), expected);
  assert.equal(toPlainText(latin, "text/plain; charset=Windows-1252"), expected);
  assert.equal(toPlainText(Buffer.from(expected), "text/plain; charset=UTF-8"), expected);
  assert.equal(toPlainText(Buffer.from(expected), 'text/plain; charset="nonsense"'), expected);
  assert.equal(toPlainText(Buffer.from(`\uFEFF${expected}`, "utf16le"), "text/plain"), expected);
  const cyrillic = Buffer.from([0xcf, 0xf0, 0xe0, 0xe2, 0xe0]);
  const page = Buffer.concat([Buffer.from('<meta charset="windows-1251"><p>'), cyrillic]);
  assert.equal(toPlainText(page, "text/html"), "\u041f\u0440\u0430\u0432\u0430");
});

test("what holds no readable text gives none", () => {
  for (const text of ["", " \r\n\t", "\uFEFF", "\u0001\u0002"]) {
    assert.equal(html(text, "text/plain"), null, JSON.stringify(text));
    assert.equal(html(`<p>${text}</p><script>x</script>`), null, JSON.stringify(text));
  }
  assert.equal(toPlainText(Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0]), "text/plain"), null);
  for (const type of ["application/pdf", "application/rtf", "image/svg+xml", "text/css"]) {
    assert.equal(html("Some text.", type), null, type);
  }
});

// Each of these would take minutes or all memory in a parser that builds a tree of the page.
test("a page that is made to be slow is read in a moment", () => {
  const size = 2 * 1024 * 1024;
  const fill = (part: (n: number) => string, length: number): string =>
    Array.from({ length: Math.floor(size / length) }, (_, n) => part(n)).join("");
  for (const [name, page] of Object.entries({
    "deep nesting": fill(() => "<div>", 5),
    "open formatting": fill((n) => `<b a${n}><p>`, 12),
    "many attributes": `<p ${fill((n) => `a${n} `, 9)}>`,
    "white space": fill(() => " ", 1),
    "breaks and spaces": fill(() => " <br> ", 6),
    "open brackets": fill(() => "<", 1),
    "open comments": fill(() => "<!--", 4),
    "open entities": fill(() => "&am", 3),
    "unclosed script": `<script>${fill(() => "</scrip", 7)}`,
  })) {
    const started = performance.now();
    html(`${page}<p>End</p>`);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 5000, `${name} took ${Math.round(elapsed)} ms.`);
  }
});
