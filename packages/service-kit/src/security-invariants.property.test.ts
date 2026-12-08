// Regression commits: c8126360c, 3a97db9d0
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  isCanonicalIpLiteral,
  isDisallowedMetadataOrSpecialIp,
  isLocalOrInternalHostname,
  isMetadataHostname,
  isNonCanonicalNumericHost,
  isPrivateIpAddress,
  isPublicIpAddress,
  normalizeHost,
  validateHostSyntax,
  validatePublicHostSyntax,
} from "./netaddr.js";
import {
  DEFAULT_UNTRUSTED_DATA_NOTICE,
  generateFenceNonce,
  neutralizeFenceTags,
  wrapUntrustedData,
} from "./prompt-fence.js";

const ipv4OctetsArb = fc.tuple(
  fc.integer({ min: 0, max: 255 }),
  fc.integer({ min: 0, max: 255 }),
  fc.integer({ min: 0, max: 255 }),
  fc.integer({ min: 0, max: 255 }),
);

const ipv6GroupsArb = fc.array(fc.integer({ min: 0, max: 0xffff }), {
  minLength: 8,
  maxLength: 8,
});

function formatIpv4(octets: readonly [number, number, number, number]): string {
  return `${octets[0]}.${octets[1]}.${octets[2]}.${octets[3]}`;
}

function formatIpv6Full(groups: readonly number[]): string {
  return groups.map((g) => g.toString(16)).join(":");
}

function formatIpv6Padded(groups: readonly number[]): string {
  return groups.map((g) => g.toString(16).padStart(4, "0")).join(":");
}

function hasControlOrSpaceChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

const RESERVED_TAG_NAMES = [
  "event",
  "system-reminder",
  "recent_messages",
  "agent_memory",
  "summary",
  "untrusted_data",
  "untrusted_webhook_payload",
  "untrusted_external_message",
] as const;

describe("service-kit security invariants (c8126360c, 3a97db9d0)", () => {
  describe("netaddr SSRF IP and host classification (c8126360c, 3a97db9d0)", () => {
    it("enforces mutual exclusion across disallowed, private, and public IP classification for arbitrary IPv4 and IPv6 literals", () => {
      const addressArb = fc.oneof(
        ipv4OctetsArb.map(formatIpv4),
        ipv6GroupsArb.map(formatIpv6Full),
        ipv6GroupsArb.map((g) => `[${formatIpv6Padded(g)}]`),
        ipv4OctetsArb.map((o) => `::ffff:${formatIpv4(o)}`),
        ipv4OctetsArb.map(
          (o) =>
            `::ffff:${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`,
        ),
        fc.string({ maxLength: 64 }),
      );

      fc.assert(
        fc.property(addressArb, (addr) => {
          const disallowed = isDisallowedMetadataOrSpecialIp(addr);
          const priv = isPrivateIpAddress(addr);
          const pub = isPublicIpAddress(addr);

          // At most one of disallowed, private, public may be true.
          const trueCount = Number(disallowed) + Number(priv) + Number(pub);
          expect(trueCount).toBeLessThanOrEqual(1);
          if (disallowed) {
            expect(priv).toBe(false);
            expect(pub).toBe(false);
          }
          if (!isCanonicalIpLiteral(addr)) {
            expect(disallowed).toBe(true);
            expect(priv).toBe(false);
            expect(pub).toBe(false);
          }
        }),
        { numRuns: 150 },
      );
    });

    it("classifies IPv4-mapped IPv6 (dotted, hex, compressed, bracketed) identically to the embedded IPv4 address", () => {
      fc.assert(
        fc.property(
          ipv4OctetsArb,
          fc.boolean(),
          fc.boolean(),
          (octets, uppercase, bracketed) => {
            const v4 = formatIpv4(octets);
            const hi = ((octets[0] << 8) | octets[1]).toString(16);
            const lo = ((octets[2] << 8) | octets[3]).toString(16);
            const forms = [
              `::ffff:${v4}`,
              `0:0:0:0:0:ffff:${v4}`,
              `::ffff:${hi}:${lo}`,
              `0000:0000:0000:0000:0000:ffff:${hi.padStart(4, "0")}:${lo.padStart(4, "0")}`,
            ].map((form) => {
              const cased = uppercase ? form.toUpperCase() : form;
              return bracketed ? `[${cased}]` : cased;
            });

            const expectedDisallowed = isDisallowedMetadataOrSpecialIp(v4);
            const expectedPrivate = isPrivateIpAddress(v4);
            const expectedPublic = isPublicIpAddress(v4);

            for (const mapped of forms) {
              expect(isDisallowedMetadataOrSpecialIp(mapped)).toBe(
                expectedDisallowed,
              );
              expect(isPrivateIpAddress(mapped)).toBe(expectedPrivate);
              expect(isPublicIpAddress(mapped)).toBe(expectedPublic);
            }
          },
        ),
        { numRuns: 100 },
      );
    });

    it("rejects all zoned IP addresses, non-2000::/3 IPv6, and reserved/special IPv4 and IPv6 blocks from isPublicIpAddress", () => {
      const nonPublicIpv4Arb = fc.oneof(
        // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
        fc
          .tuple(
            fc.constantFrom(0, 10, 127),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
          )
          .map(formatIpv4),
        // 169.254.0.0/16 (IMDS/link-local) and 192.168.0.0/16
        fc
          .tuple(
            fc.constantFrom([169, 254] as const, [192, 168] as const),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
          )
          .map(([[a, b], c, d]) => `${a}.${b}.${c}.${d}`),
        // 172.16.0.0/12 and 100.64.0.0/10
        fc
          .tuple(
            fc.integer({ min: 16, max: 31 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
          )
          .map(([b, c, d]) => `172.${b}.${c}.${d}`),
        fc
          .tuple(
            fc.integer({ min: 64, max: 127 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
          )
          .map(([b, c, d]) => `100.${b}.${c}.${d}`),
        // 198.18.0.0/15, 224.0.0.0/4+, 192.88.99.0/24, TEST-NET-1/2/3, Alibaba IMDS
        fc
          .tuple(
            fc.integer({ min: 224, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
            fc.integer({ min: 0, max: 255 }),
          )
          .map(formatIpv4),
        fc.integer({ min: 0, max: 255 }).map((d) => `192.88.99.${d}`),
        fc.integer({ min: 0, max: 255 }).map((d) => `192.0.2.${d}`),
        fc.integer({ min: 0, max: 255 }).map((d) => `198.51.100.${d}`),
        fc.integer({ min: 0, max: 255 }).map((d) => `203.0.113.${d}`),
        fc.constant("100.100.100.200"),
      );

      const nonPublicIpv6Arb = fc.oneof(
        // Zoned addresses
        fc
          .tuple(ipv6GroupsArb, fc.stringMatching(/^[a-z0-9]{1,8}$/u))
          .map(([g, zone]) => `${formatIpv6Full(g)}%${zone}`),
        // Teredo 2001:0000::/32
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x2001, 0x0000, ...g.slice(2)]),
        ),
        // 6to4 2002::/16
        ipv6GroupsArb.map((g) => formatIpv6Full([0x2002, ...g.slice(1)])),
        // Documentation 2001:db8::/32 & RFC 9637 3fff::/20
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x2001, 0x0db8, ...g.slice(2)]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x3fff, g[1]! & 0x0fff, ...g.slice(2)]),
        ),
        // Benchmarking 2001:2:0::/48, ORCHID 2001:10::/28, ORCHIDv2 2001:20::/28
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x2001, 0x0002, 0, ...g.slice(3)]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x2001, 0x0010 | (g[1]! & 0x000f), ...g.slice(2)]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x2001, 0x0020 | (g[1]! & 0x000f), ...g.slice(2)]),
        ),
        // RFC 9602 SRv6 5f00::/16, ULA fc00::/7, link-local fe80::/10, multicast ff00::/8
        ipv6GroupsArb.map((g) => formatIpv6Full([0x5f00, ...g.slice(1)])),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0xfc00 | (g[0]! & 0x01ff), ...g.slice(1)]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0xfe80 | (g[0]! & 0x003f), ...g.slice(1)]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0xff00 | (g[0]! & 0x00ff), ...g.slice(1)]),
        ),
        // SIIT ::ffff:0:0:0/96, Discard 100::/64, NAT64 64:ff9b::/96, AWS IPv6 IMDS
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0, 0, 0, 0, 0xffff, 0, g[6]!, g[7]!]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x0100, 0, 0, 0, ...g.slice(4)]),
        ),
        ipv6GroupsArb.map((g) =>
          formatIpv6Full([0x0064, 0xff9b, 0, 0, 0, 0, g[6]!, g[7]!]),
        ),
        fc.constant("fd00:ec2::254"),
      );

      fc.assert(
        fc.property(fc.oneof(nonPublicIpv4Arb, nonPublicIpv6Arb), (ip) => {
          expect(isPublicIpAddress(ip)).toBe(false);
          expect(validatePublicHostSyntax(ip)).toBeDefined();
        }),
        { numRuns: 150 },
      );
    });

    it("detects non-canonical numeric/octal/hex IPv4 hosts and ensures validatePublicHostSyntax strictly strengthens validateHostSyntax", () => {
      const nonCanonicalNumericArb = fc.oneof(
        // Single decimal integer IP (e.g. 2130706433)
        fc.integer({ min: 0, max: 0xffffffff }).map((n) => String(n)),
        // 0x hex 1-4 parts
        fc
          .array(fc.integer({ min: 0, max: 255 }), {
            minLength: 1,
            maxLength: 4,
          })
          .map((parts) => parts.map((p) => `0x${p.toString(16)}`).join(".")),
        // Leading-zero octal 4-part IPv4
        ipv4OctetsArb.map(([a, b, c, d]) => `0${a}.${b}.${c}.${d}`),
        // 2- or 3-part dotted decimal
        fc
          .tuple(
            fc.integer({ min: 1, max: 255 }),
            fc.integer({ min: 0, max: 65535 }),
          )
          .map(([a, b]) => `${a}.${b}`),
      );

      fc.assert(
        fc.property(nonCanonicalNumericArb, (host) => {
          expect(isNonCanonicalNumericHost(host)).toBe(true);
          expect(validateHostSyntax(host)).toBeDefined();
          expect(validatePublicHostSyntax(host)).toBeDefined();
        }),
        { numRuns: 100 },
      );

      const generalHostArb = fc.oneof(
        fc.string({ maxLength: 48 }),
        fc.constantFrom(
          "localhost",
          "api.localhost.",
          "printer.local",
          "db.internal",
          "router.home.arpa",
          "metadata.google.internal",
          "metadata.goog",
          "instance-data.ec2.internal",
          "127.0.0.1",
          "10.0.0.1",
          "8.8.8.8",
          "example.com",
          "example.com...",
          "[2606:4700:4700::1111]",
        ),
      );

      fc.assert(
        fc.property(generalHostArb, (host) => {
          const baseErr = validateHostSyntax(host);
          const pubErr = validatePublicHostSyntax(host);

          // validatePublicHostSyntax must reject everything validateHostSyntax rejects.
          if (baseErr !== undefined) {
            expect(pubErr).toBeDefined();
          }
          // Metadata and local/internal hosts must always fail public validation.
          if (isMetadataHostname(host)) {
            expect(baseErr).toBeDefined();
            expect(pubErr).toBeDefined();
          }
          if (isLocalOrInternalHostname(host)) {
            expect(pubErr).toBeDefined();
          }
          // Control characters or '%' must always fail host syntax validation.
          const trimmed = host.trim();
          if (
            trimmed === "" ||
            trimmed.includes("%") ||
            hasControlOrSpaceChar(trimmed)
          ) {
            expect(baseErr).toBeDefined();
            expect(pubErr).toBeDefined();
          }
        }),
        { numRuns: 150 },
      );
    });

    it("makes normalizeHost idempotent on standard hostnames and IP literals with whitespace, brackets, case, and trailing dots", () => {
      const hostArb = fc.tuple(
        fc.stringMatching(/^[ \t]{0,3}$/u),
        fc.boolean(),
        fc.oneof(
          fc.stringMatching(/^[A-Za-z0-9.-]{1,32}$/u),
          ipv4OctetsArb.map(formatIpv4),
          ipv6GroupsArb.map(formatIpv6Full),
        ),
        fc.stringMatching(/^\.{0,4}$/u),
        fc.stringMatching(/^[ \t]{0,3}$/u),
      );

      fc.assert(
        fc.property(hostArb, ([pre, bracketed, core, dots, post]) => {
          const input = bracketed
            ? `${pre}[${core}]${post}`
            : `${pre}${core}${dots}${post}`;
          const once = normalizeHost(input);
          const twice = normalizeHost(once);
          expect(twice).toBe(once);
          expect(once).toBe(once.toLowerCase());
          expect(once.endsWith(".")).toBe(false);
        }),
        { numRuns: 100 },
      );
    });
  });

  describe("prompt-fence randomized nonce and tag neutralization (3a97db9d0)", () => {
    it("generates valid 16-hex-char nonces with collision-free entropy across samples", () => {
      const seen = new Set<string>();
      for (let i = 0; i < 64; i += 1) {
        const nonce = generateFenceNonce();
        expect(nonce).toMatch(/^[0-9a-f]{16}$/u);
        seen.add(nonce);
      }
      expect(seen.size).toBe(64);
    });

    it("strips NUL bytes, neutralizes all reserved prompt delimiter tags, and is idempotent", () => {
      const tagInjectionArb = fc
        .tuple(
          fc.string({ maxLength: 24 }),
          fc.constantFrom(...RESERVED_TAG_NAMES),
          fc.boolean(),
          fc.stringMatching(/^[ \t]{0,3}$/u),
          fc.stringMatching(/^[a-z0-9_=" ']{0,20}$/u),
          fc.boolean(),
          fc.string({ maxLength: 24 }),
        )
        .map(([before, tag, closing, ws, attrs, upper, after]) => {
          const name = upper ? tag.toUpperCase() : tag;
          const slash = closing ? "/" : "";
          return `${before}<${ws}${slash}${ws}${name}${attrs ? ` ${attrs}` : ""}>${after}`;
        });

      const rawArb = fc.oneof(
        tagInjectionArb,
        fc.string({ maxLength: 80 }),
        fc
          .tuple(tagInjectionArb, fc.constant("\0"), tagInjectionArb)
          .map(([a, nul, b]) => `${a}${nul}${b}`),
      );

      const rawTagCheck =
        /<\s*\/?\s*(?:event|system-reminder|recent_messages|agent_memory|summary|untrusted_data|untrusted_webhook_payload|untrusted_external_message)\b[^<>\r\n]*>?/iu;

      fc.assert(
        fc.property(rawArb, (raw) => {
          const once = neutralizeFenceTags(raw);
          const twice = neutralizeFenceTags(once);

          expect(once.includes("\0")).toBe(false);
          expect(rawTagCheck.test(once)).toBe(false);
          expect(twice).toBe(once);
        }),
        { numRuns: 150 },
      );
    });

    it("wraps untrusted data with exactly one outer fence, sanitized attributes, and nonce fallback", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 80 }),
          fc.option(fc.string({ maxLength: 32 }), { nil: undefined }),
          fc.option(fc.string({ maxLength: 32 }), { nil: undefined }),
          fc.option(fc.string({ maxLength: 40 }), { nil: undefined }),
          (content, source, nonce, notice) => {
            const wrapped = wrapUntrustedData(content, {
              source,
              nonce,
              notice,
            });

            // Separate the fenced block from any optional trailing notice line
            // (DEFAULT_UNTRUSTED_DATA_NOTICE mentions "<untrusted_data>" in prose).
            let fencedPart = wrapped;
            if (notice !== undefined) {
              const expectedNotice =
                notice.trim() || DEFAULT_UNTRUSTED_DATA_NOTICE;
              expect(wrapped.endsWith(`\n${expectedNotice}`)).toBe(true);
              fencedPart = wrapped.slice(
                0,
                wrapped.length - expectedNotice.length - 1,
              );
            } else {
              expect(wrapped.endsWith("</untrusted_data>")).toBe(true);
            }

            // Must have exactly one opening <untrusted_data ...> and one closing </untrusted_data>
            const openMatches =
              fencedPart.match(/<untrusted_data\b[^>]*>/gu) ?? [];
            const closeMatches = fencedPart.match(/<\/untrusted_data>/gu) ?? [];
            expect(openMatches).toHaveLength(1);
            expect(closeMatches).toHaveLength(1);

            // Extract and verify opening tag attributes contain no raw control/quote-break characters.
            const openTag = openMatches[0]!;
            const nonceMatch = /nonce="([^"]+)"/u.exec(openTag);
            expect(nonceMatch).not.toBeNull();
            const emittedNonce = nonceMatch![1]!;
            expect(emittedNonce.length).toBeGreaterThan(0);
            expect(
              emittedNonce.includes("\0") || /[\r\n"'<>]/u.test(emittedNonce),
            ).toBe(false);

            // If caller-supplied nonce sanitizes empty, fallback is a generated 16-hex nonce.
            const sanitizedCallerNonce = (nonce ?? "")
              .replaceAll("\0", "")
              .replace(/[\r\n]+/gu, " ")
              .replace(/["'<>]/gu, "")
              .trim();
            if (sanitizedCallerNonce === "") {
              expect(emittedNonce).toMatch(/^[0-9a-f]{16}$/u);
            } else {
              expect(emittedNonce).toBe(sanitizedCallerNonce);
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  });
});
