import assert from "node:assert/strict";
import { test } from "node:test";

import sharp from "sharp";

import { describeError, isCrash } from "../../src/previews/render-outcome.ts";

const ended = (code: number | null, signal: NodeJS.Signals | null = null) => ({ code, signal });

test("AC-Q12 only the codes of a crash are the fault of a file on Windows", () => {
  const crashes = [0xc0000005, 0xc000001d, 0xc0000094, 0xc00000fd, 0xc0000374, 0xc0000409];
  for (const code of crashes) {
    assert.equal(isCrash(ended(code), "win32"), true, code.toString(16));
    // Some programs give the same 32 bits as a negative number.
    assert.equal(isCrash(ended(code | 0), "win32"), true, code.toString(16));
    assert.equal(isCrash(ended(code), "linux"), false, code.toString(16));
  }
  // Ctrl-C, a failed start, a missing library, no memory, and ordinary ends.
  for (const code of [0xc000013a, 0xc0000142, 0xc0000135, 0xc0000017, 0, 1, 3, 134]) {
    assert.equal(isCrash(ended(code), "win32"), false, code.toString(16));
  }
});

test("AC-Q12 only the signals of a crash are the fault of a file elsewhere", () => {
  for (const platform of ["linux", "darwin"] as const) {
    for (const signal of ["SIGSEGV", "SIGBUS", "SIGABRT", "SIGILL", "SIGFPE", "SIGTRAP"] as const) {
      assert.equal(isCrash(ended(null, signal), platform), true, signal);
    }
    for (const signal of ["SIGKILL", "SIGTERM", "SIGINT", "SIGHUP"] as const) {
      assert.equal(isCrash(ended(null, signal), platform), false, signal);
    }
    assert.equal(isCrash(ended(1), platform), false);
  }
});

test("AC-Q12 a machine without memory or with a disk error says nothing about the file", () => {
  const lackOfMemory = new RangeError("Array buffer allocation failed");
  for (const error of [
    new Error("VipsImage: out of memory --- size == 381MB"),
    new Error("VipsImage: out of memory -- size == 381MB"),
    new Error("Input buffer has corrupt header: pngload_buffer: out of memory"),
    new Error("gifload_buffer: Out of memory"),
    new Error("heif: Memory allocation error: Unspecified"),
    new Error("std::bad_alloc"),
    Object.assign(new Error("insufficient memory"), { code: "Z_MEM_ERROR" }),
    new Error("jpegload_buffer: Insufficient memory (case 4)\nVipsJpeg: premature end"),
    new Error("vips__file_open\nvips_tracked: out of memory"),
    Object.assign(new Error("Failed to allocate memory"), { code: "ERR_MEMORY_ALLOCATION_FAILED" }),
    lackOfMemory,
    // Reading a font puts its own words before what went wrong.
    new Error("It is not a font that can be read.", { cause: lackOfMemory }),
    Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }),
  ]) {
    assert.equal(describeError(error).type, "error", error.message);
  }
  for (const error of [
    new Error("pngload_buffer: libspng read error"),
    new Error("heif: Memory allocation error: Security limit exceeded"),
    Object.assign(new RangeError("The value is out of range"), { code: "ERR_OUT_OF_RANGE" }),
  ]) {
    assert.equal(describeError(error).type, "failed", error.message);
  }
});

test("AC-Q12 the words of a file do not make its failure one of the machine", async () => {
  const svg = (name: string) =>
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:q="${name}" width="9" height="9"/>`);
  for (const words of [
    "no memory",
    "out of memory",
    // This one puts a whole line of its own into the message.
    "a&#10;vips_tracked: out of memory&#10;b",
    "&#10;Array buffer allocation failed",
  ]) {
    const error = await sharp(svg(words))
      .png()
      .toBuffer()
      .then(
        () => assert.fail("It was drawn."),
        (cause: Error) => cause,
      );
    // It is quoted, or this would test nothing.
    assert.match(error.message, /memory|allocation/);
    assert.equal(describeError(error).type, "failed", error.message);
  }
});

test("a reason is one short line that is safe to print", () => {
  const hostile = new Error(`name \u001b[31m\u2028\u202e${"x".repeat(500)}`);
  const outcome = describeError(hostile);
  const reason = outcome.type === "failed" ? outcome.reason : assert.fail(outcome.type);
  assert.match(reason, /^name \uFFFD\[31m \uFFFDx+\.$/);
  assert.ok(reason.length <= 301);
  assert.deepEqual(describeError(new Error("first line\nsecond line")), {
    type: "failed",
    reason: "first line.",
  });
});
