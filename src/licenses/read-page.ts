import { lookup as dnsLookup } from "node:dns/promises";
import { once } from "node:events";
import { type IncomingMessage, request as sendRequest } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import { pipeline } from "node:stream/promises";
import { connect as connectSecurely } from "node:tls";
import { createBrotliDecompress, createGunzip } from "node:zlib";

import manifest from "../../package.json" with { type: "json" };
import { mediaTypeOf } from "./page-text.ts";
import { isPublicAddress } from "./public-address.ts";

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const WEB_PORTS: readonly number[] = [80, 443];
const READABLE_TYPES: ReadonlySet<string> = new Set(["text/html", "text/plain", "text/markdown"]);
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** The answers of a site that wants no programs, or that wants a person to sign in. */
const REFUSALS: ReadonlySet<number> = new Set([401, 402, 403, 407, 429, 451]);

export interface Page {
  /** Where the page was found, after all redirects. */
  readonly url: string;
  /** The type as the site named it, which can include an encoding. */
  readonly mediaType: string;
  /** Unpacked, when the site sent it compressed. */
  readonly body: Buffer;
}

/** Reads one web page. It rejects with one of the two errors below, or with the signal's reason. */
export type PageReader = (url: string, signal: AbortSignal) => Promise<Page>;

/** Gives every network address that a name leads to. */
export type LookupAll = (hostname: string) => Promise<readonly string[]>;

/** The page is not one that Satchel reads. Asking again gives the same answer. */
export class PageRefusedError extends Error {
  /** A sentence for a person. */
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "PageRefusedError";
    this.reason = reason;
  }
}

/** Something went wrong on the way to the page. */
export class PageFailedError extends Error {
  /** A sentence for a person. */
  readonly reason: string;

  constructor(reason: string, options?: ErrorOptions) {
    super(reason, options);
    this.name = "PageFailedError";
    this.reason = reason;
  }
}

/** Everything but the limits is for tests, which have no web. */
export interface PageReaderOptions {
  readonly lookup?: LookupAll;
  /** Whether the reader may connect to a network address. */
  readonly isAllowedAddress?: (address: string) => boolean;
  readonly allowedPorts?: readonly number[];
  readonly maxBytes?: number;
  /** For everything together, from the first lookup to the last byte. */
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
}

/**
 * Makes a reader for web pages whose addresses come from strangers (spec §7.1, AC-L11). It must
 * never reach a device at home, whatever a link, a redirect or a name server says. So it looks the
 * name up itself, connects only to the addresses that it checked, and checks the one that the
 * connection has before it sends anything. It opens each connection itself, because an agent of
 * Node could take a proxy from the environment, which would then connect in its place.
 */
export function createPageReader(options: PageReaderOptions = {}): PageReader {
  const settings: Settings = {
    lookup: options.lookup ?? lookupAll,
    isAllowedAddress: options.isAllowedAddress ?? ((address) => isPublicAddress(address)),
    allowedPorts: options.allowedPorts ?? WEB_PORTS,
    maxBytes: options.maxBytes ?? MAX_PAGE_BYTES,
    timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? MAX_REDIRECTS,
  };
  return async (address, signal) => {
    const deadline = new AbortController();
    const timer = setTimeout(
      () =>
        deadline.abort(
          new PageFailedError(`The page took longer than ${settings.timeoutMs / 1000} seconds.`),
        ),
      settings.timeoutMs,
    );
    const either = AbortSignal.any([signal, deadline.signal]);
    try {
      return await followRedirects(settings, address, either);
    } catch (error) {
      // What breaks when the time is up is only a consequence of that.
      if (either.aborted) throw either.reason;
      if (error instanceof PageRefusedError || error instanceof PageFailedError) throw error;
      throw new PageFailedError("The page could not be read, because the connection failed.", {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

type Settings = Required<PageReaderOptions>;

async function followRedirects(
  settings: Settings,
  address: string,
  signal: AbortSignal,
): Promise<Page> {
  let url = checkAddress(settings, address);
  for (let followed = 0; ; followed += 1) {
    const answer = await visit(settings, url, signal);
    if (!(answer instanceof URL)) return answer;
    if (followed === settings.maxRedirects) {
      throw new PageRefusedError(
        `The address leads on to other addresses more than ${settings.maxRedirects} times.`,
      );
    }
    url = checkAddress(settings, answer.href);
  }
}

/** Parses an address, which also turns every way to write an IP address into the usual one. */
function checkAddress({ allowedPorts }: Settings, address: string): URL {
  const url = URL.parse(address);
  if (!url) throw new PageRefusedError("The address is not a web address.");
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PageRefusedError("The address does not start with http:// or https://.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new PageRefusedError("The address has a user name or a password in it.");
  }
  if (!allowedPorts.includes(portOf(url))) {
    throw new PageRefusedError(`The address has a port that web pages do not use (${url.port}).`);
  }
  return url;
}

function portOf({ port, protocol }: URL): number {
  if (port !== "") return Number(port);
  return protocol === "https:" ? 443 : 80;
}

/** Asks for one address, and gives the page or where it has moved to. */
async function visit(settings: Settings, url: URL, signal: AbortSignal): Promise<Page | URL> {
  const socket = await open(settings, url, signal);
  try {
    const request = sendRequest({
      // With a connection of its own, the request uses no agent.
      createConnection: () => socket,
      host: url.hostname,
      path: `${url.pathname}${url.search}`,
      headers: {
        Host: url.host,
        "User-Agent": `Satchel/${manifest.version}`,
        Accept: [...READABLE_TYPES].join(", "),
        "Accept-Encoding": "gzip, br",
        Connection: "close",
      },
      signal,
    });
    // An error after the answer began also ends the answer, which is where it is noticed.
    request.on("error", () => {});
    request.end();
    const [response] = (await once(request, "response", { signal })) as [IncomingMessage];
    const { statusCode: status = 0, headers } = response;
    if (REDIRECTS.has(status) && headers.location !== undefined) {
      const next = URL.parse(headers.location, url.href);
      if (!next) throw new PageRefusedError("The address leads on to something that is none.");
      return next;
    }
    if (status !== 200) throw new PageRefusedError(describeStatus(status));
    const mediaType = headers["content-type"] ?? "";
    if (!READABLE_TYPES.has(mediaTypeOf(mediaType))) {
      throw new PageRefusedError("The address leads to a file that is not a page of text.");
    }
    return { url: url.href, mediaType, body: await readBody(settings, response, signal) };
  } finally {
    socket.destroy();
  }
}

function describeStatus(status: number): string {
  if (REFUSALS.has(status)) return `The site does not let Satchel read it (${status}).`;
  if (status === 404 || status === 410) return `There is no page at this address (${status}).`;
  if (status >= 500) return `The site answered with an error (${status}).`;
  return `The site answered without the page (${status}).`;
}

/** Opens a connection that is certain to go to an allowed address. Nothing was sent on it yet. */
async function open(settings: Settings, url: URL, signal: AbortSignal): Promise<Socket> {
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const addresses = isIP(host) === 0 ? await lookUp(settings, host, signal) : [host];
  // One address at home is enough to refuse, because a name server can mix them with public ones.
  if (!addresses.every(settings.isAllowedAddress)) throw notPublic();
  signal.throwIfAborted();
  const socket = connect({
    host,
    port: portOf(url),
    autoSelectFamily: true,
    // Node does not call this for an IP address, which is the checked one then.
    lookup: (_host, _options, done) =>
      done(
        null,
        addresses.map((address) => ({ address, family: isIP(address) })),
      ),
  });
  let current = socket;
  const stop = (): void => void current.destroy();
  signal.addEventListener("abort", stop, { once: true });
  // Whoever waits on the socket hears of an error. This is for the moments when nobody does.
  socket.on("error", () => {});
  try {
    await once(socket, "connect", { signal });
    if (!settings.isAllowedAddress(socket.remoteAddress ?? "")) throw notPublic();
    if (url.protocol === "http:") return socket;
    const isName = isIP(host) === 0;
    const secure = connectSecurely({
      socket,
      host,
      ...(isName && { servername: host }),
      // Said here, so that no setting of the environment turns it off.
      rejectUnauthorized: true,
    });
    secure.on("error", () => {});
    current = secure;
    await once(secure, "secureConnect", { signal });
    return secure;
  } catch (error) {
    current.destroy();
    socket.destroy();
    throw error;
  }
}

function notPublic(): PageRefusedError {
  return new PageRefusedError("The address leads to a device that is not on the public internet.");
}

async function lookUp(
  { lookup }: Settings,
  host: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  let addresses: readonly string[];
  try {
    addresses = await untilAborted(lookup(host), signal);
  } catch (cause) {
    throw new PageFailedError(`There is no site with the name "${host}", or it was not found.`, {
      cause,
    });
  }
  if (addresses.length > 0) return addresses;
  throw new PageFailedError(`There is no site with the name "${host}", or it was not found.`);
}

/** The system's lookup cannot be stopped, so this only stops waiting for it. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function lookupAll(hostname: string): Promise<readonly string[]> {
  return (await dnsLookup(hostname, { all: true })).map(({ address }) => address);
}

async function readBody(
  { maxBytes }: Settings,
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Counted after unpacking, because a small answer can hold a page of any size.
  const collect = async (source: AsyncIterable<Buffer>): Promise<void> => {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > maxBytes) throw new PageRefusedError("The page is too large for a license.");
      chunks.push(chunk);
    }
  };
  const encoding = (response.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (encoding === "identity") await pipeline(response, collect, { signal });
  else if (encoding === "gzip") await pipeline(response, createGunzip(), collect, { signal });
  else if (encoding === "br") {
    await pipeline(response, createBrotliDecompress(), collect, { signal });
  } else throw new PageRefusedError("The page is compressed in a way that Satchel cannot read.");
  return Buffer.concat(chunks);
}
