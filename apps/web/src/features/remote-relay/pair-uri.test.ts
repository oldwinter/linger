import { describe, expect, it } from "vitest";

import { bytesToHex, encodeKey, hexToBytes } from "./noise-xk";
import {
  formatPairUri,
  isPairUriExpired,
  isTailscaleHostUrl,
  PairUriError,
  parsePairUri,
} from "./pair-uri";

const SAMPLE_HOST_PUB_HEX =
  "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13";
const SAMPLE_HOST_ID = "d19bf3f082782c87b783fe7134698aef";
const SAMPLE_HOST_KEY = encodeKey(hexToBytes(SAMPLE_HOST_PUB_HEX));

describe("parsePairUri", () => {
  it("parses both linger://pair?d=... and lingerx://pair?d=... payloads", () => {
    const uriLegacy = formatPairUri(
      {
        name: "Studio Mac",
        hostKey: SAMPLE_HOST_KEY,
        invite: "aW52aXRlX3Rva2VuXzEyMzQ",
        expiresAt: "2030-01-01T00:00:00Z",
        lan: ["ws://192.168.1.20:7787/", "ws://100.64.12.8:7787"],
        relays: [
          {
            id: "cloud-us",
            url: "wss://relay.lingerx.example/",
            label: "US Relay",
            spkiPins: ["pin-primary"],
          },
        ],
      },
      "linger",
    );
    const uriCanonical = formatPairUri(
      {
        name: "Studio Mac",
        hostKey: SAMPLE_HOST_KEY,
        invite: "aW52aXRlX3Rva2VuXzEyMzQ",
        lan: ["ws://192.168.1.20:7787"],
        relays: [
          {
            id: "cloud-us",
            url: "wss://relay.lingerx.example",
            label: "US Relay",
          },
        ],
      },
      "lingerx",
    );

    const parsedLegacy = parsePairUri(`  ${uriLegacy}  `);
    expect(parsedLegacy.version).toBe(1);
    expect(parsedLegacy.name).toBe("Studio Mac");
    expect(parsedLegacy.hostKey).toBe(SAMPLE_HOST_KEY);
    expect(bytesToHex(parsedLegacy.hostPublicKey)).toBe(SAMPLE_HOST_PUB_HEX);
    expect(parsedLegacy.hostId).toBe(SAMPLE_HOST_ID);
    expect(parsedLegacy.invite).toBe("aW52aXRlX3Rva2VuXzEyMzQ");
    expect(parsedLegacy.lan).toEqual(["ws://192.168.1.20:7787"]);
    expect(parsedLegacy.tailscale).toEqual(["ws://100.64.12.8:7787"]);
    expect(parsedLegacy.relays).toEqual([
      {
        id: "cloud-us",
        url: "wss://relay.lingerx.example",
        label: "US Relay",
        spkiPins: ["pin-primary"],
      },
    ]);
    expect(
      isPairUriExpired(parsedLegacy, new Date("2026-12-13T00:00:00Z")),
    ).toBe(false);
    expect(
      isPairUriExpired(parsedLegacy, new Date("2031-01-01T00:00:00Z")),
    ).toBe(true);

    const parsedCanonical = parsePairUri(uriCanonical);
    expect(parsedCanonical.hostId).toBe(SAMPLE_HOST_ID);
    expect(parsedCanonical.relays[0]?.url).toBe("wss://relay.lingerx.example");
  });

  it("folds standalone legacy relay string and deduplicates endpoints", () => {
    const rawJson = JSON.stringify({
      v: 1,
      host_key: SAMPLE_HOST_PUB_HEX,
      invite: "invite_only_token",
      relay: "https://relay.example.com/",
      relays: [
        { id: "r1", url: "https://relay.example.com", label: "Primary" },
      ],
      lan: ["ws://192.168.1.5:7787", "ws://192.168.1.5:7787/"],
    });
    const encoded = Buffer.from(rawJson, "utf8").toString("base64url");
    const parsed = parsePairUri(`lingerx://pair?d=${encoded}`);

    expect(parsed.name).toBe("Desktop");
    expect(parsed.hostKey).toBe(SAMPLE_HOST_KEY);
    expect(parsed.relays).toHaveLength(1);
    expect(parsed.relays[0]?.url).toBe("https://relay.example.com");
    expect(parsed.lan).toEqual(["ws://192.168.1.5:7787"]);
  });

  it("classifies Tailscale CGNAT and .ts.net endpoints accurately", () => {
    expect(isTailscaleHostUrl("ws://100.64.0.1:7787")).toBe(true);
    expect(isTailscaleHostUrl("ws://100.127.255.254:7787")).toBe(true);
    expect(isTailscaleHostUrl("ws://[fd7a:115c:a1e0::1]:7787")).toBe(true);
    expect(isTailscaleHostUrl("wss://studio.tailnet.ts.net")).toBe(true);
    expect(isTailscaleHostUrl("wss://mac.tail123.ts.net.")).toBe(true);
    expect(isTailscaleHostUrl("wss://evil.ts.net")).toBe(false);
    expect(isTailscaleHostUrl("wss://.ts.net")).toBe(false);
    expect(isTailscaleHostUrl("wss://a..ts.net")).toBe(false);
    expect(isTailscaleHostUrl("wss://mac.tail123.ts.net..")).toBe(false);
    expect(isTailscaleHostUrl("ws://100.064.0.1:7787")).toBe(false);
    expect(isTailscaleHostUrl("ws://100.0100.0.1:7787")).toBe(false);
    expect(isTailscaleHostUrl("ws://100.64.00.1:7787")).toBe(false);
    expect(isTailscaleHostUrl("ws://100.63.0.1:7787")).toBe(false);
    expect(isTailscaleHostUrl("ws://100.128.0.1:7787")).toBe(false);
    expect(isTailscaleHostUrl("ws://192.168.1.20:7787")).toBe(false);
    expect(
      isTailscaleHostUrl("ws://192.168.1.20:7787/mac.tail123.ts.net"),
    ).toBe(false);
  });

  it("rejects malformed, unsafe, or incomplete pairing URIs with structured codes", () => {
    const cases: readonly [string, string][] = [
      ["", "EMPTY"],
      ["lingerx://pair?d=abc\n", "CONTROL_CHARS"],
      ["not a uri", "INVALID_URI"],
      ["https://pair?d=abc", "UNSUPPORTED_SCHEME"],
      ["lingerx://user@pair?d=abc", "INVALID_TARGET"],
      ["lingerx://other?d=abc", "INVALID_TARGET"],
      ["lingerx://pair?v=1", "MISSING_DATA"],
      ["lingerx://pair?d=***not-base64***", "INVALID_ENCODING"],
      [
        `lingerx://pair?d=${Buffer.from("not-json").toString("base64url")}`,
        "INVALID_JSON",
      ],
      [
        `lingerx://pair?d=${Buffer.from(
          JSON.stringify({ v: 2, host_key: SAMPLE_HOST_KEY, invite: "ok" }),
        ).toString("base64url")}`,
        "UNSUPPORTED_VERSION",
      ],
      [
        `lingerx://pair?d=${Buffer.from(
          JSON.stringify({ v: 1, host_key: "short", invite: "ok" }),
        ).toString("base64url")}`,
        "INVALID_HOST_KEY",
      ],
      [
        `lingerx://pair?d=${Buffer.from(
          JSON.stringify({
            v: 1,
            host_key: SAMPLE_HOST_KEY,
            invite: "bad invite with spaces",
            relay: "wss://relay.example.com",
          }),
        ).toString("base64url")}`,
        "INVALID_INVITE",
      ],
      [
        `lingerx://pair?d=${Buffer.from(
          JSON.stringify({
            v: 1,
            host_key: SAMPLE_HOST_KEY,
            invite: "valid_invite",
            relay: "wss://user:pass@relay.example.com",
          }),
        ).toString("base64url")}`,
        "INVALID_ENDPOINT",
      ],
      [
        `lingerx://pair?d=${Buffer.from(
          JSON.stringify({
            v: 1,
            host_key: SAMPLE_HOST_KEY,
            invite: "valid_invite",
            lan: [],
            relays: [],
          }),
        ).toString("base64url")}`,
        "NO_ENDPOINTS",
      ],
    ];

    for (const [input, expectedCode] of cases) {
      let caught: unknown;
      try {
        parsePairUri(input);
      } catch (err) {
        caught = err;
      }
      expect(caught, input).toBeInstanceOf(PairUriError);
      expect((caught as PairUriError).code, input).toBe(expectedCode);
    }
  });

  it("parses optional vpn endpoints, routes Tailscale URLs out of vpn, and stays backward-compatible with legacy URIs", () => {
    const uriWithVpn = formatPairUri({
      name: "Studio Mac",
      hostKey: SAMPLE_HOST_KEY,
      invite: "invite_vpn_1",
      lan: ["ws://192.168.1.20:39081"],
      vpn: [
        "ws://10.126.126.2:39081/",
        "ws://100.88.1.2:39081",
        "ws://10.200.0.2:39081",
      ],
      relays: [
        { id: "r1", url: "wss://relay.lingerx.example", label: "Cloud" },
      ],
    });
    const parsedWithVpn = parsePairUri(uriWithVpn);
    expect(parsedWithVpn.lan).toEqual(["ws://192.168.1.20:39081"]);
    expect(parsedWithVpn.tailscale).toEqual(["ws://100.88.1.2:39081"]);
    expect(parsedWithVpn.vpn).toEqual([
      "ws://10.126.126.2:39081",
      "ws://10.200.0.2:39081",
    ]);

    const vpnOnly = parsePairUri(
      formatPairUri({
        name: "EasyTier Host",
        hostKey: SAMPLE_HOST_KEY,
        invite: "invite_vpn_only",
        vpn: ["ws://10.126.126.9:39081"],
      }),
    );
    expect(vpnOnly.lan).toEqual([]);
    expect(vpnOnly.relays).toEqual([]);
    expect(vpnOnly.vpn).toEqual(["ws://10.126.126.9:39081"]);

    // Legacy URI with no vpn field parses with empty vpn[] and formatPairUri omits vpn when empty.
    const legacyNoVpnUri = formatPairUri({
      name: "Legacy Host",
      hostKey: SAMPLE_HOST_KEY,
      invite: "invite_legacy",
      lan: ["ws://192.168.1.20:39081"],
    });
    const parsedLegacy = parsePairUri(legacyNoVpnUri);
    expect(parsedLegacy.vpn).toEqual([]);
    const rawPayload = JSON.parse(
      Buffer.from(
        new URL(legacyNoVpnUri).searchParams.get("d")!,
        "base64url",
      ).toString("utf8"),
    ) as Record<string, unknown>;
    expect("vpn" in rawPayload).toBe(false);
  });
});
