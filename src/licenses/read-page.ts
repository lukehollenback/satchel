import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { type ClientRequest, type IncomingMessage, request as sendRequest } from "node:http";
import { connect, isIP, type Socket } from "node:net";
import { addAbortSignal, type Readable, type Transform } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { connect as connectSecurely } from "node:tls";
import { createBrotliDecompress, createGunzip } from "node:zlib";

import manifest from "../../package.json" with { type: "json" };
import { mediaTypeOf } from "./page-text.ts";
import { isPublicAddress } from "./public-address.ts";

const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const HTTPS_PORT = 443;
/** How long one kind of address may come after the other. Some home routers never answer for one. */
const OTHER_ADDRESSES_MS = 1000;
/** For one question to a name server. The second try takes twice as long. */
const NAME_SERVER_LIMITS = { timeout: 2000, tries: 2 };
const READABLE_TYPES: ReadonlySet<string> = new Set(["text/html", "text/plain", "text/markdown"]);
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** What Node says about a certificate that is not valid for the name, or from nobody it knows. */
const CERTIFICATE_PROBLEM =
  /^(CERT_|ERR_TLS_CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_(GET|VERIFY|DECRYPT|DECODE)_)/;
const NOT_FOUND = "The site was not found.";
/** What a name server says about a name that does not exist, or that has no address. */
const UNKNOWN_NAME: ReadonlySet<unknown> = new Set(["ENOTFOUND", "ENODATA"]);
const ONLY_HTTP = "The page seems to exist only over http.";
/** The answers of a site that wants no programs, or that wants a person to sign in. */
const REFUSALS: ReadonlySet<number> = new Set([401, 402, 403, 407, 429, 451]);

export interface Page {
  /** Where the page was found, after all redirects. It always starts with `https`. */
  readonly url: string;
  /** The type as the site named it, which can include an encoding. */
  readonly mediaType: string;
  /** Unpacked, when the site sent it compressed. */
  readonly body: Buffer;
}

/** Reads one web page. It rejects with one of the two errors below, or with the signal's reason. */
export type PageReader = (url: string, signal: AbortSignal) => Promise<Page>;

/** Gives every network address that a name leads to. After an abort nobody waits for the answer. */
export type LookupAll = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>;

/** The page is not one that Satchel reads. Asking again gives the same answer. */
export class PageRefusedError extends Error {
  /** A sentence for a person. It names no host, because a stranger can choose one. */
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.name = "PageRefusedError";
    this.reason = reason;
  }
}

/** Something went wrong on the way to the page. */
export class PageFailedError extends Error {
  /** A sentence for a person. It names no host, because a stranger can choose one. */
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
  /** Where the server is, in place of the port of https. */
  readonly port?: number;
  /** The certificate authority to trust, in place of those that everyone trusts. */
  readonly ca?: string;
  readonly maxBytes?: number;
  /** For everything together, from the first lookup to the last byte. */
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
}

/**
 * Makes a reader for web pages whose addresses come from strangers (spec §7.1, AC-L11). Whatever a
 * link, a redirect or a name server says, it should get nothing from a device at home. Two checks see
 * to that, and each covers what the other cannot. A request is only sent to a server that proves the
 * name in the address with a certificate, which a router and most devices at home cannot. One with a
 * public name of its own can, for example a network storage, and is stopped when its address is not
 * public or in a network of this machine. For that the reader looks the name up itself, connects
 * only to addresses that it checked, and checks the one that the connection has. It opens each
 * connection itself, because an agent of Node could take a proxy from the environment, which would
 * then connect in its place.
 */
export function createPageReader(options: PageReaderOptions = {}): PageReader {
  const settings: Settings = {
    lookup: options.lookup ?? lookupAll,
    isAllowedAddress: options.isAllowedAddress ?? ((address) => isPublicAddress(address)),
    port: options.port ?? HTTPS_PORT,
    ca: options.ca,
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
      // Ends in time whatever happens below. The same signal closes the connection there.
      return await untilAborted(followRedirects(settings, address, either), either);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof PageRefusedError || error instanceof OnlyHttpError) throw error;
      // What breaks when the time is up is only a consequence of that.
      if (deadline.signal.aborted) throw deadline.signal.reason;
      if (error instanceof PageFailedError) throw error;
      throw new PageFailedError("The connection to the site failed.", {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The address is one of `http`, and nothing answers for it over `https`. */
class OnlyHttpError extends PageFailedError {
  constructor(options: ErrorOptions) {
    super(ONLY_HTTP, options);
  }
}

type Settings = Required<Omit<PageReaderOptions, "ca">> & { readonly ca: string | undefined };

/** An address to visit, always over `https`. */
interface Step {
  readonly url: URL;
  /** Whether the link said `http`. */
  readonly wasHttp: boolean;
}

async function followRedirects(
  settings: Settings,
  address: string,
  signal: AbortSignal,
): Promise<Page> {
  let step = checkAddress(address);
  for (let followed = 0; ; followed += 1) {
    const answer = await visit(settings, step, signal);
    if (!(answer instanceof URL)) return answer;
    if (followed === settings.maxRedirects) {
      throw new PageRefusedError(`The address leads on more than ${settings.maxRedirects} times.`);
    }
    const next = checkAddress(answer.href);
    // Such a site sends everyone back from https, and would do so each time.
    if (next.wasHttp && next.url.href === step.url.href) throw new PageRefusedError(ONLY_HTTP);
    step = next;
  }
}

/** Parses an address, which also turns every way to write an IP address into the usual one. */
function checkAddress(address: string): Step {
  const url = URL.parse(address);
  if (!url) throw new PageRefusedError("The address is not a web address.");
  const wasHttp = url.protocol === "http:";
  if (!wasHttp && url.protocol !== "https:") {
    throw new PageRefusedError("The address does not start with http:// or https://.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new PageRefusedError("The address has a user name or a password in it.");
  }
  // This also drops the port when it is the usual one of either.
  url.protocol = "https:";
  if (url.port !== "") {
    throw new PageRefusedError(`The port ${url.port} is not one for web pages.`);
  }
  if (isIP(url.hostname.replace(/^\[(.*)\]$/, "$1")) !== 0) {
    throw new PageRefusedError("The address has an IP address in place of a name.");
  }
  return { url, wasHttp };
}

/** Asks for one address, and gives the page or where it has moved to. */
async function visit(settings: Settings, step: Step, signal: AbortSignal): Promise<Page | URL> {
  const { url } = step;
  const socket = await open(settings, step, signal);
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
    const response = await receive(request, signal);
    const { statusCode: status = 0, headers } = response;
    if (REDIRECTS.has(status) && headers.location !== undefined) {
      const next = URL.parse(headers.location, url.href);
      if (!next) throw new PageRefusedError("The address leads on to one that is not valid.");
      return next;
    }
    if (status !== 200) throw new PageRefusedError(describeStatus(status));
    const mediaType = headers["content-type"] ?? "";
    if (!READABLE_TYPES.has(mediaTypeOf(mediaType))) {
      throw new PageRefusedError("The address leads to a file that is no text.");
    }
    return { url: url.href, mediaType, body: await readBody(settings, response, signal) };
  } finally {
    socket.destroy();
  }
}

/** Waits for the answer. One that wants to speak something else comes as an event of its own. */
async function receive(request: ClientRequest, signal: AbortSignal): Promise<IncomingMessage> {
  const answered = new AbortController();
  const waiting = { signal: AbortSignal.any([signal, answered.signal]) };
  try {
    const [response] = await Promise.race([
      once(request, "response", waiting),
      once(request, "upgrade", waiting),
    ]);
    return response as IncomingMessage;
  } finally {
    answered.abort();
  }
}

function describeStatus(status: number): string {
  if (REFUSALS.has(status)) return `The page refused with ${status}.`;
  if (status === 404 || status === 410) return `There is no page at this address (${status}).`;
  if (status >= 500) return `The site answered with the error ${status}.`;
  return `The site answered without the page (${status}).`;
}

/**
 * Opens a connection to a server that has proved the name in the address, at an allowed network
 * address. No request was sent on it yet.
 */
async function open(
  settings: Settings,
  { url: { hostname: host }, wasHttp }: Step,
  signal: AbortSignal,
): Promise<Socket> {
  const addresses = await lookUp(settings, host, signal);
  // One address at home is enough to refuse, because a name server can mix them with public ones.
  if (!addresses.every(settings.isAllowedAddress)) throw notPublic();
  signal.throwIfAborted();
  const socket = connect({
    host,
    port: settings.port,
    autoSelectFamily: true,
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
    const secure = connectSecurely({
      socket,
      host,
      servername: host,
      ...(settings.ca !== undefined && { ca: settings.ca }),
      // Said here, so that no setting of the environment turns it off.
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
    secure.on("error", () => {});
    current = secure;
    await once(secure, "secureConnect", { signal });
    return secure;
  } catch (error) {
    current.destroy();
    socket.destroy();
    if (error instanceof PageRefusedError) throw error;
    if (CERTIFICATE_PROBLEM.test(String((error as NodeJS.ErrnoException).code))) {
      // Often this passes, for example with a wrong clock or the sign-in page of a hotel.
      throw new PageFailedError("The site has no valid certificate.", { cause: error });
    }
    throw wasHttp ? new OnlyHttpError({ cause: error }) : error;
  }
}

function notPublic(): PageRefusedError {
  return new PageRefusedError("The address is not on the public internet.");
}

async function lookUp(
  { lookup }: Settings,
  host: string,
  signal: AbortSignal,
): Promise<readonly string[]> {
  let addresses: readonly string[];
  try {
    addresses = await lookup(host, signal);
  } catch (cause) {
    // The name servers are asked for both kinds of addresses, and each question can fail.
    const errors: readonly unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
    const isUnknown = errors.every((error) =>
      UNKNOWN_NAME.has((error as NodeJS.ErrnoException).code),
    );
    throw new PageFailedError(
      isUnknown ? NOT_FOUND : "The name of the site could not be looked up.",
      { cause },
    );
  }
  if (addresses.length > 0) return addresses;
  throw new PageFailedError(NOT_FOUND);
}

/** Stops waiting for work that may not stop by itself. */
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

/**
 * Asks the name servers of the system. The lookup that programs usually use cannot be stopped, and
 * Node does not exit before it ends, so a silent name server would hold up the end of a command.
 */
async function lookupAll(hostname: string, signal: AbortSignal): Promise<readonly string[]> {
  // A signal that was aborted before tells nobody, so the questions would never be taken back.
  signal.throwIfAborted();
  const resolver = new Resolver(NAME_SERVER_LIMITS);
  const stop = (): void => resolver.cancel();
  signal.addEventListener("abort", stop, { once: true });
  const found: string[] = [];
  const collect = async (answer: Promise<string[]>): Promise<void> => {
    found.push(...(await answer));
  };
  const answers = [collect(resolver.resolve4(hostname)), collect(resolver.resolve6(hostname))];
  const waiting = new AbortController();
  try {
    // Many sites have addresses of only one kind, so one answer is enough.
    await Promise.any(answers);
    const late = sleep(OTHER_ADDRESSES_MS, undefined, { signal: waiting.signal });
    await Promise.race([Promise.allSettled(answers), late]);
    // A copy, so that nothing is added after the caller has checked the addresses.
    return [...found];
  } finally {
    waiting.abort();
    resolver.cancel();
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Gives the body, unpacked. Whatever ends the reading early also closes the answer. Nothing else
 * would, because one that has arrived in full but is not read to its end never ends by itself.
 * That is why this is no `pipeline`, which waits for that end.
 */
async function readBody(
  { maxBytes }: Settings,
  response: IncomingMessage,
  signal: AbortSignal,
): Promise<Buffer> {
  const unpacker = createUnpacker(response.headers["content-encoding"]);
  const body: Readable = unpacker === null ? response : response.pipe(unpacker);
  // A pipe passes on no errors, and an answer that breaks off would leave the unpacker waiting.
  response.on("error", (error) => body.destroy(error));
  addAbortSignal(signal, body);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      // Counted after unpacking, because a small answer can hold a page of any size.
      size += chunk.length;
      if (size > maxBytes) throw new PageRefusedError("The page is too large for a license.");
      chunks.push(chunk);
    }
  } catch (error) {
    response.destroy(error instanceof Error ? error : undefined);
    throw error;
  }
  return Buffer.concat(chunks);
}

/** Null when the body is not compressed. */
function createUnpacker(encoding = "identity"): Transform | null {
  switch (encoding.trim().toLowerCase()) {
    case "identity":
      return null;
    case "gzip":
      return createGunzip();
    case "br":
      return createBrotliDecompress();
    default:
      throw new PageRefusedError("The page has an unknown compression.");
  }
}
