import { readFileSync } from "node:fs";
import type os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  classifyInterfaceEntries,
  discoverAddresses,
  extractHostName,
  ipv4CidrsOverlap,
  isAllowedHostHeader,
  isBenchmarkOrProxyTunIpv4,
  isIpv4InCidr,
  isIpv6LinkLocal,
  isIpv6Loopback,
  isIpv6Ula,
  isLocalMdnsName,
  isMeshReachableHost,
  isPrivateLanHost,
  isPrivateLanIpv6,
  isVirtualOrNonLanInterface,
  mergeManualVirtualNetHosts,
  normalizeCustomHost,
  parseManualVirtualNetHosts,
  validateManualVirtualNetHost,
  validateManualVirtualNetHosts,
  type InterfaceAddrEntry,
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

  it("rejects shell metacharacters and control chars in extractHostName and normalizeCustomHost (#733)", () => {
    expect(extractHostName("hub';id;echo'")).toBeNull();
    expect(extractHostName("hub$(id)")).toBeNull();
    expect(extractHostName("hub`id`.ts.net")).toBeNull();
    expect(extractHostName("hub\x00.ts.net")).toBeNull();
    expect(extractHostName("hub\r\n.ts.net")).toBeNull();
    expect(extractHostName("https://mac.tail123.ts.net")).toBeNull();
    expect(extractHostName("mac-mini.tail1234.ts.net:48220")).toBe(
      "mac-mini.tail1234.ts.net",
    );
    expect(extractHostName("[fd7a:115c:a1e0::1]:48220")).toBe(
      "fd7a:115c:a1e0::1",
    );

    expect(normalizeCustomHost("hub';id;echo'")).toBeUndefined();
    expect(normalizeCustomHost("hub$(id)")).toBeUndefined();
    expect(normalizeCustomHost("hub\x00.ts.net")).toBeUndefined();
    expect(normalizeCustomHost("https://mac.tail123.ts.net")).toBeUndefined();
    expect(normalizeCustomHost("mac-mini.tail1234.ts.net")).toBe(
      "mac-mini.tail1234.ts.net",
    );
    expect(normalizeCustomHost("fd7a:115c:a1e0::1")).toBe("fd7a:115c:a1e0::1");
  });

  it("validates IPv6 ULA/link-local/loopback by 16-bit group instead of string prefix (#733)", () => {
    expect(isIpv6Ula("fc00::1")).toBe(true);
    expect(isIpv6Ula("fdff::1")).toBe(true);
    expect(isIpv6Ula("fc::1")).toBe(false);
    expect(isIpv6Ula("fd::1")).toBe(false);

    expect(isPrivateLanIpv6("fc::1")).toBe(false);
    expect(isPrivateLanIpv6("fd::1")).toBe(false);
    expect(isPrivateLanIpv6("fd12:3456::1")).toBe(true);

    expect(isIpv6LinkLocal("fe80::1")).toBe(true);
    expect(isIpv6LinkLocal("febf::1")).toBe(true);
    expect(isIpv6LinkLocal("fe8::1")).toBe(false);
    expect(isIpv6LinkLocal("fec0::1")).toBe(false);

    expect(isIpv6Loopback("::1")).toBe(true);
    expect(isIpv6Loopback("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isIpv6Loopback("::2")).toBe(false);
  });

  it("filters vmenet/br-/tun/tap/cni/podman/vboxnet/tailscale/wg interfaces and honors discovered Tailscale MagicDNS names", () => {
    for (const name of [
      "vmenet0",
      "br-a1b2c3d4",
      "tun0",
      "tap0",
      "cni0",
      "podman0",
      "vboxnet0",
      "tailscale0",
      "wg0",
    ]) {
      expect(isVirtualOrNonLanInterface(name)).toBe(true);
    }

    const discovered = discoverAddresses({
      en0: [iface("192.168.0.100", "IPv4")],
      vmenet0: [iface("192.168.64.2", "IPv4")],
      "br-1234abcd": [iface("172.19.0.1", "IPv4")],
      tailscale0: [iface("100.69.249.28", "IPv4")],
      podman0: [iface("10.88.0.1", "IPv4")],
    });
    expect(discovered.lan).toEqual(["192.168.0.100"]);
    expect(discovered.tailscale).toEqual(["100.69.249.28"]);

    const opts = {
      localIps: new Set<string>(["127.0.0.1", "100.69.249.28"]),
      hostname: "Cdds-MacBook-Pro.local",
      tailscaleDnsNames: ["mac-studio.tail1234.ts.net"],
    };
    expect(isAllowedHostHeader("mac-studio.tail1234.ts.net:48210", opts)).toBe(
      true,
    );
    expect(isAllowedHostHeader("other-box.tail1234.ts.net:48210", opts)).toBe(
      false,
    );
  });
});

describe("gateway Host validation", () => {
  it.each(["192.168.1.50", "100.64.0.2", "::ffff:192.168.1.50"])(
    "rejects loopback Host from %s even if listed locally",
    (peerAddress) => {
      const options = {
        peerAddress,
        localIps: new Set(["127.0.0.1", "::1", "192.168.1.1"]),
        hostname: "localhost",
        customHost: "127.0.0.2",
      };
      for (const host of [
        "localhost.:48220",
        "127.0.0.1",
        "127.0.0.2",
        "[::1]:48220",
        "[::ffff:127.0.0.1]",
      ]) {
        expect(isAllowedHostHeader(host, options)).toBe(false);
      }
      expect(isAllowedHostHeader("192.168.1.1", options)).toBe(true);
      expect(
        isAllowedHostHeader("localhost", {
          ...options,
          peerAddress: "::ffff:127.0.0.1",
        }),
      ).toBe(true);
    },
  );

  it("permits configured manualVirtualNetHosts while still rejecting arbitrary or loopback hosts", () => {
    const options = {
      peerAddress: "10.126.126.9",
      localIps: new Set(["127.0.0.1", "192.168.1.10"]),
      hostname: "studio-mac.local",
      manualVirtualNetHosts: ["10.126.126.2", "studio.easytier.local"],
    };
    expect(isAllowedHostHeader("10.126.126.2:48220", options)).toBe(true);
    expect(isAllowedHostHeader("studio.easytier.local:48220", options)).toBe(
      true,
    );
    expect(isAllowedHostHeader("evil.example.com:48220", options)).toBe(false);
    expect(isAllowedHostHeader("127.0.0.1:48220", options)).toBe(false);
  });
});

interface GoldenVectorFile {
  readonly classification_cases: readonly {
    readonly name: string;
    readonly interfaces: readonly {
      readonly name: string;
      readonly address: string;
      readonly prefix_bits: number;
      readonly internal: boolean;
    }[];
    readonly expected: {
      readonly lan: readonly string[];
      readonly tailscale: readonly string[];
      readonly vpn: readonly string[];
      readonly excluded: readonly string[];
    };
  }[];
  readonly manual_host_cases: readonly {
    readonly name: string;
    readonly raw_input?: string;
    readonly auto_lan?: readonly string[];
    readonly auto_tailscale?: readonly string[];
    readonly auto_vpn?: readonly string[];
    readonly expected_valid?: boolean;
    readonly expected_parsed?: readonly string[];
    readonly expected_merged_tailscale?: readonly string[];
    readonly expected_merged_vpn?: readonly string[];
    readonly invalid_inputs?: readonly string[];
    readonly invalid_single_hosts?: readonly string[];
  }[];
}

function ifaceWithPrefix(
  address: string,
  prefixBits: number,
  internal = false,
): os.NetworkInterfaceInfo {
  const maskNum = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
  const netmask = [
    (maskNum >>> 24) & 0xff,
    (maskNum >>> 16) & 0xff,
    (maskNum >>> 8) & 0xff,
    maskNum & 0xff,
  ].join(".");
  return {
    address,
    netmask,
    family: "IPv4",
    mac: "00:11:22:33:44:55",
    internal,
    cidr: `${address}/${prefixBits}`,
  };
}

describe("virtual LAN 4-bucket shared golden vectors (Go/TS parity)", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const fixturePath = path.resolve(
    testDir,
    "../../../../../contracts/fixtures/direct-addrs-virtual-lan-vectors.json",
  );
  const fixtures = JSON.parse(
    readFileSync(fixturePath, "utf8"),
  ) as GoldenVectorFile;

  it("matches every shared classification golden vector 100% identically to TeamHub Go", () => {
    expect(fixtures.classification_cases.length).toBeGreaterThan(0);
    for (const tc of fixtures.classification_cases) {
      const entries: InterfaceAddrEntry[] = tc.interfaces.map((item) => ({
        name: item.name,
        address: item.address,
        prefixBits: item.prefix_bits,
        internal: item.internal,
      }));
      const actual = classifyInterfaceEntries(entries);
      expect(actual, tc.name).toEqual(tc.expected);
    }
  });

  it("matches every shared manual virtual LAN host parsing and merging golden vector", () => {
    expect(fixtures.manual_host_cases.length).toBeGreaterThan(0);
    for (const tc of fixtures.manual_host_cases) {
      if (tc.invalid_inputs || tc.invalid_single_hosts) {
        for (const bad of tc.invalid_inputs ?? []) {
          const res = parseManualVirtualNetHosts(bad);
          expect(res.ok, `${tc.name}: ${bad}`).toBe(false);
        }
        for (const badSingle of tc.invalid_single_hosts ?? []) {
          expect(
            validateManualVirtualNetHost(badSingle),
            `${tc.name} single: ${JSON.stringify(badSingle)}`,
          ).toBeNull();
          expect(
            validateManualVirtualNetHosts([badSingle]).ok,
            `${tc.name} list: ${JSON.stringify(badSingle)}`,
          ).toBe(false);
        }
        continue;
      }
      const parsed = parseManualVirtualNetHosts(tc.raw_input ?? "");
      expect(parsed.ok, tc.name).toBe(Boolean(tc.expected_valid));
      if (!parsed.ok) continue;
      expect(parsed.hosts, tc.name).toEqual(tc.expected_parsed);
      const merged = mergeManualVirtualNetHosts(
        {
          lan: tc.auto_lan ?? [],
          tailscale: tc.auto_tailscale ?? [],
          vpn: tc.auto_vpn ?? [],
        },
        parsed.hosts,
      );
      expect(merged.tailscale, `${tc.name} tailscale`).toEqual(
        tc.expected_merged_tailscale,
      );
      expect(merged.vpn, `${tc.name} vpn`).toEqual(tc.expected_merged_vpn);
    }
  });

  it("discovers EasyTier, ZeroTier, and WireGuard /24 interfaces in vpn while excluding sing-box /30, Clash Fake-IP, Docker, and WSL", () => {
    const discovered = discoverAddresses({
      en0: [ifaceWithPrefix("192.168.1.50", 24)],
      utun4: [ifaceWithPrefix("100.88.1.2", 32)],
      et_0: [ifaceWithPrefix("10.126.126.1", 24)],
      utun6: [ifaceWithPrefix("10.126.126.2", 24)],
      zt3j12: [ifaceWithPrefix("172.24.0.9", 16)],
      feth0: [ifaceWithPrefix("10.147.20.8", 24)],
      wg0: [ifaceWithPrefix("10.200.0.2", 24)],
      utun5: [ifaceWithPrefix("172.19.0.1", 30)],
      utun9: [ifaceWithPrefix("198.18.0.1", 16)],
      "br-abc": [ifaceWithPrefix("172.18.0.1", 16)],
      "vEthernet (WSL)": [ifaceWithPrefix("172.25.16.1", 20)],
    });

    expect(discovered.lan).toEqual(["192.168.1.50"]);
    expect(discovered.tailscale).toEqual(["100.88.1.2"]);
    expect(discovered.vpn).toEqual([
      "10.126.126.1",
      "10.147.20.8",
      "172.24.0.9",
      "10.126.126.2",
      "10.200.0.2",
    ]);
    expect(discovered.vpnCidrs).toEqual([
      "10.126.126.1/24",
      "10.126.126.2/24",
      "10.147.20.8/24",
      "10.200.0.2/24",
      "172.24.0.9/16",
    ]);
    expect(isIpv4InCidr("10.126.126.9", "10.126.126.2/24")).toBe(true);
    expect(isIpv4InCidr("10.126.127.9", "10.126.126.2/24")).toBe(false);
    expect(isIpv4InCidr("192.168.1.50", "10.126.126.2/24")).toBe(false);
    expect(isIpv4InCidr("10.126.126.9", "10.126.126.2/0")).toBe(false);
  });

  it("safely widens /32 mesh virtual LAN adapters to /24 unless overlapping any physical LAN CIDR (/8../32)", () => {
    const safeMesh = discoverAddresses(
      {
        en0: [ifaceWithPrefix("192.168.1.42", 24)],
        et_0: [ifaceWithPrefix("10.126.126.5", 32)],
      },
      { manualVirtualNetHosts: ["easytier.home.arpa"] },
    );
    expect(safeMesh.lan).toEqual(["192.168.1.42"]);
    expect(safeMesh.lanCidrs).toEqual(["192.168.1.0/24"]);
    expect(safeMesh.autoVpn).toEqual(["10.126.126.5"]);
    expect(safeMesh.vpn).toEqual(["easytier.home.arpa", "10.126.126.5"]);
    expect(safeMesh.vpnCidrs).toEqual(["10.126.126.0/24"]);

    // When a /32 mesh adapter overlaps a physical /24, /23, or /16 LAN CIDR, NEVER widen it.
    const overlapping24 = discoverAddresses({
      en0: [ifaceWithPrefix("192.168.1.42", 24)],
      et_0: [ifaceWithPrefix("192.168.1.50", 32)],
    });
    expect(overlapping24.lanCidrs).toEqual(["192.168.1.0/24"]);
    expect(overlapping24.vpnCidrs).toEqual(["192.168.1.50/32"]);

    const overlapping16 = discoverAddresses({
      en0: [ifaceWithPrefix("10.126.126.42", 16)],
      et_0: [ifaceWithPrefix("10.126.126.5", 32)],
    });
    expect(overlapping16.lanCidrs).toEqual(["10.126.0.0/16"]);
    expect(overlapping16.vpnCidrs).toEqual(["10.126.126.5/32"]);

    const overlapping23 = discoverAddresses({
      en0: [ifaceWithPrefix("192.168.1.42", 23)],
      et_0: [ifaceWithPrefix("192.168.0.5", 32)],
    });
    expect(overlapping23.lanCidrs).toEqual(["192.168.0.0/23"]);
    expect(overlapping23.vpnCidrs).toEqual(["192.168.0.5/32"]);

    // Missing prefixBits on a LAN interface falls back safely to /24.
    const missingLanMask = discoverAddresses({
      en0: [
        {
          address: "192.168.50.10",
          netmask: "",
          family: "IPv4",
          mac: "00:11:22:33:44:55",
          internal: false,
          cidr: null,
        },
      ],
    });
    expect(missingLanMask.lanCidrs).toEqual(["192.168.50.0/24"]);

    // Direct ipv4CidrsOverlap edge checks across /8, /16, /23, /24, /32, disjoint, and /0.
    expect(ipv4CidrsOverlap("10.126.126.0/24", "10.126.0.0/16")).toBe(true);
    expect(ipv4CidrsOverlap("10.126.0.0/16", "10.126.126.5/32")).toBe(true);
    expect(ipv4CidrsOverlap("192.168.0.0/23", "192.168.0.0/24")).toBe(true);
    expect(ipv4CidrsOverlap("192.168.0.0/23", "192.168.1.0/24")).toBe(true);
    expect(ipv4CidrsOverlap("10.0.0.0/8", "10.126.126.0/24")).toBe(true);
    expect(ipv4CidrsOverlap("192.168.1.0/24", "10.126.126.0/24")).toBe(false);
    expect(ipv4CidrsOverlap("192.168.0.0/23", "192.168.2.0/24")).toBe(false);
    expect(ipv4CidrsOverlap("10.0.0.0/0", "10.126.126.0/24")).toBe(false);
  });
});
