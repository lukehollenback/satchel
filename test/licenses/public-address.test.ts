import assert from "node:assert/strict";
import { test } from "node:test";

import { isPublicAddress } from "../../src/licenses/public-address.ts";
import { FORBIDDEN_ADDRESSES } from "../support/addresses.ts";

test("AC-L11 only addresses of the public internet count as public", () => {
  for (const address of [
    "8.8.8.8",
    "93.184.215.14",
    "2606:4700:4700::1111",
    "2a00:1450:4001:81b::200e",
    "::ffff:8.8.8.8",
  ]) {
    assert.ok(isPublicAddress(address, []), address);
  }
  for (const [why, address] of Object.entries(FORBIDDEN_ADDRESSES)) {
    assert.ok(!isPublicAddress(address, []), why);
  }
  for (const text of ["", "localhost", "8.8.8", "134744072", "8.8.8.8/32"]) {
    assert.ok(!isPublicAddress(text, []), `"${text}" is no address`);
  }
});

test("AC-L11 a device in a network of this machine is refused, also with a public address", () => {
  const own = ["2a02:8071:aa:1::5/64", "203.0.114.9/24", "0.0.0.0/0", "::/0"];
  assert.ok(!isPublicAddress("2a02:8071:aa:1::1", own));
  assert.ok(!isPublicAddress("203.0.114.1", own));
  assert.ok(!isPublicAddress("::ffff:203.0.114.1", own));
  assert.ok(isPublicAddress("2a02:8071:aa:2::1", own), "the next network is somebody else's");
  assert.ok(isPublicAddress("203.0.115.1", own));
});
