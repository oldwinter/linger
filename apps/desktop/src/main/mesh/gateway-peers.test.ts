import { expect, it } from "vitest";

import { isAllowedMeshPeerIp } from "./gateway.js";

it("accepts only Tailscale IPs (and optional loopback) as mesh peers", () => {
  expect(isAllowedMeshPeerIp("100.64.0.1")).toBe(true);
  expect(isAllowedMeshPeerIp("::ffff:100.127.255.254")).toBe(true);
  expect(isAllowedMeshPeerIp("fd7a:115c:a1e0::42")).toBe(true);
  expect(isAllowedMeshPeerIp("127.0.0.1", true)).toBe(true);
  expect(isAllowedMeshPeerIp("127.0.0.1", false)).toBe(false);
  expect(isAllowedMeshPeerIp("192.168.1.50")).toBe(false);
  expect(isAllowedMeshPeerIp("10.0.0.5")).toBe(false);
  expect(isAllowedMeshPeerIp("8.8.8.8")).toBe(false);

  // Opt-in LAN mode allows RFC 1918 IPv4 and IPv6 ULA peers while still
  // rejecting public internet and proxy TUN fake-IP ranges.
  expect(
    isAllowedMeshPeerIp("192.168.1.50", {
      allowLan: true,
      allowLoopback: false,
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("::ffff:10.0.0.5", {
      allowLan: true,
      allowLoopback: false,
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("172.16.20.4", {
      allowLan: true,
      allowLoopback: false,
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("fd12:3456::9", {
      allowLan: true,
      allowLoopback: false,
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("198.18.0.1", {
      allowLan: true,
      allowLoopback: false,
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("8.8.8.8", { allowLan: true, allowLoopback: false }),
  ).toBe(false);
});
