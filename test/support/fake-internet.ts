// Loaded with `--import` into a real `satchel`, so that its own page reader can be tested without
// the web. It stands in for the name servers, the networks of this machine and the way to the one
// address of this internet, where a server of the test answers.

import dns from "node:dns/promises";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net, { type NetConnectOpts } from "node:net";
import os, { type NetworkInterfaceInfo } from "node:os";

export interface FakeInternet {
  /** Every name leads to this address, and each connection seems to have it. */
  readonly address?: string;
  /** Where a name server of the test is, on loopback. It is then asked for the addresses. */
  readonly nameServerPort?: number;
  /** The port on loopback where the server behind the address is. */
  readonly port?: number;
  /** The network that this machine seems to be in, such as `203.0.114.5/24`. */
  readonly network?: string;
  /** A file that gets a line for each connection that was tried. */
  readonly log: string;
}

const { address, nameServerPort, port, network, log } = JSON.parse(
  process.env.SATCHEL_FAKE_INTERNET ?? "",
) as FakeInternet;

dns.Resolver = class extends dns.Resolver {
  constructor(...options: ConstructorParameters<typeof dns.Resolver>) {
    super(...options);
    if (nameServerPort !== undefined) {
      this.setServers([`127.0.0.1:${nameServerPort}`]);
      return;
    }
    this.resolve4 = (async () => [address]) as unknown as typeof this.resolve4;
    this.resolve6 = (async () => []) as unknown as typeof this.resolve6;
  }
};

const { connect } = net;
net.connect = ((options: NetConnectOpts) => {
  appendFileSync(log, `${"port" in options ? options.port : ""}\n`);
  const socket = connect({ host: "127.0.0.1", port: port ?? 0 });
  Object.defineProperty(socket, "remoteAddress", { value: address });
  return socket;
}) as typeof net.connect;

os.networkInterfaces = () =>
  network === undefined ? {} : { home: [{ cidr: network } as NetworkInterfaceInfo] };

syncBuiltinESMExports();
