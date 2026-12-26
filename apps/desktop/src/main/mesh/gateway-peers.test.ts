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

  // Virtual LAN mode (EasyTier / ZeroTier / WireGuard / NetBird / Nebula)
  // NEVER widens allowLan=false into blanket RFC 1918 / ULA access: peers must
  // match a discovered VPN interface CIDR subnet or an exact configured VPN IP.
  expect(
    isAllowedMeshPeerIp("192.168.1.50", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnCidrs: ["10.126.126.2/24"],
      allowedVpnIps: ["10.200.0.9"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("10.126.126.9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnCidrs: ["10.126.126.2/24"],
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("10.126.127.9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnCidrs: ["10.126.126.2/24"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("10.126.126.9", {
      allowLan: false,
      allowVpn: false,
      allowLoopback: false,
      allowedVpnCidrs: ["10.126.126.2/24"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("10.126.126.2", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("10.200.0.9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnIps: ["10.200.0.9"],
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("10.200.0.10", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnIps: ["10.200.0.9"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("fd12:3456::9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnIps: ["fd12:3456::9"],
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("fd12:3456::10", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnIps: ["fd12:3456::9"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("1.1.1.1", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnIps: ["1.1.1.1"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("198.18.0.1", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnCidrs: ["198.18.0.1/24"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("169.254.10.2", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      allowedVpnCidrs: ["169.254.10.2/24"],
    }),
  ).toBe(false);

  // Defense-in-depth fail-closed boundary: when allowLan is false, any IPv4
  // peer inside a discovered physical LAN CIDR (/24, /23, /16, /8) is rejected
  // even if mistakenly listed in allowedVpnCidrs or allowedVpnIps.
  expect(
    isAllowedMeshPeerIp("192.168.1.50", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      lanCidrs: ["192.168.1.0/24"],
      allowedVpnCidrs: ["192.168.1.50/32"],
      allowedVpnIps: ["192.168.1.50"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("10.126.126.9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      lanCidrs: ["10.126.0.0/16"],
      allowedVpnCidrs: ["10.126.126.0/24"],
      allowedVpnIps: ["10.126.126.9"],
    }),
  ).toBe(false);
  expect(
    isAllowedMeshPeerIp("192.168.0.9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      lanCidrs: ["192.168.0.0/23"],
      allowedVpnCidrs: ["192.168.0.0/24"],
    }),
  ).toBe(false);
  // Tailscale CGNAT and non-overlapping VPN peers remain allowed.
  expect(
    isAllowedMeshPeerIp("100.64.10.2", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      lanCidrs: ["10.126.0.0/16"],
    }),
  ).toBe(true);
  expect(
    isAllowedMeshPeerIp("10.126.126.9", {
      allowLan: false,
      allowVpn: true,
      allowLoopback: false,
      lanCidrs: ["192.168.1.0/24"],
      allowedVpnCidrs: ["10.126.126.0/24"],
    }),
  ).toBe(true);
});
