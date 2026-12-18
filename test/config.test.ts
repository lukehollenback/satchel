import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { loadConfig } from "../src/config.ts";

test("AC-A1 refuses to start without LIBRARY_ROOT and names the variable", () => {
  assert.throws(() => loadConfig({}), /LIBRARY_ROOT/);
});

test("reads defaults and size suffixes", () => {
  const config = loadConfig({ LIBRARY_ROOT: "/library", EXTRACT_MAX_BYTES: "2MiB" });
  // Windows puts the current drive in front of such a path.
  assert.equal(config.libraryRoot, resolve("/library"));
  assert.equal(config.downloadsDir, join(resolve("/library"), "downloads"));
  assert.equal(config.extractMaxBytes, 2 * 1024 * 1024);
  assert.equal(config.extractMaxFiles, 200_000);
  assert.equal(config.jobConcurrency, 2);
  assert.equal(config.sevenZipPath, null);
});

test("defaults the extraction size limit to 20GiB", () => {
  assert.equal(loadConfig({ LIBRARY_ROOT: "/library" }).extractMaxBytes, 20 * 1024 ** 3);
});

test("accepts KiB, GiB and plain byte counts", () => {
  const env = { LIBRARY_ROOT: "/library" };
  assert.equal(loadConfig({ ...env, EXTRACT_MAX_BYTES: "3KiB" }).extractMaxBytes, 3 * 1024);
  assert.equal(loadConfig({ ...env, EXTRACT_MAX_BYTES: "1GiB" }).extractMaxBytes, 1024 ** 3);
  assert.equal(loadConfig({ ...env, EXTRACT_MAX_BYTES: "512" }).extractMaxBytes, 512);
});

test("reads optional overrides", () => {
  const config = loadConfig({
    LIBRARY_ROOT: "/library",
    DATA_DIR: "/var/satchel",
    JOB_CONCURRENCY: "4",
    EXTRACT_MAX_FILES: "10",
    SEVENZIP_PATH: "/usr/bin/7zz",
  });
  assert.equal(config.dataDir, resolve("/var/satchel"));
  assert.equal(config.jobConcurrency, 4);
  assert.equal(config.extractMaxFiles, 10);
  assert.equal(config.sevenZipPath, "/usr/bin/7zz");
});

test("AC-L28 pages are read unless LICENSE_FETCH says false, and nothing else is guessed", () => {
  const env = { LIBRARY_ROOT: "/library" };
  assert.equal(loadConfig(env).licenseFetch, true);
  assert.equal(loadConfig({ ...env, LICENSE_FETCH: "true" }).licenseFetch, true);
  assert.equal(loadConfig({ ...env, LICENSE_FETCH: "false" }).licenseFetch, false);
  for (const value of ["", "no", "0", "FALSE"]) {
    assert.throws(() => loadConfig({ ...env, LICENSE_FETCH: value }), /LICENSE_FETCH/, value);
  }
});

test("rejects a malformed size and names the variable", () => {
  assert.throws(
    () => loadConfig({ LIBRARY_ROOT: "/library", EXTRACT_MAX_BYTES: "lots" }),
    /EXTRACT_MAX_BYTES/,
  );
});

test("rejects a non-positive job concurrency and names the variable", () => {
  assert.throws(
    () => loadConfig({ LIBRARY_ROOT: "/library", JOB_CONCURRENCY: "0" }),
    /JOB_CONCURRENCY/,
  );
});

test("rejects an extract size that is zero or too large to count exactly, naming the variable", () => {
  for (const value of ["0", "0GiB", "99999999999999999999"]) {
    assert.throws(
      () => loadConfig({ LIBRARY_ROOT: "/library", EXTRACT_MAX_BYTES: value }),
      /EXTRACT_MAX_BYTES/,
      value,
    );
  }
});

test("reads the address to listen at", () => {
  const bind = (BIND: string) => loadConfig({ LIBRARY_ROOT: "/library", BIND }).bind;
  assert.deepEqual(loadConfig({ LIBRARY_ROOT: "/library" }).bind, {
    host: "127.0.0.1",
    port: 8480,
  });
  assert.deepEqual(bind("0.0.0.0:80"), { host: "0.0.0.0", port: 80 });
  assert.deepEqual(bind("[::1]:0"), { host: "::1", port: 0 });
  assert.deepEqual(bind("nas.local:8480"), { host: "nas.local", port: 8480 });
  for (const value of ["8480", ":8480", "::1:8480", "[nas]:80", "127.0.0.1", "a:65536", "a:b"]) {
    assert.throws(() => bind(value), /BIND/, value);
  }
});

test("reads the address that people use, and refuses one that is no web address", () => {
  const read = (PUBLIC_BASE_URL: string) =>
    loadConfig({ LIBRARY_ROOT: "/library", PUBLIC_BASE_URL }).publicBaseUrl;
  assert.equal(loadConfig({ LIBRARY_ROOT: "/library" }).publicBaseUrl, "http://localhost:8480");
  assert.equal(read("https://Assets.example.test/"), "https://assets.example.test");
  for (const value of [
    "assets.example.test",
    "ftp://assets.example.test",
    "https://user:secret@assets.example.test",
    "https://assets.example.test?x=1",
    "https://assets.example.test#x",
  ]) {
    assert.throws(() => read(value), /PUBLIC_BASE_URL/, value);
  }
});

test("a secret that is too short is refused without showing it, and an empty password is none", () => {
  const env = { LIBRARY_ROOT: "/library" };
  assert.throws(
    () => loadConfig({ ...env, SIGNING_SECRET: "hunter2" }),
    (error: Error) => /SIGNING_SECRET/.test(error.message) && !error.message.includes("hunter2"),
  );
  const { signingSecret, uiPassword } = loadConfig({ ...env, UI_PASSWORD: "" });
  assert.deepEqual([signingSecret, uiPassword], [null, null]);
  assert.equal(loadConfig({ ...env, UI_PASSWORD: " a " }).uiPassword, " a ");
});
