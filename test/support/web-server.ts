import { once } from "node:events";
import {
  createServer as createPlainServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";

import type { PageReaderOptions } from "../../src/licenses/read-page.ts";
import { TEST_AUTHORITY, TEST_CERTIFICATE, TEST_CERTIFICATE_KEY } from "./test-certificate.ts";

export interface WebServer {
  readonly port: number;
  /** Every request that arrived, in order. */
  readonly requests: readonly IncomingMessage[];
  /** How often something connected, also when it then sent nothing. */
  readonly connections: () => number;
  /** The address of a path on a host name that only `options` can look up. */
  readonly at: (path: string, host?: string) => string;
  /** Lets a reader reach this server, which is on loopback, under any name, and trust it. */
  readonly options: Required<
    Pick<PageReaderOptions, "lookup" | "isAllowedAddress" | "port" | "ca">
  >;
}

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

/**
 * Runs `work` with a web server on loopback, and ends the server and its connections after it. Its
 * certificate is for `license.example` and `next.example`. With `isPlain` it speaks only `http`.
 */
export async function withWebServer(
  answer: Answer,
  work: (server: WebServer) => Promise<void>,
  { isPlain = false } = {},
): Promise<void> {
  const requests: IncomingMessage[] = [];
  let connections = 0;
  const open = new Set<Socket>();
  const onRequest: Answer = (request, response) => {
    requests.push(request);
    answer(request, response);
  };
  const server = isPlain
    ? createPlainServer(onRequest)
    : createServer({ cert: TEST_CERTIFICATE, key: TEST_CERTIFICATE_KEY }, onRequest);
  server.on("connection", (socket: Socket) => {
    connections += 1;
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    // A reader that gives up resets the connection, which is no fault of the test.
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // A test that hangs fails at its limit, and this server does not keep the process alive after it.
  server.unref();
  const { port } = server.address() as AddressInfo;
  try {
    await work({
      port,
      requests,
      connections: () => connections,
      at: (path, host = "license.example") => `https://${host}${path}`,
      options: {
        lookup: async () => ["127.0.0.1"],
        isAllowedAddress: (address) => address === "127.0.0.1",
        port,
        ca: TEST_AUTHORITY,
      },
    });
  } finally {
    server.close();
    // The server itself does not know a connection whose handshake has not ended.
    for (const socket of open) socket.destroy();
    await once(server, "close");
  }
}

/** A page with enough text to be a license. */
export function licensePage(text: string): string {
  return `<html><body><h1>Example License</h1><p>${text}</p><p>${"You may use it in any game. ".repeat(10)}</p></body></html>`;
}

/** Answers with a page as a usual web server does. */
export function sendPage(response: ServerResponse, page: string, type = "text/html"): void {
  response.writeHead(200, { "Content-Type": type }).end(page);
}
