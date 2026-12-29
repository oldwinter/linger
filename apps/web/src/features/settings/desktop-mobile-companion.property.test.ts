import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  computeCompanionReachableUrls,
  normalizeDesktopMobileCompanionState,
  type DesktopMobileCompanionState,
} from "./desktop-mobile-companion";

function makeCompanionState(
  overrides: Omit<Partial<DesktopMobileCompanionState>, "config"> & {
    addresses?: DesktopMobileCompanionState["addresses"];
    config?: Partial<DesktopMobileCompanionState["config"]>;
  } = {},
): DesktopMobileCompanionState {
  const { addresses, config, ...rest } = overrides;
  return {
    addresses: addresses ?? { lan: [], tailscale: [] },
    config: {
      advertiseMdns: false,
      enabled: true,
      port: 8443,
      tls: true,
      ...config,
    },
    desktopVersion: "0.3.3",
    devices: [],
    hostId: "host-1",
    hostName: "macbook",
    mdnsActive: false,
    running: true,
    shortFingerprint: "ABCD",
    tlsFingerprint: "sha256:abcd",
    ...rest,
  };
}

const ipv4Arb = fc
  .tuple(
    fc.integer({ min: 1, max: 254 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 1, max: 254 }),
  )
  .map(([a, b, c, d]) => `${a}.${b}.${c}.${d}`);

const hostnameArb = fc
  .stringMatching(/^[a-z][a-z0-9-]{0,10}(\.[a-z][a-z0-9-]{0,8})?$/)
  .filter((value) => value.length > 0);

const unbracketedIpv6Arb = fc
  .tuple(
    fc.constantFrom("fe80", "fd00", "2001"),
    fc.integer({ min: 0, max: 0xffff }),
    fc.integer({ min: 1, max: 0xffff }),
  )
  .map(
    ([prefix, mid, end]) =>
      `${prefix}::${mid.toString(16)}:${end.toString(16)}`,
  );

const bracketedIpv6Arb = unbracketedIpv6Arb.map((addr) => `[${addr}]`);

const singleFormHostArb = fc.oneof(ipv4Arb, hostnameArb, unbracketedIpv6Arb);

// Covers commit 57ad26e46 (companion-reachable-urls-priority-dedup-and-ipv6).
describe("computeCompanionReachableUrls property invariants [57ad26e46]", () => {
  it("preserves customHost -> lan -> tailscale priority, deduplicates identical hosts, and brackets IPv6 once", () => {
    fc.assert(
      fc.property(
        fc.option(singleFormHostArb, { nil: undefined }),
        fc.array(fc.oneof(singleFormHostArb, fc.constant("")), {
          maxLength: 8,
        }),
        fc.array(fc.oneof(singleFormHostArb, fc.constant("")), {
          maxLength: 8,
        }),
        fc.integer({ min: 1, max: 65535 }),
        fc.boolean(),
        (customHost, lan, tailscale, port, tls) => {
          const urls = computeCompanionReachableUrls(
            makeCompanionState({
              addresses: { lan, tailscale },
              config: { customHost, port, tls },
            }),
          );
          const scheme = tls ? "https" : "http";

          // Zero duplicate URLs
          expect(new Set(urls).size).toBe(urls.length);

          // Strict customHost -> lan -> tailscale first-appearance order
          const rawOrder = [
            ...(customHost ? [customHost] : []),
            ...lan,
            ...tailscale,
          ].filter(Boolean);
          const expectedHosts: string[] = [];
          for (const host of rawOrder) {
            if (!expectedHosts.includes(host)) expectedHosts.push(host);
          }
          expect(urls).toHaveLength(expectedHosts.length);

          for (let index = 0; index < urls.length; index += 1) {
            const url = urls[index]!;
            const host = expectedHosts[index]!;
            expect(url.startsWith(`${scheme}://`)).toBe(true);
            expect(url.endsWith(`:${String(port)}`)).toBe(true);
            if (host.includes(":")) {
              expect(url).toBe(`${scheme}://[${host}]:${String(port)}`);
              expect(url).not.toContain("[[");
              expect(url).not.toContain("]]");
            } else {
              expect(url).toBe(`${scheme}://${host}:${String(port)}`);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never double-brackets already bracketed IPv6 literals", () => {
    fc.assert(
      fc.property(
        fc.option(bracketedIpv6Arb, { nil: undefined }),
        fc.array(bracketedIpv6Arb, { maxLength: 5 }),
        fc.array(bracketedIpv6Arb, { maxLength: 5 }),
        fc.integer({ min: 1, max: 65535 }),
        fc.boolean(),
        (customHost, lan, tailscale, port, tls) => {
          const urls = computeCompanionReachableUrls(
            makeCompanionState({
              addresses: { lan, tailscale },
              config: { customHost, port, tls },
            }),
          );
          for (const url of urls) {
            expect(url).not.toContain("[[");
            expect(url).not.toContain("]]");
            const parsed = new URL(url);
            const expectedParsedPort =
              (tls && port === 443) || (!tls && port === 80)
                ? ""
                : String(port);
            expect(parsed.hostname.startsWith("[")).toBe(true);
            expect(parsed.hostname.endsWith("]")).toBe(true);
            expect(parsed.port).toBe(expectedParsedPort);
            expect(url.endsWith(`:${String(port)}`)).toBe(true);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("handles IPv6 literals on WHATWG default and cross-scheme ports deterministically", () => {
    const cases: readonly {
      readonly expectedParsedPort: string;
      readonly port: number;
      readonly scheme: "http" | "https";
      readonly tls: boolean;
    }[] = [
      { tls: false, scheme: "http", port: 80, expectedParsedPort: "" },
      { tls: true, scheme: "https", port: 443, expectedParsedPort: "" },
      { tls: false, scheme: "http", port: 443, expectedParsedPort: "443" },
      { tls: true, scheme: "https", port: 80, expectedParsedPort: "80" },
    ];

    for (const { tls, scheme, port, expectedParsedPort } of cases) {
      const urls = computeCompanionReachableUrls(
        makeCompanionState({
          addresses: { lan: ["[fe80::1]", "[2001:db8::1]"], tailscale: [] },
          config: { customHost: "[fe80::1]", port, tls },
        }),
      );
      expect(urls).toEqual([
        `${scheme}://[fe80::1]:${String(port)}`,
        `${scheme}://[2001:db8::1]:${String(port)}`,
      ]);
      for (const url of urls) {
        expect(url).not.toContain("[[");
        expect(url).not.toContain("]]");
        expect(url.endsWith(`:${String(port)}`)).toBe(true);
        const parsed = new URL(url);
        expect(parsed.hostname.startsWith("[")).toBe(true);
        expect(parsed.hostname.endsWith("]")).toBe(true);
        expect(parsed.port).toBe(expectedParsedPort);
      }
    }
  });

  it("returns empty array when port is 0 and prefers explicit reachableUrls when provided", () => {
    fc.assert(
      fc.property(
        fc.array(singleFormHostArb, { maxLength: 5 }),
        fc.array(fc.webUrl(), { maxLength: 5 }),
        (lan, explicitUrls) => {
          expect(
            computeCompanionReachableUrls(
              makeCompanionState({
                addresses: { lan, tailscale: [] },
                config: { port: 0 },
              }),
            ),
          ).toEqual([]);

          expect(
            computeCompanionReachableUrls(
              makeCompanionState({
                addresses: { lan, tailscale: [] },
                config: { port: 8443 },
                reachableUrls: explicitUrls,
              }),
            ),
          ).toEqual(explicitUrls);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("deduplicates equivalent bracketed and unbracketed IPv6 hosts", () => {
    fc.assert(
      fc.property(
        unbracketedIpv6Arb,
        fc.integer({ min: 1, max: 65535 }),
        fc.boolean(),
        (ipv6, port, tls) => {
          const scheme = tls ? "https" : "http";
          const expected = [`${scheme}://[${ipv6}]:${String(port)}`];
          const bracketedFirst = computeCompanionReachableUrls(
            makeCompanionState({
              addresses: { lan: [ipv6], tailscale: [`[${ipv6}]`] },
              config: { customHost: `[${ipv6}]`, port, tls },
            }),
          );
          expect(new Set(bracketedFirst).size).toBe(bracketedFirst.length);
          expect(bracketedFirst).toEqual(expected);

          const unbracketedFirst = computeCompanionReachableUrls(
            makeCompanionState({
              addresses: { lan: [`[${ipv6}]`], tailscale: [ipv6] },
              config: { customHost: ipv6, port, tls },
            }),
          );
          expect(new Set(unbracketedFirst).size).toBe(unbracketedFirst.length);
          expect(unbracketedFirst).toEqual(expected);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("handles null or partial addresses/devices/config gracefully without throwing (#2525)", () => {
    const nullAddresses = {
      ...makeCompanionState(),
      addresses: null,
      devices: null,
      reachableUrls: null,
    } as unknown as DesktopMobileCompanionState;
    expect(computeCompanionReachableUrls(nullAddresses)).toEqual([]);

    const partialNested = {
      ...makeCompanionState({
        config: { customHost: "mac.tailnet.ts.net", port: 48210, tls: true },
      }),
      addresses: {
        lan: null,
        tailscale: undefined,
        vpn: null,
        dns: ["win.tailnet.ts.net"],
      },
      reachableUrls: undefined,
    } as unknown as DesktopMobileCompanionState;
    expect(computeCompanionReachableUrls(partialNested)).toEqual([
      "https://mac.tailnet.ts.net:48210",
      "https://win.tailnet.ts.net:48210",
    ]);
  });

  it("normalizeDesktopMobileCompanionState safely normalizes arbitrary malformed root, pairing, and device payloads", () => {
    for (const invalidRoot of [null, undefined, "", 42, true, []]) {
      const normalized = normalizeDesktopMobileCompanionState(invalidRoot);
      expect(normalized.running).toBe(false);
      expect(normalized.config.port).toBe(48210);
      expect(normalized.devices).toEqual([]);
      expect(normalized.addresses).toEqual({ lan: [], tailscale: [] });
    }

    const malformed = normalizeDesktopMobileCompanionState({
      running: "yes",
      hostId: 123,
      hostName: null,
      listenPort: 0,
      config: { port: -5, tls: "no", advertiseMdns: null, customHost: "  " },
      pairing: {
        pairId: "p1",
        pin: null,
        pairingUri: 99,
        qrSvg: {},
        expiresAt: "never",
      },
      lastPairingOutcome: { kind: "unknown_kind", at: "bad" },
      devices: [
        null,
        undefined,
        123,
        { deviceId: "   " },
        {
          deviceId: "d-1",
          deviceName: null,
          platform: null,
          appVersion: 12,
          lastSeenAt: 12345,
          activeSse: "true",
          activeConnections: -4,
        },
        {
          deviceId: "d-1",
          deviceName: "Duplicate ignored",
          platform: "ios",
        },
        {
          id: "d-2",
          name: "Trimmed Device",
          platform: "  Android  ",
          sessionMode: "dedicated",
          activeSse: true,
          activeConnections: 2.9,
        },
      ],
    });

    expect(malformed.running).toBe(false);
    expect(malformed.hostName).toBe("");
    expect(malformed.listenPort).toBeUndefined();
    expect(malformed.config).toEqual({
      enabled: false,
      port: 48210,
      advertiseMdns: true,
      tls: true,
    });
    expect(malformed.pairing).toEqual({
      pairId: "p1",
      pin: "",
      pairingUri: "",
      qrSvg: "",
      expiresAt: 0,
    });
    expect(malformed.lastPairingOutcome).toBeUndefined();
    expect(malformed.devices).toEqual([
      {
        deviceId: "d-1",
        deviceName: "d-1",
        platform: "",
        createdAt: "",
        lastSeenAt: "",
        sessionMode: "delegated",
        activeSse: false,
        activeConnections: 0,
      },
      {
        deviceId: "d-2",
        deviceName: "Trimmed Device",
        platform: "Android",
        createdAt: "",
        lastSeenAt: "",
        sessionMode: "dedicated",
        activeSse: true,
        activeConnections: 2,
      },
    ]);
  });
});
