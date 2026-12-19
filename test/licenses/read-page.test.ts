import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { IncomingMessage } from "node:http";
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
/** A test that hangs fails under its own name, and does not hold up all the others. */
const LIMITED = { timeout: 30_000 };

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

test("a page is read as Satchel, and nothing else is told about the person", LIMITED, () =>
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
  ),
);

test(
  "AC-L11 a name that leads to an address that is not public is never connected to",
  LIMITED,
  () =>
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
    ),
);

test("AC-L11 an IP address is refused however it is written, also after a redirect", LIMITED, () =>
  withWebServer(
    (request, response) => {
      response.writeHead(302, { Location: decodeURIComponent(request.url?.slice(1) ?? "") }).end();
    },
    async (server) => {
      const options = {
        ...server.options,
        lookup: async (host: string) => {
          assert.equal(host, "license.example", "an address is not looked up");
          return ["127.0.0.1"];
        },
      };
      let redirects = 0;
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
        // A public one has no certificate for a name either, and can be the router at home.
        "93.184.215.14",
        "[2606:4700:4700::1111]",
      ]) {
        for (const scheme of ["http", "https"]) {
          const url = `${scheme}://${host}/`;
          await assertRefused(read(url, options), /IP address/, url);
          assert.equal(server.connections(), redirects, url);
          // A header holds only plain characters, so the others are written in their encoded form.
          const location = url.replace(/[^ -~]/g, encodeURIComponent);
          const redirect = server.at(`/${encodeURIComponent(location)}`);
          await assertRefused(read(redirect, options), /IP address/, url);
          redirects += 1;
          assert.equal(server.connections(), redirects, url);
        }
      }
      assert.equal(server.requests.length, redirects);
    },
  ),
);

test("AC-L11 each redirect is checked again", LIMITED, () =>
  withWebServer(
    (request, response) => {
      response.writeHead(302, { Location: decodeURIComponent(request.url?.slice(1) ?? "") }).end();
    },
    async (server) => {
      const targets = Object.values(FORBIDDEN_ADDRESSES).flatMap((address) => [
        { location: "http://next.example/", address },
        { location: "https://next.example/", address },
        { location: "//next.example/", address },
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
  ),
);

test("AC-L11 the address that the connection has is checked before anything is sent", LIMITED, () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("Secret.")),
    async (server) => {
      const checked: string[] = [];
      // Stands in for a connection that ends up somewhere else than what was checked first.
      const isAllowedAddress = (address: string): boolean => {
        checked.push(address);
        return checked.length === 1;
      };
      await assertRefused(
        read(server.at("/"), { ...server.options, isAllowedAddress }),
        NOT_PUBLIC,
      );
      assert.deepEqual(checked, ["127.0.0.1", "127.0.0.1"]);
      assert.equal(server.requests.length, 0);
    },
  ),
);

test("AC-L11 only web addresses on the port of https are followed, and no user name", LIMITED, () =>
  withWebServer(
    (_request, response) => {
      response.writeHead(301, { Location: "ftp://license.example/license" }).end();
    },
    async (server) => {
      for (const [url, reason] of [
        [`https://license.example:${server.port}/`, /port/],
        ["https://license.example:80/", /port/],
        ["http://license.example:8080/", /port/],
        ["ftp://license.example/", /http/],
        ["file:///etc/passwd", /http/],
        ["javascript:alert(1)", /http/],
        ["no address", /not a web address/],
        ["http://name@license.example/", /user name/],
        ["https://:secret@license.example/", /user name/],
      ] as const) {
        await assertRefused(read(url, server.options), reason, url);
      }
      assert.equal(server.connections(), 0);
      await assertRefused(read(server.at("/"), server.options), /http/);
      assert.equal(server.requests.length, 1);
    },
  ),
);

test("AC-L11 an http address is read as https, the first one and after a redirect", LIMITED, () =>
  withWebServer(
    (request, response) => {
      if (request.url === "/page") return sendPage(response, licensePage("Found."));
      response.writeHead(301, { Location: "http://next.example/page" }).end();
    },
    async (server) => {
      for (const url of ["http://next.example/page", "http://next.example:80/page"]) {
        const page = await read(url, server.options);
        assert.equal(page.url, "https://next.example/page");
      }
      const page = await read("http://license.example/", server.options);
      assert.equal(page.url, "https://next.example/page");
      assert.equal(server.requests.length, 4);
      assert.ok(server.requests.every(({ socket }) => "encrypted" in socket));
    },
  ),
);

test("AC-L11 a server without a valid certificate for the name receives no request", LIMITED, () =>
  withWebServer(
    (request, response) => {
      if (request.url === "/page") return sendPage(response, licensePage("Secret."));
      response.writeHead(302, { Location: "http://other.example/page" }).end();
    },
    async (server) => {
      const { ca: _, ...unknownAuthority } = server.options;
      for (const [url, options] of [
        ["https://other.example/page", server.options],
        ["http://other.example/page", server.options],
        ["https://license.example/page", unknownAuthority],
        ["http://license.example/page", unknownAuthority],
      ] as const) {
        await assertFailed(read(url, options), /no valid certificate/);
      }
      assert.equal(server.connections(), 4);
      assert.equal(server.requests.length, 0);

      await assertFailed(read(server.at("/"), server.options), /no valid certificate/);
      assert.deepEqual(
        server.requests.map((request) => request.url),
        ["/"],
        "only the server that sent the redirect was asked",
      );
    },
  ),
);

test(
  "AC-L11 a page that exists only over http is for a person, and the reason says so",
  LIMITED,
  async () => {
    await withWebServer(
      (_request, response) => sendPage(response, licensePage("Open to all.")),
      async (server) => {
        await assertFailed(read("http://license.example/", server.options), /only over http/);
        assert.equal(server.connections(), 1);
        assert.equal(server.requests.length, 0);
        const refusing = { ...server.options, port: 9 };
        await assertFailed(read("http://license.example/", refusing), /only over http/);
      },
      { isPlain: true },
    );
    // Some sites answer over https, but only to send everyone back.
    await withWebServer(
      (_request, response) => {
        response.writeHead(301, { Location: "http://license.example/page" }).end();
      },
      async (server) => {
        await assertRefused(read("http://license.example/page", server.options), /only over http/);
        assert.equal(server.requests.length, 1);
      },
    );
  },
);

test(
  "a page is found through redirects, without cookies or a referrer, but not through many",
  LIMITED,
  () =>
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
    ),
);

test("AC-L12 a site that refuses is asked once, and the reason is plain", LIMITED, () =>
  withWebServer(
    (request, response) => {
      const status = Number(request.url?.slice(1));
      response.writeHead(status, { "Content-Type": "text/html" });
      response.end(status === 204 || status === 304 ? undefined : licensePage("Just a moment."));
    },
    async (server) => {
      const cases = [
        [401, /^The page refused with 401\.$/],
        [403, /^The page refused with 403\.$/],
        [429, /^The page refused with 429\.$/],
        [404, /no page at this address \(404\)/],
        [410, /no page at this address \(410\)/],
        [500, /answered with the error 500\./],
        [503, /answered with the error 503\./],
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
  ),
);

test("AC-L12 a server that wants to switch to something else is refused at once", LIMITED, () =>
  withWebServer(
    ({ url, socket }) => {
      const upgrade = url === "/named" ? "Connection: Upgrade\r\nUpgrade: other\r\n" : "";
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${upgrade}\r\n`);
    },
    async (server) => {
      for (const path of ["/named", "/bare"]) {
        await assertRefused(
          read(server.at(path), server.options),
          /without the page \(101\)/,
          path,
        );
      }
    },
  ),
);

test("no reason names a host that a redirect led to", LIMITED, () =>
  withWebServer(
    (_request, response) => {
      response.writeHead(302, { Location: "https://call-this-number.example/" }).end();
    },
    async (server) => {
      const lookup = async (host: string) => {
        if (host === "license.example") return ["127.0.0.1"];
        throw new Error(`queryA ENOTFOUND ${host}`);
      };
      await assert.rejects(
        read(server.at("/"), { ...server.options, lookup }),
        (error) => error instanceof PageFailedError && !/call|number/.test(error.reason),
      );
    },
  ),
);

test("AC-L12 what is not a page of text is refused unread", LIMITED, () =>
  withWebServer(
    (request, response) => {
      const type = decodeURIComponent(request.url?.slice(1) ?? "");
      if (type !== "") response.setHeader("Content-Type", type);
      response.end(licensePage("Text."));
    },
    async (server) => {
      const at = (type: string) => server.at(`/${encodeURIComponent(type)}`);
      for (const type of ["application/pdf", "image/svg+xml", "text/css", "", "nonsense"]) {
        await assertRefused(read(at(type), server.options), /a file that is no text/, type);
      }
      for (const type of ["text/plain", "TEXT/MARKDOWN; charset=utf-8"]) {
        assert.equal((await read(at(type), server.options)).mediaType, type);
      }
    },
  ),
);

const LIMIT = 100_000;

test("a page that never ends is cut off", LIMITED, () =>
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
  ),
);

test("a compressed page that grows is cut off, and a usual one is unpacked", LIMITED, () => {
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
      await assertRefused(read(server.at("/gzip,gzip"), options), /unknown compression/);
      await assertRefused(read(server.at("/zstd"), options), /unknown compression/);
    },
  );
});

/** Text that shrinks to about half of its size, and is the same in each run. */
function makeNoise(size: number): Buffer {
  let text = "";
  for (let block = 0; text.length < size; block += 1) {
    text += createHash("sha256").update(String(block)).digest("hex");
  }
  return Buffer.from(text.slice(0, size));
}

/** Packed bodies from under 60 KB to over 300 KB, by the path that they are served at. */
function packBodies(): ReadonlyMap<string, { readonly encoding: string; readonly body: Buffer }> {
  const params = { [constants.BROTLI_PARAM_QUALITY]: 4 };
  const bodies = new Map<string, { encoding: string; body: Buffer }>();
  for (let size = 100_000; size <= 620_000; size += 20_000) {
    const page = makeNoise(size);
    bodies.set(`/gzip/${size}`, { encoding: "gzip", body: gzipSync(page) });
    bodies.set(`/br/${size}`, { encoding: "br", body: brotliCompressSync(page, { params }) });
  }
  return bodies;
}

// A body that has arrived in full but is not read to its end never says that it is over. That
// happened only at some sizes, so these tests go through many. The limit is small, so that a page
// that hangs is not taken for one that was refused in time.
test("a page that is given up ends at once, however much of it has arrived", LIMITED, async (t) => {
  const bodies = packBodies();
  const { mock } = t.mock.method(IncomingMessage.prototype, "destroy");
  await withWebServer(
    ({ url = "" }, response) => {
      const { encoding, body } = bodies.get(url) ?? assert.fail(url);
      response.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": encoding });
      response.end(body);
    },
    async (server) => {
      const options = { ...server.options, maxBytes: 90_000, timeoutMs: 2000 };
      for (const path of bodies.keys()) {
        await assertRefused(read(server.at(path), options), /too large/, path);
        // Only the answer that a client gets has `req`.
        const closed = mock.calls.filter((call) => "req" in (call.this as IncomingMessage)).at(-1);
        assert.ok(closed?.arguments[0] instanceof PageRefusedError, `${path} was closed`);
        mock.resetCalls();
      }
    },
  );
});

test("a damaged page ends at once, with the damage at its start or its end", LIMITED, async () => {
  const bodies = packBodies();
  await withWebServer(
    ({ url = "" }, response) => {
      const [path = "", place] = url.split("?");
      const { encoding, body } = bodies.get(path) ?? assert.fail(url);
      const damaged = Buffer.from(body);
      const start = Math.floor((damaged.length - 1000) * Number(place));
      damaged.fill(0xff, start, start + 1000);
      response.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": encoding });
      response.end(damaged);
    },
    async (server) => {
      const options = { ...server.options, timeoutMs: 2000 };
      for (const path of bodies.keys()) {
        // In between, brotli does not notice all damage, because it has no checksum.
        for (const place of [0, 1]) {
          const url = server.at(`${path}?${place}`);
          await assertFailed(read(url, options), /The connection to the site failed/);
        }
      }
    },
  );
});

test("a compressed page that breaks off fails at once, and not at its limit", LIMITED, () =>
  withWebServer(
    ({ url = "", socket }, response) => {
      const page = makeNoise(200_000);
      const isGzip = url === "/gzip";
      const body = isGzip ? gzipSync(page) : brotliCompressSync(page);
      const headers = { "Content-Type": "text/html", "Content-Encoding": isGzip ? "gzip" : "br" };
      response.writeHead(200, headers);
      response.write(body.subarray(0, body.length / 2), () => socket.destroy());
    },
    async (server) => {
      for (const path of ["/gzip", "/br"]) {
        await assertFailed(
          read(server.at(path), server.options),
          /The connection to the site failed/,
        );
      }
    },
  ),
);

test("a stop in the middle of a page ends the reading and its connection", LIMITED, async () => {
  const bodies = packBodies();
  for (const isWhole of [false, true]) {
    let stop = new AbortController();
    let closed = deferred();
    await withWebServer(
      ({ url = "", socket }, response) => {
        const { encoding, body } = bodies.get(url) ?? assert.fail(url);
        const { resolve } = closed;
        socket.on("close", resolve);
        response.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": encoding });
        const onSent = (): void => stop.abort(new Error("Stopping."));
        if (isWhole) response.end(body, onSent);
        else response.write(body.subarray(0, body.length / 2), onSent);
      },
      async (server) => {
        for (const path of bodies.keys()) {
          stop = new AbortController();
          closed = deferred();
          const work = read(server.at(path), server.options, stop.signal);
          // A whole page can be read before the stop comes.
          const end = await work.then(
            () => "read",
            (error) => error,
          );
          assert.ok(end === stop.signal.reason || (isWhole && end === "read"), `${path}: ${end}`);
          await closed.promise;
        }
      },
    );
  }
});

test(
  "reading ends at its limit and at a stop, even if the answer never says that it ended",
  LIMITED,
  (t) => {
    const { destroy } = IncomingMessage.prototype;
    // Stands in for any answer that is given up and gives no sign of it. Only a client's has `req`.
    t.mock.method(
      IncomingMessage.prototype,
      "destroy",
      function (this: IncomingMessage, error?: Error) {
        return "req" in this ? this : destroy.call(this, error);
      },
    );
    return withWebServer(
      (_request, response) => {
        response.writeHead(200, { "Content-Type": "text/html" }).write("<p>The first words.");
      },
      async (server) => {
        const limited = { ...server.options, timeoutMs: 200 };
        await assertFailed(read(server.at("/"), limited), /took longer than 0\.2 seconds/);
        const stop = new AbortController();
        const work = read(server.at("/"), server.options, stop.signal);
        setTimeout(() => stop.abort(new Error("Stopping.")), 100);
        await assert.rejects(work, (error) => error === stop.signal.reason);
      },
    );
  },
);

test("a damaged or broken off page is a failure and not half a text", LIMITED, () =>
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
        await assertFailed(
          read(server.at(path), server.options),
          /The connection to the site failed/,
        );
      }
    },
  ),
);

test("a page gets its time in all, and not for each step", LIMITED, () =>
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
  ),
);

test("a reader that is told to stop ends at once with that reason", LIMITED, () => {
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

test("a site that cannot be reached is a failure in plain words", LIMITED, () =>
  withWebServer(
    (_request, response) => response.destroy(),
    async (server: WebServer) => {
      const { options } = server;
      const problem = (code: string) => Object.assign(new Error(`queryA ${code}`), { code });
      const failing = (error: Error) => ({ ...options, lookup: () => Promise.reject(error) });
      // The name servers are asked for both kinds of addresses, and each question has an error.
      const both = (...codes: string[]) => new AggregateError(codes.map(problem));
      const unknown = [problem("ENOTFOUND"), problem("ENODATA"), both("ENOTFOUND", "ENODATA")];
      for (const error of unknown) {
        await assertFailed(read(server.at("/"), failing(error)), /^The site was not found\.$/);
      }
      const silent = [problem("ETIMEOUT"), problem("ESERVFAIL"), both("ENODATA", "ECONNREFUSED")];
      for (const error of [...silent, new Error("It broke.")]) {
        await assertFailed(
          read(server.at("/"), failing(error)),
          /^The name of the site could not be looked up\.$/,
        );
      }
      await assertFailed(
        read(server.at("/"), { ...options, lookup: async () => [] }),
        /was not found/,
      );
      await assertFailed(read(server.at("/"), options), /The connection to the site failed/);
    },
  ),
);

test("AC-L11 no proxy from the environment is used", LIMITED, () =>
  withWebServer(
    (_request, response) => sendPage(response, licensePage("From the proxy.")),
    async (server) => {
      const proxy = `http://127.0.0.1:${server.port}`;
      const reader = new URL("../../src/licenses/read-page.ts", import.meta.url).href;
      // Port 9 of this machine has no server. A proxy would answer in its place.
      const script = `
        import { createPageReader } from ${JSON.stringify(reader)};
        const read = createPageReader({
          lookup: async () => ["127.0.0.1"], isAllowedAddress: () => true, port: 9,
        });
        const signal = new AbortController().signal;
        await read("https://license.example/", signal).then(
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
  ),
);
