import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { PageReaderOptions } from "../../src/licenses/read-page.ts";

export interface WebServer {
  readonly port: number;
  /** Every request that arrived, in order. */
  readonly requests: readonly IncomingMessage[];
  /** How often something connected, also when it then sent nothing. */
  readonly connections: () => number;
  /** The address of a path on a host name that only `options` can look up. */
  readonly at: (path: string, host?: string) => string;
  /** Lets a reader reach this server, which is on loopback, under any name. */
  readonly options: PageReaderOptions;
}

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

/** Runs `work` with a web server on loopback, and ends the server and its connections after it. */
export async function withWebServer(
  answer: Answer,
  work: (server: WebServer) => Promise<void>,
): Promise<void> {
  const requests: IncomingMessage[] = [];
  let connections = 0;
  const server = createServer((request, response) => {
    requests.push(request);
    answer(request, response);
  });
  server.on("connection", (socket) => {
    connections += 1;
    // A reader that gives up resets the connection, which is no fault of the test.
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    await work({
      port,
      requests,
      connections: () => connections,
      at: (path, host = "license.example") => `http://${host}:${port}${path}`,
      options: {
        lookup: async () => ["127.0.0.1"],
        isAllowedAddress: (address) => address === "127.0.0.1",
        allowedPorts: [80, 443, port],
      },
    });
  } finally {
    server.closeAllConnections();
    server.close();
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
