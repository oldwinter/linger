import dns from "node:dns";
import { EventEmitter } from "node:events";
import type http from "node:http";
import https from "node:https";
import type net from "node:net";
import type os from "node:os";
import { Readable } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSafeDirectLookup,
  hasActiveTunFakeIpInterface,
  isRestrictedResolvedIp,
  isTrustedTunFakeIpUpdateHost,
  isTrustedTunFakeIpUpdateUrl,
  isTunFakeIpInterfaceName,
  isTunFakeIpv4Address,
  updateFetch,
  type NetworkInterfacesProvider,
} from "./update-fetch.js";

function mockInterface(
  address: string,
  family: "IPv4" | "IPv6" = "IPv4",
  internal = false,
): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: family === "IPv4" ? "255.255.255.252" : "ffff:ffff::",
    family,
    mac: "00:00:00:00:00:00",
    internal,
    cidr: `${address}/${family === "IPv4" ? 30 : 64}`,
    ...(family === "IPv6" ? { scopeid: 0 } : {}),
  } as os.NetworkInterfaceInfo;
}

const activeTunInterfaces: NetworkInterfacesProvider = () => ({
  lo0: [mockInterface("127.0.0.1", "IPv4", true)],
  en0: [mockInterface("192.168.1.42", "IPv4", false)],
  utun5: [mockInterface("198.18.0.1", "IPv4", false)],
});

const plainWifiInterfaces: NetworkInterfacesProvider = () => ({
  lo0: [mockInterface("127.0.0.1", "IPv4", true)],
  en0: [mockInterface("192.168.1.42", "IPv4", false)],
  utun0: [mockInterface("fe80::1", "IPv6", false)],
  utun3: [mockInterface("100.64.0.5", "IPv4", false)],
});

function resolveTo(addresses: readonly dns.LookupAddress[]): typeof dns.lookup {
  return ((_host, _opts, cb) => {
    (
      cb as (
        err: NodeJS.ErrnoException | null,
        res: dns.LookupAddress[],
      ) => void
    )(null, [...addresses]);
  }) as typeof dns.lookup;
}

function runLookupAll(
  lookup: net.LookupFunction,
  host: string,
): Promise<dns.LookupAddress[]> {
  return new Promise<dns.LookupAddress[]>((resolve, reject) => {
    lookup(host, { all: true }, (err, res) => {
      if (err) reject(err);
      else resolve(res as unknown as dns.LookupAddress[]);
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TUN Fake-IP dial-time policy (#1247)", () => {
  it("classifies RFC 2544 IPv4 Fake-IPs, active TUN interfaces, and trusted HTTPS release hosts strictly", () => {
    expect(isTunFakeIpv4Address("198.18.0.28")).toBe(true);
    expect(isTunFakeIpv4Address("198.19.255.254")).toBe(true);
    expect(isTunFakeIpv4Address("198.17.255.255")).toBe(false);
    expect(isTunFakeIpv4Address("198.20.0.1")).toBe(false);
    expect(isTunFakeIpv4Address("::ffff:198.18.0.28")).toBe(false);
    expect(isTunFakeIpv4Address("64:ff9b::198.18.0.28")).toBe(false);
    // Generic SSRF IP classifier must never unconditionally open 198.18.0.0/15.
    expect(isRestrictedResolvedIp("198.18.0.28")).toBe(true);
    expect(isRestrictedResolvedIp("198.19.0.1")).toBe(true);

    for (const tunName of [
      "utun5",
      "tun0",
      "Meta",
      "Mihomo",
      "Clash",
      "FlClash",
      "Surge",
      "sing-box",
      "sing_tun0",
      "Wintun Userspace Tunnel",
    ]) {
      expect(isTunFakeIpInterfaceName(tunName), tunName).toBe(true);
      expect(
        hasActiveTunFakeIpInterface(() => ({
          [tunName]: [mockInterface("198.18.0.1", "IPv4", false)],
        })),
        tunName,
      ).toBe(true);
    }

    for (const nonTunName of [
      "en0",
      "eth0",
      "wlan0",
      "Wi-Fi",
      "Ethernet",
      "lo0",
      "docker0",
      "bridge0",
      "metadata",
    ]) {
      expect(isTunFakeIpInterfaceName(nonTunName), nonTunName).toBe(false);
      expect(
        hasActiveTunFakeIpInterface(() => ({
          [nonTunName]: [mockInterface("198.18.0.1", "IPv4", false)],
        })),
        nonTunName,
      ).toBe(false);
    }

    // Internal loopback flags, IPv6 entries, non-FakeIP TUNs, and OS errors fail closed.
    expect(
      hasActiveTunFakeIpInterface(() => ({
        utun5: [mockInterface("198.18.0.1", "IPv4", true)],
      })),
    ).toBe(false);
    expect(
      hasActiveTunFakeIpInterface(() => ({
        utun5: [mockInterface("::ffff:198.18.0.1", "IPv6", false)],
      })),
    ).toBe(false);
    expect(hasActiveTunFakeIpInterface(plainWifiInterfaces)).toBe(false);
    expect(
      hasActiveTunFakeIpInterface(() => {
        throw new Error("EPERM");
      }),
    ).toBe(false);

    for (const trustedHost of [
      "github.com",
      "api.github.com",
      "codeload.github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "github-releases.githubusercontent.com",
      "raw.githubusercontent.com",
      "releases.heylinger.com",
    ]) {
      expect(isTrustedTunFakeIpUpdateHost(trustedHost), trustedHost).toBe(true);
      expect(
        isTrustedTunFakeIpUpdateUrl(new URL(`https://${trustedHost}/release`)),
      ).toBe(true);
      expect(
        isTrustedTunFakeIpUpdateUrl(new URL(`http://${trustedHost}/release`)),
      ).toBe(false);
      expect(
        isTrustedTunFakeIpUpdateUrl(
          new URL(`https://${trustedHost}:8443/release`),
        ),
      ).toBe(false);
    }

    for (const untrustedHost of [
      "198.18.0.28",
      "[::ffff:198.18.0.28]",
      "evil.example.com",
      "releases.example.com",
      "github.com.evil.example",
      "sub.github.com",
      "github.com.",
      "localhost",
    ]) {
      expect(isTrustedTunFakeIpUpdateHost(untrustedHost), untrustedHost).toBe(
        false,
      );
    }
  });

  it("enforces the complete createSafeDirectLookup Fake-IP security matrix", async () => {
    // 1. Active TUN (198.18.0.1) + trusted HTTPS hosts resolving to 198.18.0.28 -> permitted.
    for (const host of [
      "github.com",
      "objects.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "codeload.github.com",
    ]) {
      const lookup = createSafeDirectLookup(
        resolveTo([{ address: "198.18.0.28", family: 4 }]),
        {
          allowTrustedTunFakeIp: true,
          protocol: "https:",
          networkInterfaces: activeTunInterfaces,
        },
      );
      await expect(runLookupAll(lookup, host)).resolves.toEqual([
        { address: "198.18.0.28", family: 4 },
      ]);
      const single = await new Promise<[unknown, unknown]>(
        (resolve, reject) => {
          lookup(host, {}, (err, address, family) => {
            if (err) reject(err);
            else resolve([address, family]);
          });
        },
      );
      expect(single).toEqual(["198.18.0.28", 4]);
    }

    // 2. Without a 198.18.0.0/15 TUN interface, the same resolution is refused.
    const noTunLookup = createSafeDirectLookup(
      resolveTo([{ address: "198.18.0.28", family: 4 }]),
      {
        allowTrustedTunFakeIp: true,
        protocol: "https:",
        networkInterfaces: plainWifiInterfaces,
      },
    );
    await expect(runLookupAll(noTunLookup, "github.com")).rejects.toMatchObject(
      {
        message: "Refusing direct update connection to restricted IP address",
        code: "ERR_UPDATE_RESTRICTED_IP",
      },
    );

    // 3. Default createSafeDirectLookup (no opt-in) rejects even github.com.
    const defaultLookup = createSafeDirectLookup(
      resolveTo([{ address: "198.18.0.28", family: 4 }]),
    );
    await expect(runLookupAll(defaultLookup, "github.com")).rejects.toThrow(
      "Refusing direct update connection to restricted IP address",
    );

    // 4. Literal IP hostname, untrusted host, or plain HTTP -> refused even with active TUN.
    const tunHttpsLookup = createSafeDirectLookup(
      resolveTo([{ address: "198.18.0.28", family: 4 }]),
      {
        allowTrustedTunFakeIp: true,
        protocol: "https:",
        networkInterfaces: activeTunInterfaces,
      },
    );
    for (const blockedHost of [
      "198.18.0.28",
      "evil.example.com",
      "releases.example.com",
    ]) {
      await expect(
        runLookupAll(tunHttpsLookup, blockedHost),
        blockedHost,
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
    }

    const tunHttpLookup = createSafeDirectLookup(
      resolveTo([{ address: "198.18.0.28", family: 4 }]),
      {
        allowTrustedTunFakeIp: true,
        protocol: "http:",
        networkInterfaces: activeTunInterfaces,
      },
    );
    await expect(runLookupAll(tunHttpLookup, "github.com")).rejects.toThrow(
      "Refusing direct update connection to restricted IP address",
    );

    // 5. Any non-Fake-IP restricted address (alone or mixed with 198.18.0.28) is refused even with active TUN.
    for (const forbiddenIp of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "fd00:ec2::254",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:198.18.0.28",
      "64:ff9b::127.0.0.1",
      "64:ff9b::198.18.0.28",
      "64:ff9b:1::7f00:1",
      "2001::1",
      "2002:7f00:1::1",
      "fec0::1",
    ]) {
      const family = forbiddenIp.includes(":") ? 6 : 4;
      const soloLookup = createSafeDirectLookup(
        resolveTo([{ address: forbiddenIp, family }]),
        {
          allowTrustedTunFakeIp: true,
          protocol: "https:",
          networkInterfaces: activeTunInterfaces,
        },
      );
      await expect(
        runLookupAll(soloLookup, "github.com"),
        `solo ${forbiddenIp}`,
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
      const mixedLookup = createSafeDirectLookup(
        resolveTo([
          { address: "198.18.0.28", family: 4 },
          { address: forbiddenIp, family },
        ]),
        {
          allowTrustedTunFakeIp: true,
          protocol: "https:",
          networkInterfaces: activeTunInterfaces,
        },
      );
      await expect(
        runLookupAll(mixedLookup, "github.com"),
        `mixed ${forbiddenIp}`,
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
    }
  });

  it("allows trusted HTTPS redirect hops via Fake-IP in updateFetch while rejecting untrusted redirects, literals, and plain HTTP", async () => {
    vi.spyOn(dns, "lookup").mockImplementation(((
      host: string,
      _opts: unknown,
      cb: unknown,
    ) => {
      const callback = (typeof _opts === "function" ? _opts : cb) as (
        err: NodeJS.ErrnoException | null,
        res: dns.LookupAddress[],
      ) => void;
      const addr =
        host === "release-assets.githubusercontent.com"
          ? "198.18.0.29"
          : "198.18.0.28";
      queueMicrotask(() => callback(null, [{ address: addr, family: 4 }]));
    }) as never);

    let redirectTarget =
      "https://release-assets.githubusercontent.com/oldwinter/linger/manifest.json";
    const seenTlsCalls: Array<{
      host: string;
      servername?: string;
      rejectUnauthorized?: boolean;
      resolvedIp?: string;
    }> = [];

    vi.spyOn(https, "get").mockImplementation(((
      url: URL,
      opts: https.RequestOptions,
      cb: (res: http.IncomingMessage) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      });
      const lookup = opts.lookup;
      if (!lookup) {
        queueMicrotask(() =>
          req.emit("error", new Error("expected safe direct lookup")),
        );
        return req;
      }
      lookup(url.hostname, { all: true }, (err, result) => {
        if (err) {
          req.emit("error", err);
          return;
        }
        const first = Array.isArray(result) ? result[0]?.address : result;
        seenTlsCalls.push({
          host: url.hostname,
          servername: opts.servername,
          rejectUnauthorized: opts.rejectUnauthorized,
          resolvedIp: first,
        });
        if (url.hostname === "github.com") {
          const redirectRes = Object.assign(new EventEmitter(), {
            statusCode: 302,
            statusMessage: "Found",
            headers: { location: redirectTarget },
            destroy: vi.fn(),
          }) as unknown as http.IncomingMessage;
          cb(redirectRes);
          return;
        }
        const okRes = Object.assign(Readable.from([Buffer.from("signed-ok")]), {
          statusCode: 200,
          statusMessage: "OK",
          headers: { "content-type": "application/json" },
          socket: { remoteAddress: first },
        }) as unknown as http.IncomingMessage;
        cb(okRes);
      });
      return req;
    }) as never);

    // 1. Trusted GitHub -> release-assets redirect succeeds with full TLS SNI + verification.
    const ok = await updateFetch(
      new URL(
        "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
      ),
      { networkInterfaces: activeTunInterfaces },
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("signed-ok");
    expect(seenTlsCalls).toEqual([
      {
        host: "github.com",
        servername: "github.com",
        rejectUnauthorized: true,
        resolvedIp: "198.18.0.28",
      },
      {
        host: "release-assets.githubusercontent.com",
        servername: "release-assets.githubusercontent.com",
        rejectUnauthorized: true,
        resolvedIp: "198.18.0.29",
      },
    ]);

    // 2. Without TUN interface, the same request is refused.
    await expect(
      updateFetch(
        new URL(
          "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
        ),
        { networkInterfaces: plainWifiInterfaces },
      ),
    ).rejects.toMatchObject({
      message: "Refusing direct update connection to restricted IP address",
      code: "ERR_UPDATE_RESTRICTED_IP",
    });

    // 3. Literal IP URL is rejected before DNS lookup even with active TUN.
    await expect(
      updateFetch(new URL("https://198.18.0.28/manifest.json"), {
        networkInterfaces: activeTunInterfaces,
      }),
    ).rejects.toMatchObject({
      message: "Refusing update request to restricted host",
      code: "ERR_UPDATE_RESTRICTED_HOST",
    });

    // 4. Plain HTTP on github.com is refused even with active TUN.
    await expect(
      updateFetch(
        new URL(
          "http://github.com/oldwinter/linger/releases/latest/download/manifest.json",
        ),
        { networkInterfaces: activeTunInterfaces },
      ),
    ).rejects.toThrow(
      "Refusing direct update connection to restricted IP address",
    );

    // 5. Untrusted domain resolving to 198.18.0.28 is refused even with active TUN.
    await expect(
      updateFetch(new URL("https://evil.example.com/manifest.json"), {
        networkInterfaces: activeTunInterfaces,
      }),
    ).rejects.toThrow(
      "Refusing direct update connection to restricted IP address",
    );

    // 6. Redirect from github.com to an untrusted host resolving to 198.18.0.28 is refused.
    redirectTarget = "https://evil.example.com/redirected.json";
    await expect(
      updateFetch(
        new URL(
          "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
        ),
        { networkInterfaces: activeTunInterfaces },
      ),
    ).rejects.toThrow(
      "Refusing direct update connection to restricted IP address",
    );

    // 7. Redirect from github.com to a literal Fake-IP is refused before dialing.
    redirectTarget = "https://198.18.0.28/redirected.json";
    await expect(
      updateFetch(
        new URL(
          "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
        ),
        { networkInterfaces: activeTunInterfaces },
      ),
    ).rejects.toMatchObject({
      message: "Refusing update redirect to restricted host",
      code: "ERR_UPDATE_REDIRECT_BLOCKED",
    });
  });
});
