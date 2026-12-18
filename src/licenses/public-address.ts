import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

import ipaddr from "ipaddr.js";

/** The only part of IPv6 that is given out for the public internet. */
const PUBLIC_IPV6 = ipaddr.parseCIDR("2000::/3");

/**
 * Whether a server at this address is one on the public internet, and not a device at home (spec
 * §7.1). Anything that is not certain counts as not public. `ownNetworks` are the networks that
 * this machine is in, such as `192.168.1.5/24`.
 */
export function isPublicAddress(
  address: string,
  ownNetworks: readonly string[] = listOwnNetworks(),
): boolean {
  if (isIP(address) === 0) return false;
  // An IPv4 address inside an IPv6 one is judged as what it is.
  const parsed = ipaddr.process(address);
  if (parsed.range() !== "unicast") return false;
  if (parsed.kind() === "ipv6" && !parsed.match(PUBLIC_IPV6)) return false;
  return !ownNetworks.some((network) => {
    const [base, bits] = ipaddr.parseCIDR(network);
    // A tunnel can claim the whole internet, which says nothing about who is near.
    return bits > 0 && base.kind() === parsed.kind() && parsed.match(base, bits);
  });
}

/** In IPv6 the devices of a home have public addresses, so only their network tells them apart. */
function listOwnNetworks(): readonly string[] {
  return Object.values(networkInterfaces()).flatMap((addresses) =>
    (addresses ?? []).flatMap(({ cidr }) => cidr ?? []),
  );
}
