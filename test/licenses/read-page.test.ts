import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

import { isPublicAddress } from "../../src/licenses/public-address.ts";
import {
  createPageReader,
  PageFailedError,
  type PageReaderOptions,
  PageRefusedError,
} from "../../src/licenses/read-page.ts";
import { FORBIDDEN_ADDRESSES } from "../support/addresses.ts";
import { deferred } from "../support/deferred.ts";
import { licensePage, sendPage, type WebServer, withWebServer } from "../support/web-server.ts";

const never = new AbortController().signal;

function read(url: string, options: PageReaderOptions, signal = never) {
  return createPageReader(options)(url, signal);
}

async function assertRefused(work: Promise<unknown>, reason: RegExp, about?: string) {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof PageRefusedError, `${about}: ${String(error)}`);
    assert.match(error.reason, reason, about);
    return true;
  });
}

async function assertFailed(work: Promise<unknown>, reason: RegExp) {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof PageFailedError, String(error));
    assert.match(error.reason, reason);
    return true;
  });
}

const NOT_PUBLIC = /not on the public internet/;
/** The address check that Satchel uses, on a machine in no network. */
const isReallyAllowed = (address: string): boolean => isPublicAddress(address, []);

test("a page is read as Satchel, and nothing else is told about the person", () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("Hello."), "Text/HTML; charset=utf-8"),
    async (server) => {
      const page = await read(server.at("/license?v=1#part"), server.options);
      assert.equal(page.url, server.at("/license?v=1#part"));
      assert.equal(page.mediaType, "Text/HTML; charset=utf-8");
      assert.equal(page.body.toString(), licensePage("Hello."));
      const [request] = server.requests;
      assert.deepEqual([request?.method, request?.url], ["GET", "/license?v=1"]);
      assert.match(request?.headers["user-agent"] ?? "", /^Satchel\/\d+\.\d+\.\d+$/);
      assert.deepEqual(Object.keys(request?.headers ?? {}).sort(), [
        "accept",
        "accept-encoding",
        "connection",
        "host",
        "user-agent",
      ]);
    },
  ));

test("AC-L11 a name that leads to an address that is not public is never connected to", () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("Secret.")),
    async (server) => {
      for (const [why, address] of Object.entries(FORBIDDEN_ADDRESSES)) {
        for (const addresses of [[address], ["93.184.215.14", address], [address, "8.8.8.8"]]) {
          const options = {
            ...server.options,
            lookup: async () => addresses,
            isAllowedAddress: isReallyAllowed,
          };
          await assertRefused(read(server.at("/"), options), NOT_PUBLIC, why);
        }
      }
      assert.equal(server.connections(), 0);
    },
  ));

test("AC-L11 an address in the link is checked however it is written, and never looked up", () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("Secret.")),
    async (server) => {
      const options = {
        ...server.options,
        isAllowedAddress: isReallyAllowed,
        lookup: async () => assert.fail("An address is not looked up."),
      };
      for (const host of [
        "127.0.0.1",
        "2130706433",
        "0x7f000001",
        "0x7f.1",
        "0177.0.0.1",
        "127.1",
        "%31%32%37.0.0.1",
        "\uff11\uff12\uff17.0.0.1",
        "0",
        "[::1]",
        "[::]",
        "[::ffff:7f00:1]",
        "[::ffff:127.0.0.1]",
        "[::127.0.0.1]",
        "[64:ff9b::7f00:1]",
        "[fe80::1]",
        "192.168.1.1",
        "169.254.169.254",
      ]) {
        await assertRefused(read(server.at("/", host), options), NOT_PUBLIC, host);
      }
      assert.equal(server.connections(), 0);
    },
  ));

test("AC-L11 each redirect is checked again", () =>
  withWebServer(
    (request, response) => {
      response.writeHead(302, { Location: decodeURIComponent(request.url?.slice(1) ?? "") }).end();
    },
    async (server) => {
      const inBrackets = (address: string): string =>
        address.includes(":") ? `[${address.replace(/%.*/, "")}]` : address;
      const targets = Object.values(FORBIDDEN_ADDRESSES).flatMap((address) => [
        // Once as the address itself, and once as a name that leads to it.
        { location: `http://${inBrackets(address)}:${server.port}/`, address },
        { location: `http://next.example:${server.port}/`, address },
        { location: `//next.example:${server.port}/`, address },
      ]);
      for (const { location, address } of targets) {
        const before = server.requests.length;
        const options = {
          ...server.options,
          lookup: async (host: string) => [host === "next.example" ? address : "127.0.0.1"],
          // The first server stands for a public one. After its answer the real check decides.
          isAllowedAddress: (found: string) =>
            server.requests.length === before || isReallyAllowed(found),
        };
        const url = server.at(`/${encodeURIComponent(location)}`);
        await assertRefused(read(url, options), NOT_PUBLIC, `${location} ${address}`);
        assert.equal(server.requests.length, before + 1, location);
        assert.equal(server.connections(), before + 1, location);
      }
    },
  ));

test("AC-L11 the address that the connection has is checked before anything is sent", () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("Secret.")),
    async (server) => {
      for (const host of ["license.example", "127.0.0.1"]) {
        const checked: string[] = [];
        // Stands in for a connection that ends up somewhere else than what was checked first.
        const isAllowedAddress = (address: string): boolean => {
          checked.push(address);
          return checked.length === 1;
        };
        const work = read(server.at("/", host), { ...server.options, isAllowedAddress });
        await assertRefused(work, NOT_PUBLIC, host);
        assert.deepEqual(checked, ["127.0.0.1", "127.0.0.1"], host);
      }
      assert.equal(server.requests.length, 0);
    },
  ));

test("AC-L11 only http and https on their own ports are followed, and no user name", () =>
  withWebServer(
    (_request, response) => {
      response.writeHead(301, { Location: "ftp://license.example/license" }).end();
    },
    async (server) => {
      const usual = { ...server.options, allowedPorts: undefined };
      for (const [url, reason] of [
        [server.at("/"), /port/],
        ["https://license.example:22/", /port/],
        ["ftp://license.example/", /http/],
        ["file:///etc/passwd", /http/],
        ["javascript:alert(1)", /http/],
        ["no address", /not a web address/],
        ["http://name@license.example/", /user name/],
        ["http://:secret@license.example/", /user name/],
      ] as const) {
        const { allowedPorts: _, ...options } = usual;
        await assertRefused(read(url, options), reason, url);
      }
      assert.equal(server.connections(), 0);
      await assertRefused(read(server.at("/"), server.options), /http/);
      assert.equal(server.requests.length, 1);
    },
  ));

test("a page is found through redirects, without cookies or a referrer, but not through many", () =>
  withWebServer(
    (request, response) => {
      const left = Number(request.url?.slice(1));
      if (left === 0) return sendPage(response, licensePage("Found."));
      response.writeHead(307, { Location: `/${left - 1}`, "Set-Cookie": "seen=1" }).end();
    },
    async (server) => {
      const page = await read(server.at("/5"), server.options);
      assert.equal(page.url, server.at("/0"));
      for (const { headers } of server.requests) {
        assert.deepEqual([headers.cookie, headers.referer], [undefined, undefined]);
      }
      await assertRefused(read(server.at("/6"), server.options), /more than 5/);
      assert.equal(server.requests.length, 12);
    },
  ));

test("AC-L12 a site that refuses is asked once, and the reason is plain", () =>
  withWebServer(
    (request, response) => {
      const status = Number(request.url?.slice(1));
      response.writeHead(status, { "Content-Type": "text/html" });
      response.end(status === 204 || status === 304 ? undefined : licensePage("Just a moment."));
    },
    async (server) => {
      const cases = [
        [401, /does not let Satchel read it \(401\)/],
        [403, /does not let Satchel read it \(403\)/],
        [429, /does not let Satchel read it \(429\)/],
        [404, /no page at this address \(404\)/],
        [410, /no page at this address \(410\)/],
        [500, /answered with an error \(500\)/],
        [503, /answered with an error \(503\)/],
        [202, /without the page \(202\)/],
        [204, /without the page \(204\)/],
        [206, /without the page \(206\)/],
        [304, /without the page \(304\)/],
        [302, /without the page \(302\)/],
      ] as const;
      for (const [status, reason] of cases) {
        await assertRefused(read(server.at(`/${status}`), server.options), reason, `${status}`);
      }
      assert.equal(server.requests.length, cases.length);
    },
  ));

test("AC-L12 what is not a page of text is refused unread", () =>
  withWebServer(
    (request, response) => {
      const type = decodeURIComponent(request.url?.slice(1) ?? "");
      if (type !== "") response.setHeader("Content-Type", type);
      response.end(licensePage("Text."));
    },
    async (server) => {
      const at = (type: string) => server.at(`/${encodeURIComponent(type)}`);
      for (const type of ["application/pdf", "image/svg+xml", "text/css", "", "nonsense"]) {
        await assertRefused(read(at(type), server.options), /not a page of text/, type);
      }
      for (const type of ["text/plain", "TEXT/MARKDOWN; charset=utf-8"]) {
        assert.equal((await read(at(type), server.options)).mediaType, type);
      }
    },
  ));

const LIMIT = 100_000;

test("a page that never ends is cut off", () =>
  withWebServer(
    (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/html" });
      const more = (): void => {
        if (!response.destroyed) response.write("x".repeat(10_000), () => setImmediate(more));
      };
      more();
    },
    async (server) => {
      const options = { ...server.options, maxBytes: LIMIT };
      await assertRefused(read(server.at("/"), options), /too large/);
    },
  ));

test("a compressed page that grows is cut off, and a usual one is unpacked", () => {
  const fastest = { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } };
  const bodies = new Map<string, Buffer>(
    [LIMIT, LIMIT + 1, 50_000_000].flatMap((size) => {
      const body = Buffer.alloc(size, "a");
      return [
        [`/gzip/${size}`, gzipSync(body, { level: 1 })] as const,
        [`/br/${size}`, brotliCompressSync(body, fastest)] as const,
      ];
    }),
  );
  return withWebServer(
    (request, response) => {
      const { url = "" } = request;
      const encoding = url.split("/")[1] ?? "";
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Encoding": encoding });
      response.end(bodies.get(url));
    },
    async (server) => {
      const options = { ...server.options, maxBytes: LIMIT };
      for (const encoding of ["gzip", "br"]) {
        const { body } = await read(server.at(`/${encoding}/${LIMIT}`), options);
        assert.equal(body.length, LIMIT, encoding);
        for (const size of [LIMIT + 1, 50_000_000]) {
          const work = read(server.at(`/${encoding}/${size}`), options);
          await assertRefused(work, /too large/, `${encoding} ${size}`);
        }
      }
      await assertRefused(read(server.at("/gzip,gzip"), options), /compressed/);
      await assertRefused(read(server.at("/zstd"), options), /compressed/);
    },
  );
});

test("a damaged or broken off page is a failure and not half a text", () =>
  withWebServer(
    (request, response) => {
      response.writeHead(200, {
        "Content-Type": "text/plain",
        ...(request.url === "/damaged" ? { "Content-Encoding": "gzip" } : { "Content-Length": 99 }),
      });
      response.write("Half of it.");
      if (request.url === "/damaged") response.end();
      else setImmediate(() => response.destroy());
    },
    async (server) => {
      for (const path of ["/damaged", "/cut"]) {
        await assertFailed(read(server.at(path), server.options), /could not be read/);
      }
    },
  ));

test("a page gets its time in all, and not for each step", () =>
  withWebServer(
    (request, response) => {
      if (request.url === "/silent") return;
      response.writeHead(200, { "Content-Type": "text/plain" });
      // Something always arrives, so a limit for each step would never end it.
      const drip = setInterval(() => response.write("."), 10);
      response.on("close", () => clearInterval(drip));
    },
    async (server) => {
      const options = { ...server.options, timeoutMs: 150 };
      for (const path of ["/silent", "/slow"]) {
        await assertFailed(read(server.at(path), options), /took longer/);
      }
      const lookup = () => new Promise<readonly string[]>(() => {});
      await assertFailed(read(server.at("/"), { ...options, lookup }), /took longer/);
    },
  ));

test("a reader that is told to stop ends at once with that reason", () => {
  const reached = deferred();
  return withWebServer(
    () => reached.resolve(),
    async (server) => {
      const stop = new AbortController();
      const reason = new Error("Satchel is stopping.");
      const work = read(server.at("/"), server.options, stop.signal);
      await Promise.all([
        assert.rejects(work, reason),
        reached.promise.then(() => stop.abort(reason)),
      ]);
      await assert.rejects(read(server.at("/"), server.options, stop.signal), reason);
      assert.equal(server.requests.length, 1);
    },
  );
});

test("a site that cannot be reached is a failure in plain words", () =>
  withWebServer(
    (_request, response) => response.destroy(),
    async (server: WebServer) => {
      const unknown = async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      };
      const { options } = server;
      await assertFailed(read(server.at("/"), { ...options, lookup: unknown }), /no site/);
      await assertFailed(read(server.at("/"), { ...options, lookup: async () => [] }), /no site/);
      await assertFailed(read(server.at("/"), options), /could not be read/);
      // This server speaks no TLS, so the certificate cannot be checked.
      const secure = server.at("/").replace("http:", "https:");
      await assertFailed(read(secure, options), /could not be read/);
    },
  ));

test("AC-L11 no proxy from the environment is used", () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("From the proxy.")),
    async (server) => {
      const proxy = `http://127.0.0.1:${server.port}`;
      const reader = new URL("../../src/licenses/read-page.ts", import.meta.url).href;
      // Port 9 of this machine has no server. A proxy would answer in its place.
      const script = `
        import { createPageReader } from ${JSON.stringify(reader)};
        const read = createPageReader({
          lookup: async () => ["127.0.0.1"], isAllowedAddress: () => true, allowedPorts: [9],
        });
        const signal = new AbortController().signal;
        await read("http://license.example:9/", signal).then(
          () => console.log("read"),
          (error) => console.log(error.name),
        );`;
      const { stdout } = await promisify(execFile)(
        process.execPath,
        ["--input-type=module", "--eval", script],
        {
          env: {
            ...process.env,
            NODE_USE_ENV_PROXY: "1",
            HTTP_PROXY: proxy,
            http_proxy: proxy,
            HTTPS_PROXY: proxy,
            NO_PROXY: "",
            no_proxy: "",
          },
        },
      );
      assert.equal(stdout.trim(), "PageFailedError");
      assert.equal(server.connections(), 0);
    },
  ));
