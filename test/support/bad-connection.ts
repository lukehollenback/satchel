import { once } from "node:events";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import type { TestContext } from "node:test";

import { deferred } from "./deferred.ts";

/** What happens to a request that begins with `request`: silence once, and lost answers each time. */
type Fault = { readonly request: RegExp } & (
  | { readonly kind: "silent"; readonly afterBytes: number; readonly happened: () => void }
  | { readonly kind: "lost" }
);

export interface BadConnection {
  readonly address: string;
  /**
   * After so many bytes of that request nothing gets through any more in either direction, and
   * nobody is told, as when a computer leaves a wireless network. Resolves once that is so.
   */
  readonly goSilent: (request: RegExp, afterBytes: number) => Promise<void>;
  /**
   * Such requests reach the server, and their connection breaks before the answer does, until it is
   * called off with what this returns. Once is not enough, because Chrome sends a request again by
   * itself when a connection that it used before breaks without an answer.
   */
  readonly loseAnswers: (request: RegExp) => () => void;
}

/** Stands between a browser and the server at `address`, and passes everything on until told. */
export async function openBadConnection(t: TestContext, address: string): Promise<BadConnection> {
  const { hostname, port } = new URL(address);
  const faults: Fault[] = [];
  const sockets = new Set<Socket>();
  const keep = (socket: Socket): void => {
    sockets.add(socket);
    // The other end may be gone at any time.
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  };

  const server = createServer((browser) => {
    const satchel = connect(Number(port), hostname);
    for (const socket of [browser, satchel]) keep(socket);
    let fault: Fault | null = null;
    let bytes = 0;
    browser.on("data", (data) => {
      // A browser sends the next request only after the answer, so it begins with its data.
      if (fault === null) {
        const found = faults.findIndex(({ request }) => request.test(data.toString("latin1")));
        fault = faults[found] ?? null;
        if (fault?.kind === "silent") faults.splice(found, 1);
      }
      bytes += fault === null ? 0 : data.length;
      if (fault?.kind === "silent" && bytes > fault.afterBytes) {
        browser.pause();
        satchel.removeAllListeners("data").pause();
        fault.happened();
        return;
      }
      if (!satchel.write(data)) {
        browser.pause();
        satchel.once("drain", () => browser.resume());
      }
    });
    satchel.on("data", (data) => {
      if (fault?.kind === "lost") {
        browser.resetAndDestroy();
        satchel.destroy();
      } else browser.write(data);
    });
    browser.once("close", () => {
      // The server is not told either when the connection went silent.
      if (fault?.kind !== "silent") satchel.destroy();
    });
    satchel.once("close", () => browser.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, "close");
  });

  return {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    goSilent: (request, afterBytes) => {
      const { promise, resolve } = deferred();
      faults.push({ kind: "silent", request, afterBytes, happened: resolve });
      return promise;
    },
    loseAnswers: (request) => {
      const fault: Fault = { kind: "lost", request };
      faults.push(fault);
      return () => void faults.splice(faults.indexOf(fault), 1);
    },
  };
}
