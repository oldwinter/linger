import type os from "node:os";

import { describe, expect, it } from "vitest";

import {
  discoverAddresses,
  extractHostName,
  isBenchmarkOrProxyTunIpv4,
  isIpv6LinkLocal,
  isIpv6Ula,
  isLocalMdnsName,
  isMeshReachableHost,
  isPrivateLanHost,
  isPrivateLanIpv6,
  isVirtualOrNonLanInterface,
  normalizeCustomHost,
} from "./network.js";

function iface(
  address: string,
  family: "IPv4" | "IPv6" = "IPv4",
  internal = false,
): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: family === "IPv4" ? "255.255.255.0" : "ffff:ffff:ffff:ffff::",
    family,
    mac: "00:11:22:33:44:55",
    internal,
    cidr: `${address}/${family === "IPv4" ? 24 : 64}`,
    ...(family === "IPv6" ? { scopeid: 0 } : {}),
  } as os.NetworkInterfaceInfo;
}

describe("companion network address discovery", () => {
  it("identifies RFC 2544 benchmark/proxy TUN IPv4 addresses (198.18.0.0/15)", () => {
    expect(isBenchmarkOrProxyTunIpv4("198.18.0.1")).toBe(true);
    expect(isBenchmarkOrProxyTunIpv4("198.18.255.254")).toBe(true);
    expect(isBenchmarkOrProxyTunIpv4("198.19.0.1")).toBe(true);
    expect(isBenchmarkOrProxyTunIpv4("198.19.255.255")).toBe(true);

    expect(isBenchmarkOrProxyTunIpv4("198.17.255.255")).toBe(false);
    expect(isBenchmarkOrProxyTunIpv4("198.20.0.1")).toBe(false);
    expect(isBenchmarkOrProxyTunIpv4("192.168.0.107")).toBe(false);
    expect(isBenchmarkOrProxyTunIpv4("100.69.249.28")).toBe(false);
    expect(isBenchmarkOrProxyTunIpv4("fd7a:115c:a1e0::1")).toBe(false);
  });

  it("identifies virtual and non-LAN interface prefixes case-insensitively", () => {
    for (const name of [
      "utun0",
      "utun4",
      "UTUN7",
      "awdl0",
      "llw0",
      "bridge100",
      "anpi0",
      "docker0",
      "veth3f8a9c",
      "virbr0",
      "vmnet8",
    ]) {
      expect(isVirtualOrNonLanInterface(name)).toBe(true);
    }
    for (const name of ["en0", "en1", "eth0", "wlan0", "Wi-Fi"]) {
      expect(isVirtualOrNonLanInterface(name)).toBe(false);
    }
  });

  it("excludes FlClash TUN 198.18.0.1 and virtual interfaces from lan while keeping real LAN and Tailscale on utun*", () => {
    const discovered = discoverAddresses({
      lo0: [iface("127.0.0.1", "IPv4", true), iface("::1", "IPv6", true)],
      en0: [iface("192.168.0.107", "IPv4"), iface("fe80::1234", "IPv6")],
      utun4: [iface("198.18.0.1", "IPv4")],
      utun6: [
        iface("100.69.249.28", "IPv4"),
        iface("fd7a:115c:a1e0::6330:f91d", "IPv6"),
      ],
      utun8: [iface("10.8.0.2", "IPv4")],
      awdl0: [iface("169.254.10.2", "IPv4")],
      llw0: [iface("10.20.30.40", "IPv4")],
      bridge100: [iface("192.168.64.1", "IPv4")],
      anpi0: [iface("192.168.2.1", "IPv4")],
      docker0: [iface("172.17.0.1", "IPv4")],
      veth1234: [iface("172.18.0.2", "IPv4")],
      virbr0: [iface("192.168.122.1", "IPv4")],
      vmnet8: [iface("172.16.88.1", "IPv4")],
    });

    expect(discovered.lan).toEqual(["192.168.0.107"]);
    expect(discovered.tailscale).toEqual([
      "100.69.249.28",
      "fd7a:115c:a1e0::6330:f91d",
    ]);
  });

  it("excludes 198.18.0.0/15 even when assigned to a non-virtual interface name", () => {
    const discovered = discoverAddresses({
      en0: [iface("198.18.0.1", "IPv4"), iface("198.19.12.34", "IPv4")],
      en1: [iface("10.0.1.5", "IPv4")],
    });

    expect(discovered.lan).toEqual(["10.0.1.5"]);
    expect(discovered.tailscale).toEqual([]);
  });

  it("prioritizes 192.168.* ahead of 10.* and 172.16-31.* on real LAN interfaces", () => {
    const discovered = discoverAddresses({
      en0: [iface("172.20.10.4", "IPv4")],
      en1: [iface("10.0.0.8", "IPv4")],
      en2: [iface("192.168.1.42", "IPv4")],
    });

    expect(discovered.lan).toEqual(["192.168.1.42", "10.0.0.8", "172.20.10.4"]);
  });

  it("classifies private LAN IPv4/IPv6, .local mDNS names, and mesh-reachable hosts safely", () => {
    expect(isPrivateLanIpv6("fd12:3456:789a::1")).toBe(true);
    expect(isPrivateLanIpv6("fc00::1")).toBe(true);
    expect(isPrivateLanIpv6("fd7a:115c:a1e0::1")).toBe(false);
    expect(isPrivateLanIpv6("2001:4860:4860::8888")).toBe(false);

    expect(isLocalMdnsName("mac-mini.local")).toBe(true);
    expect(isLocalMdnsName("Mac-Mini.LOCAL.")).toBe(true);
    expect(isLocalMdnsName(".local")).toBe(false);
    expect(isLocalMdnsName("example.com")).toBe(false);

    expect(isPrivateLanHost("192.168.1.10")).toBe(true);
    expect(isPrivateLanHost("10.0.0.5")).toBe(true);
    expect(isPrivateLanHost("172.16.4.2")).toBe(true);
    expect(isPrivateLanHost("[fd12:3456::1]")).toBe(true);
    expect(isPrivateLanHost("workstation.local")).toBe(true);
    expect(isPrivateLanHost("198.18.0.1")).toBe(false);
    expect(isPrivateLanHost("8.8.8.8")).toBe(false);
    expect(isPrivateLanHost("example.com")).toBe(false);

    expect(isMeshReachableHost("192.168.1.10")).toBe(true);
    expect(isMeshReachableHost("workstation.local")).toBe(true);
    expect(isMeshReachableHost("100.64.10.1")).toBe(true);
    expect(isMeshReachableHost("mac-mini.tail1234.ts.net")).toBe(true);
    expect(isMeshReachableHost("example.com")).toBe(false);
    expect(isMeshReachableHost("1.1.1.1")).toBe(false);
  });

  it("enforces strict DNS/IP and control-character validation in extractHostName and normalizeCustomHost", () => {
    // Valid DNS hostnames, IPv4, and bracketed IPv6 with optional ports.
    expect(extractHostName("mac-mini.tail1234.ts.net")).toBe(
      "mac-mini.tail1234.ts.net",
    );
    expect(extractHostName("MAC-MINI.LOCAL.:48220")).toBe("mac-mini.local.");
    expect(extractHostName("100.64.10.1:48220")).toBe("100.64.10.1");
    expect(extractHostName("[fd7a:115c:a1e0::1]:48220")).toBe(
      "fd7a:115c:a1e0::1",
    );
    // Unbracketed IPv6 is invalid in HTTP Host headers, but allowed in normalizeCustomHost.
    expect(extractHostName("fd7a:115c:a1e0::1")).toBeNull();
    expect(normalizeCustomHost("fd7a:115c:a1e0::1")).toBe("fd7a:115c:a1e0::1");
    expect(normalizeCustomHost("[fd7a:115c:a1e0::1]:48220")).toBe(
      "fd7a:115c:a1e0::1",
    );
    expect(normalizeCustomHost("Mac-Mini.Tail1234.ts.net.")).toBe(
      "mac-mini.tail1234.ts.net",
    );

    // Rejects shell/PowerShell metacharacters, URL schemes, control chars (C0/C1/DEL), and malformed DNS labels.
    for (const malicious of [
      "hub';id;echo'",
      "hub$(id)",
      "hub`id`",
      "hub|id",
      "hub&whoami",
      'hub"quote"',
      "hub\x00.ts.net",
      "hub\x1f.ts.net",
      "hub\x7f.ts.net",
      "hub\u0080.ts.net",
      "hub\u0085.ts.net",
      "hub\u009f.ts.net",
      "mac.tail123.ts.net\r\n",
      "\tmac.tail123.ts.net",
      "https://mac.tail123.ts.net",
      "http://100.64.10.1:48220",
      "100.64.10.1:48220;id",
      "-leading-dash.ts.net",
      "trailing-dash-.ts.net",
      "double..dot.ts.net",
      "under_score.ts.net",
      ".",
    ]) {
      expect(extractHostName(malicious)).toBeNull();
      expect(normalizeCustomHost(malicious)).toBeUndefined();
    }
  });

  it("parses IPv6 first 16-bit group for ULA (fc00::/7) and link-local (fe80::/10)", () => {
    // True ULA (0xfc00..0xfdff)
    expect(isIpv6Ula("fc00::1")).toBe(true);
    expect(isIpv6Ula("fd00::1")).toBe(true);
    expect(isIpv6Ula("fdff:ffff::1")).toBe(true);
    expect(isIpv6Ula("fd7a:115c:a1e0::1")).toBe(true);

    // Non-ULA addresses whose first hextet only starts with "fc"/"fd" as strings (0x00fc, 0x00fd, 0x0fc0, 0x0fd0)
    for (const nonUla of [
      "fc::1",
      "fd::1",
      "fc0::1",
      "fd0::1",
      "fe00::1",
      "::fc00:1",
    ]) {
      expect(isIpv6Ula(nonUla)).toBe(false);
      expect(isPrivateLanIpv6(nonUla)).toBe(false);
      expect(isPrivateLanHost(nonUla)).toBe(false);
      expect(isMeshReachableHost(nonUla)).toBe(false);
    }

    // Link-local (0xfe80..0xfebf)
    expect(isIpv6LinkLocal("fe80::1")).toBe(true);
    expect(isIpv6LinkLocal("febf:ffff::1")).toBe(true);
    expect(isIpv6LinkLocal("fe8::1")).toBe(false);
    expect(isIpv6LinkLocal("fe7f::1")).toBe(false);
    expect(isIpv6LinkLocal("fec0::1")).toBe(false);
  });
});
