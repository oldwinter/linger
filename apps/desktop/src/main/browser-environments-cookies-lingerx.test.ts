// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import type { Cookie, CookiesSetDetails, Session } from "electron";
import { describe, expect, it, vi } from "vitest";

import { parseSetCookieDate } from "./browser-environments-cookies-lingerx.js";
import {
  importManualCookiesToSession,
  normalizeManageableDomain,
  parseManualCookiesForDomain,
} from "./browser-environments-lingerx.js";

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: "strict" | "lax" | "no_restriction";
  expirationDate?: number;
}

function createStatefulMockSession(initial: readonly StoredCookie[] = []): {
  readonly ses: Session;
  readonly store: Map<string, StoredCookie>;
  readonly getMock: ReturnType<typeof vi.fn<() => Promise<Cookie[]>>>;
  readonly setMock: ReturnType<
    typeof vi.fn<(details: CookiesSetDetails) => Promise<void>>
  >;
  readonly removeMock: ReturnType<
    typeof vi.fn<(rawUrl: string, name: string) => Promise<void>>
  >;
  readonly baseSet: (details: CookiesSetDetails) => Promise<void>;
} {
  const store = new Map<string, StoredCookie>();
  const keyOf = (name: string, domain: string, path: string): string =>
    `${name}\0${domain.replace(/^\./, "").toLowerCase()}\0${path || "/"}`;

  for (const c of initial) {
    store.set(keyOf(c.name, c.domain, c.path), { ...c });
  }

  const getMock = vi.fn<() => Promise<Cookie[]>>(async () =>
    [...store.values()].map(
      (c): Cookie => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        hostOnly: c.hostOnly,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        session: c.expirationDate === undefined,
        sameSite: c.sameSite ?? "unspecified",
        ...(c.expirationDate !== undefined
          ? { expirationDate: c.expirationDate }
          : {}),
      }),
    ),
  );
  const baseSet = async (details: CookiesSetDetails): Promise<void> => {
    const parsedUrl = new URL(details.url);
    const hostOnly = !details.domain;
    const domain = details.domain ?? parsedUrl.hostname;
    const cookiePath = details.path ?? "/";
    const k = keyOf(details.name ?? "", domain, cookiePath);
    if (
      typeof details.expirationDate === "number" &&
      details.expirationDate <= Math.floor(Date.now() / 1000)
    ) {
      store.delete(k);
      return;
    }
    store.set(k, {
      name: details.name ?? "",
      value: details.value ?? "",
      domain,
      hostOnly,
      path: cookiePath,
      secure: Boolean(details.secure),
      httpOnly: Boolean(details.httpOnly),
      ...(details.sameSite && details.sameSite !== "unspecified"
        ? { sameSite: details.sameSite }
        : {}),
      ...(details.expirationDate !== undefined
        ? { expirationDate: details.expirationDate }
        : {}),
    });
  };
  const setMock = vi.fn<(details: CookiesSetDetails) => Promise<void>>(baseSet);
  const removeMock = vi.fn<(rawUrl: string, name: string) => Promise<void>>(
    async (rawUrl: string, name: string) => {
      const parsedUrl = new URL(rawUrl);
      const k = keyOf(name, parsedUrl.hostname, parsedUrl.pathname || "/");
      store.delete(k);
    },
  );

  const ses = {
    cookies: {
      get: getMock,
      set: setMock,
      remove: removeMock,
    },
  } as unknown as Session;

  return { ses, store, getMock, setMock, removeMock, baseSet };
}

describe("browser-environments-cookies-lingerx (#2683 hardening)", () => {
  it("rejects ICANN and private public suffixes in TS with exact Go daemon parity", () => {
    const coUkPaste = parseManualCookiesForDomain(
      "co.uk",
      JSON.stringify([
        { name: "sid", value: "1", domain: ".co.uk", path: "/", secure: true },
        {
          name: "bank",
          value: "2",
          domain: "bank.co.uk",
          path: "/",
          secure: true,
        },
      ]),
    );
    expect(coUkPaste.ok).toBe(false);
    expect(coUkPaste.errorCode).toBe("INVALID_DOMAIN");
    expect(coUkPaste.cookies).toEqual([]);

    for (const suffix of [
      "co.uk",
      ".co.uk",
      "CO.UK",
      "com.cn",
      "org.uk",
      "edu.cn",
      "foo.sch.uk",
      "foo.ck",
      "xn--55qx5d.cn",
      "xn--fiqs8s",
      "github.io",
      "s3.amazonaws.com",
      "appspot.com",
      "vercel.app",
      "pages.dev",
      "github.com.",
      "..github.com",
      "localhost",
      "127.0.0.1",
      "[::1]",
      "github.com\r\n",
    ]) {
      expect(normalizeManageableDomain(suffix)).toBeUndefined();
      const res = parseManualCookiesForDomain(suffix, "sid=1");
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("INVALID_DOMAIN");
    }

    for (const validDomain of [
      "example.co.uk",
      "foo.github.io",
      "mybucket.s3.amazonaws.com",
      "www.ck",
      "foo.xn--55qx5d.cn",
    ]) {
      expect(normalizeManageableDomain(validDomain)).toBe(validDomain);
      const res = parseManualCookiesForDomain(validDomain, "sid=1");
      expect(res.ok).toBe(true);
      expect(res.domain).toBe(validDomain);
    }

    const s3Super = parseManualCookiesForDomain(
      "amazonaws.com",
      JSON.stringify([
        {
          name: "super",
          value: "1",
          domain: ".s3.amazonaws.com",
          path: "/",
          secure: true,
        },
      ]),
    );
    expect(s3Super.ok).toBe(false);
    expect(s3Super.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
  });

  it("enforces RFC 6265bis __Host- and __Secure- prefix rules and omits domain for host-only Electron cookies", async () => {
    const poc = parseManualCookiesForDomain(
      "app.example.com",
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "x",
          domain: ".app.example.com",
          path: "/admin",
          secure: false,
        },
        {
          name: "__Secure-tok",
          value: "y",
          domain: "app.example.com",
          path: "/",
          secure: false,
        },
      ]),
    );
    expect(poc.ok).toBe(false);
    expect(poc.errorCode).toBe("INVALID_COOKIE_PREFIX");
    expect(poc.cookies).toEqual([]);

    const invalidPayloads = [
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: false,
        },
      ]),
      JSON.stringify([
        {
          name: "__host-sid",
          value: "1",
          domain: "app.example.com",
          path: "/admin",
          secure: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__HOST-sid",
          value: "1",
          domain: "app.example.com",
          secure: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: "app.example.com",
          path: "admin",
          secure: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: ".app.example.com",
          path: "/",
          secure: true,
          hostOnly: true,
        },
      ]),
      JSON.stringify([
        {
          name: "__Host-sid",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: true,
          hostOnly: false,
        },
      ]),
      JSON.stringify([
        {
          name: "__SECURE-tok",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: false,
        },
      ]),
      JSON.stringify([
        {
          name: "ok",
          value: "1",
          domain: "app.example.com",
          path: "/",
          secure: true,
        },
        {
          name: "__Host-bad",
          value: "2",
          domain: ".app.example.com",
          path: "/",
          secure: true,
        },
      ]),
      "Set-Cookie: __Host-sid=abc; Domain=app.example.com; Path=/; Secure; HttpOnly",
      "Set-Cookie: __Host-sid=abc; Secure; HttpOnly",
      "Set-Cookie: __Host-sid=abc; Path=/; HttpOnly",
      "Set-Cookie: __Secure-tok=abc; Path=/; HttpOnly",
      "# Netscape HTTP Cookie File\napp.example.com\tTRUE\t/\tTRUE\t1893456000\t__Host-sid\tabc\n",
    ];
    for (const payload of invalidPayloads) {
      const res = parseManualCookiesForDomain("app.example.com", payload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("INVALID_COOKIE_PREFIX");
      expect(res.cookies).toEqual([]);
    }

    const validJson = JSON.stringify([
      {
        name: "__Host-sid",
        value: "v1",
        domain: "app.example.com",
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: true,
      },
      {
        name: "__Secure-tok",
        value: "v2",
        domain: ".app.example.com",
        path: "/admin",
        secure: true,
        httpOnly: true,
      },
    ]);
    const { ses, setMock } = createStatefulMockSession();
    const written = await importManualCookiesToSession(
      ses,
      "app.example.com",
      validJson,
    );
    expect(written).toBe(2);
    expect(setMock).toHaveBeenCalledTimes(2);
    const firstDetails = setMock.mock.calls[0]?.[0];
    const secondDetails = setMock.mock.calls[1]?.[0];
    expect(firstDetails?.url).toBe("https://app.example.com/");
    expect(firstDetails?.domain).toBeUndefined();
    expect(firstDetails?.secure).toBe(true);
    expect(firstDetails?.httpOnly).toBe(true);
    expect(secondDetails?.url).toBe("https://app.example.com/admin");
    expect(secondDetails?.domain).toBe(".app.example.com");
    expect(secondDetails?.secure).toBe(true);

    const nsValid = parseManualCookiesForDomain(
      "app.example.com",
      "# Netscape HTTP Cookie File\napp.example.com\tFALSE\t/\tTRUE\t1893456000\t__Host-sid\tabc\n",
    );
    expect(nsValid.ok).toBe(true);
    expect(nsValid.cookies[0]?.hostOnly).toBe(true);
  });

  it("parses Set-Cookie attributes faithfully, blocks cross-domain and duplicate Domain=, preserves HttpOnly and Max-Age<=0 immediate expiry", async () => {
    for (const payload of [
      "session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
      "Set-Cookie: session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
      "Cookie: session=secret123; Domain=evil.com; Path=/; Secure; HttpOnly",
      "session=secret123; Domain=evil.com; Domain=github.com; Path=/; Secure; HttpOnly",
      "session=secret123; Domain=github.com; Domain=evil.com; Path=/; Secure; HttpOnly",
      "Set-Cookie: ok=1; Path=/; Secure; HttpOnly\nSet-Cookie: bad=2; Domain=evil.com; Path=/; Secure",
    ]) {
      const res = parseManualCookiesForDomain("github.com", payload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
      expect(res.rejectedDomains).toContain("evil.com");
      expect(res.cookies).toEqual([]);
    }

    // [P2-4] Duplicate Domain= attributes are unconditionally rejected even when identical or matching.
    for (const dupPayload of [
      "Set-Cookie: sid=abc; Domain=github.com; Domain=github.com; Path=/",
      "Set-Cookie: sid=abc; Domain=github.com; domain=github.com; Path=/; Secure",
      "sid=abc; Domain=github.com; Domain=api.github.com; Path=/; Secure",
      "Set-Cookie: ok=1; Path=/; Secure\nSet-Cookie: sid=abc; Domain=github.com; Domain=github.com; Path=/",
    ]) {
      const res = parseManualCookiesForDomain("github.com", dupPayload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
      expect(res.rejectedDomains).toEqual(["(invalid)"]);
      expect(res.cookies).toEqual([]);
    }

    const emptyDomain = parseManualCookiesForDomain(
      "github.com",
      "session=secret123; Domain=; Path=/; Secure; HttpOnly",
    );
    expect(emptyDomain.ok).toBe(false);
    expect(emptyDomain.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
    expect(emptyDomain.rejectedDomains).toEqual(["(invalid)"]);

    // Preserves HttpOnly=true, Secure=false when omitted, Path, SameSite, and Expires.
    const preserved = parseManualCookiesForDomain(
      "github.com",
      "session=secret123; Path=/app; HttpOnly; SameSite=Strict; Expires=Wed, 21 Oct 2037 07:28:00 GMT",
    );
    expect(preserved.ok).toBe(true);
    expect(preserved.cookies).toEqual([
      {
        name: "session",
        value: "secret123",
        domain: "github.com",
        hostOnly: true,
        path: "/app",
        secure: false,
        httpOnly: true,
        sameSite: "strict",
        expirationDate: 2139722880,
      },
    ]);

    // Matching Domain, value containing '=', Secure, HttpOnly, and Max-Age precedence over Expires.
    const withDomain = parseManualCookiesForDomain(
      "github.com",
      "Set-Cookie: tok=abc==; Domain=.github.com; Path=/v2; Secure; HttpOnly; SameSite=Lax; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    expect(withDomain.ok).toBe(true);
    expect(withDomain.cookies[0]?.value).toBe("abc==");
    expect(withDomain.cookies[0]?.domain).toBe(".github.com");
    expect(withDomain.cookies[0]?.hostOnly).toBe(false);
    expect(withDomain.cookies[0]?.secure).toBe(true);
    expect(withDomain.cookies[0]?.httpOnly).toBe(true);
    expect(withDomain.cookies[0]?.sameSite).toBe("lax");
    expect(withDomain.cookies[0]?.expirationDate).toBeGreaterThan(
      Math.floor(Date.now() / 1000),
    );

    // [P2-3 / R3 P2-1] Max-Age<=0, epoch Expires, and historical past Expires (<= now) normalize to deletion sentinel 1.
    const nowSec = Math.floor(Date.now() / 1000);
    for (const immediateExpiryPayload of [
      "Set-Cookie: sid=gone; Max-Age=0; Path=/",
      "Set-Cookie: sid=gone; Max-Age=-10; Path=/",
      "Set-Cookie: sid=gone; Max-Age=0; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
      "Set-Cookie: sid=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
      "Set-Cookie: sid=old; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
      "Set-Cookie: sid=bad_maxage; Max-Age=notanumber; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
    ]) {
      const parsed = parseManualCookiesForDomain(
        "github.com",
        immediateExpiryPayload,
      );
      expect(parsed.ok).toBe(true);
      expect(parsed.cookies[0]?.expirationDate).toBe(1);
      expect(parsed.cookies[0]?.expirationDate).toBeLessThan(nowSec);

      const { ses, setMock } = createStatefulMockSession();
      await importManualCookiesToSession(
        ses,
        "github.com",
        immediateExpiryPayload,
      );
      expect(setMock).toHaveBeenCalledWith(
        expect.objectContaining({ name: "sid", expirationDate: 1 }),
      );
    }

    // Future Expires keeps its timestamp verbatim, and Max-Age takes precedence over past Expires.
    const futureExp = parseManualCookiesForDomain(
      "github.com",
      "Set-Cookie: sid=future; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/",
    );
    expect(futureExp.ok).toBe(true);
    expect(futureExp.cookies[0]?.expirationDate).toBe(4096250880);

    const maxAgeOverPastExp = parseManualCookiesForDomain(
      "github.com",
      "Set-Cookie: sid=maxage_wins; Max-Age=3600; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/",
    );
    expect(maxAgeOverPastExp.ok).toBe(true);
    expect(maxAgeOverPastExp.cookies[0]?.expirationDate).toBeGreaterThanOrEqual(
      nowSec + 3500,
    );

    // [R4 P2-1] Non-existent calendar dates must NOT silently roll over in JS Date.parse;
    // they are rejected identically to Go time.Parse and imported as session cookies.
    for (const invalidDatePayload of [
      "Set-Cookie: sid=leapfail; Expires=Sat, 29 Feb 2025 00:00:00 GMT; Path=/",
      "Set-Cookie: sid=feb31; Expires=Mon, 31 Feb 2031 00:00:00 GMT; Path=/",
      "Set-Cookie: sid=apr31; Expires=Thu, 31 Apr 2030 00:00:00 GMT; Path=/",
      "Set-Cookie: sid=badhour; Expires=Wed, 21 Oct 2030 25:00:00 GMT; Path=/",
    ]) {
      const invalidParsed = parseManualCookiesForDomain(
        "github.com",
        invalidDatePayload,
      );
      expect(invalidParsed.ok).toBe(true);
      expect(invalidParsed.cookies[0]?.expirationDate).toBeUndefined();

      const { ses: invSes, setMock: invSetMock } = createStatefulMockSession();
      await importManualCookiesToSession(
        invSes,
        "github.com",
        invalidDatePayload,
      );
      expect(invSetMock.mock.calls[0]?.[0]?.expirationDate).toBeUndefined();
    }

    // Valid leap-day past -> deletion sentinel 1; valid leap-day future -> exact timestamp
    // under a fixed UTC clock so the assertion is wall-clock independent ([R5 P3-1]).
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
      const validPastLeap = parseManualCookiesForDomain(
        "github.com",
        "Set-Cookie: sid=leap2024; Expires=Thu, 29 Feb 2024 00:00:00 GMT; Path=/",
      );
      expect(validPastLeap.ok).toBe(true);
      expect(validPastLeap.cookies[0]?.expirationDate).toBe(1);

      const validFutureLeap = parseManualCookiesForDomain(
        "github.com",
        "Set-Cookie: sid=leap2028; Expires=Tue, 29 Feb 2028 00:00:00 GMT; Path=/",
      );
      expect(validFutureLeap.ok).toBe(true);
      expect(validFutureLeap.cookies[0]?.expirationDate).toBe(1835395200);
    } finally {
      vi.useRealTimers();
    }

    // Omitted Max-Age and Expires remains a session cookie (expirationDate omitted).
    const sessionCookie = parseManualCookiesForDomain(
      "github.com",
      "Set-Cookie: sid=sess; Path=/",
    );
    expect(sessionCookie.ok).toBe(true);
    expect(sessionCookie.cookies[0]?.expirationDate).toBeUndefined();
    const { ses: sessSes, setMock: sessSetMock } = createStatefulMockSession();
    await importManualCookiesToSession(
      sessSes,
      "github.com",
      "Set-Cookie: sid=sess; Path=/",
    );
    const sessDetails = sessSetMock.mock.calls[0]?.[0];
    expect(sessDetails?.expirationDate).toBeUndefined();
  });

  it("[R5 P2-1 / P3-1] matches Go parseSetCookieDate 1:1 across strict HTTP-date layouts under a fixed clock", () => {
    const fixedNowUnix = 1798329600; // 2026-12-27T00:00:00Z
    const matrix: ReadonlyArray<readonly [string, number | undefined]> = [
      // Fractional seconds (truncated toward zero, never rounding up)
      ["Wed, 21 Oct 2015 07:28:00.000 GMT", 1],
      ["Wed Jan  2 15:04:05.50 2030", 1893596645],
      ["Wed, 21 Oct 2030 07:28:00.999 GMT", 1918798080],
      // Valid RFC 850 (strictly full weekday + hyphenated 2-digit year)
      ["Wednesday, 21-Oct-15 07:28:00 GMT", 1],
      ["Tuesday, 29-Feb-28 00:00:00 GMT", 1835395200],
      // Valid 4-digit hyphenated Netscape/RFC cookie date
      ["Wed, 21-Oct-2015 07:28:00 GMT", 1],
      ["Tue, 29-Feb-2028 00:00:00 GMT", 1835395200],
      ["21-Oct-2015 07:28:00 GMT", 1],
      // Numeric timezone offsets
      ["Wed, 21 Oct 2030 15:28:00 +0800", 1918798080],
      ["Wed, 21 Oct 2015 07:28:00 -0700", 1],
      ["Wed, 21 Oct 2030 07:28:00 +2500", undefined],
      ["Wed, 21 Oct 2030 07:28:00 +0860", undefined],
      // Hybrid weekday/separator/year-width rejections
      ["Wed, 21-Oct-15 07:28:00 GMT", undefined],
      ["Wednesday, 21 Oct 2015 07:28:00 GMT", undefined],
      ["Wed, 21 Oct 15 07:28:00 GMT", undefined],
      ["21-Oct-15 07:28:00 GMT", undefined],
      // Single-digit hour & ambiguous named non-GMT/UTC zones
      ["Wed, 21 Oct 2015 7:28:00 GMT", undefined],
      ["Wed, 21 Oct 2015 07:28:00 MST", undefined],
      ["Wed, 21 Oct 2015 07:28:00 PST", undefined],
      ["Wed, 21 Oct 2015 07:28:00 EST", undefined],
      // Calendar rollovers & out-of-range fields
      ["Sat, 29 Feb 2025 00:00:00 GMT", undefined],
      ["Mon, 31 Feb 2031 00:00:00 GMT", undefined],
      ["Thu, 31 Apr 2030 00:00:00 GMT", undefined],
      ["Mon, 29 Feb 2100 00:00:00 GMT", undefined],
      ["Wed, 00 Oct 2030 07:28:00 GMT", undefined],
      ["Wed, 32 Oct 2030 07:28:00 GMT", undefined],
      ["Wed, 21 Oct 2030 24:00:00 GMT", undefined],
      ["Wed, 21 Oct 2030 00:60:00 GMT", undefined],
      // Valid leap days
      ["Thu, 29 Feb 2024 00:00:00 GMT", 1],
      ["Tue, 29 Feb 2028 00:00:00 GMT", 1835395200],
    ];

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
      for (const [raw, wantExp] of matrix) {
        expect(parseSetCookieDate(raw, fixedNowUnix), raw).toBe(wantExp);
        const res = parseManualCookiesForDomain(
          "github.com",
          `Set-Cookie: sid=v; Expires=${raw}; Path=/`,
        );
        expect(res.ok, raw).toBe(true);
        expect(res.cookies[0]?.expirationDate, raw).toBe(wantExp);
      }

      // Boundary check: at 2028-02-29T00:00:00Z, Expires == now normalizes to 1.
      vi.setSystemTime(new Date("2028-02-29T00:00:00Z"));
      expect(
        parseSetCookieDate("Tue, 29 Feb 2028 00:00:00 GMT", 1835395200),
      ).toBe(1);
      const boundaryRes = parseManualCookiesForDomain(
        "github.com",
        "Set-Cookie: sid=v; Expires=Tue, 29 Feb 2028 00:00:00 GMT; Path=/",
      );
      expect(boundaryRes.ok).toBe(true);
      expect(boundaryRes.cookies[0]?.expirationDate).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks domain consistency before dropping malformed or control-character cookies", () => {
    const cases: ReadonlyArray<{
      readonly payload: string;
      readonly expectedRejected: string;
    }> = [
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "bad\r\ninject", value: "2", domain: "evil.com" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "", value: "2", domain: "evil.com" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "x", value: "a\u0000b", domain: "evil.com" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com" },
          { name: "x", value: "1", domain: "evil.com", path: "/a\r\nb" },
        ]),
        expectedRejected: "evil.com",
      },
      {
        payload:
          "# Netscape HTTP Cookie File\n.github.com\tTRUE\t/\tTRUE\t1893456000\tok\t1\n.evil.com\tTRUE\t/\tTRUE\t1893456000\tbad;name\t2\n",
        expectedRejected: "evil.com",
      },
      {
        payload: "Set-Cookie: ; Domain=evil.com; Path=/; Secure",
        expectedRejected: "evil.com",
      },
      {
        payload: JSON.stringify([
          { name: "ok", value: "1", domain: "github.com\r\n" },
        ]),
        expectedRejected: "(invalid)",
      },
    ];
    for (const tc of cases) {
      const res = parseManualCookiesForDomain("github.com", tc.payload);
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("COOKIE_DOMAIN_MISMATCH");
      expect(res.rejectedDomains).toContain(tc.expectedRejected);
      expect(res.cookies).toEqual([]);
    }

    const crlfName = parseManualCookiesForDomain(
      "github.com",
      JSON.stringify([{ name: "ok\r\n", value: "1", domain: "github.com" }]),
    );
    expect(crlfName.ok).toBe(false);
    expect(crlfName.cookies).toEqual([]);
  });

  it("[P1-1] fails closed before mutating any cookie if pre-import snapshot capture fails", async () => {
    const { ses, store, getMock, setMock, removeMock } =
      createStatefulMockSession([
        {
          name: "theme",
          value: "light",
          domain: "github.com",
          hostOnly: true,
          path: "/",
          secure: true,
          httpOnly: true,
        },
      ]);
    getMock.mockRejectedValueOnce(new Error("cookie store unreadable"));

    await expect(
      importManualCookiesToSession(ses, "github.com", "theme=dark; extra=boom"),
    ).rejects.toThrow("Failed to snapshot existing cookies before import");

    expect(setMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
    expect(store.get("theme\0github.com\0/")?.value).toBe("light");
  });

  it("[P1-2] serializes concurrent cookie imports on the same session so a failing import never clobbers a newer commit", async () => {
    const { ses, store, setMock, baseSet } = createStatefulMockSession([
      {
        name: "theme",
        value: "light",
        domain: "github.com",
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: true,
      },
    ]);

    let releaseImportASecondWrite!: () => void;
    const importAFirstWritten = new Promise<void>((resolve) => {
      let callNum = 0;
      setMock.mockImplementation(async (details: CookiesSetDetails) => {
        callNum += 1;
        if (callNum === 1) {
          // Import A writes theme=dark.
          await baseSet(details);
          resolve();
          return;
        }
        if (callNum === 2) {
          // Import A pauses before failing on cookie #2 while Import B is queued.
          await new Promise<void>((r) => {
            releaseImportASecondWrite = r;
          });
          throw new Error("import A second cookie failed");
        }
        await baseSet(details);
      });
    });

    const importAPromise = importManualCookiesToSession(
      ses,
      "github.com",
      "theme=dark; fail_me=1",
    );
    await importAFirstWritten;

    // Start concurrent Import B committing theme=blue while Import A is in-flight.
    const importBPromise = importManualCookiesToSession(
      ses,
      "github.com",
      "theme=blue",
    );

    // Yield microtasks so Import B queues behind Import A's per-session mutex.
    await Promise.resolve();
    await Promise.resolve();
    expect(store.get("theme\0github.com\0/")?.value).toBe("dark");

    releaseImportASecondWrite();

    await expect(importAPromise).rejects.toThrow(
      "import A second cookie failed",
    );
    await expect(importBPromise).resolves.toBe(1);

    // Import B's committed "blue" must survive intact, never clobbered back to "light".
    expect(store.get("theme\0github.com\0/")?.value).toBe("blue");
  });

  it("rolls back already-written cookies cleanly on mid-batch write failure", async () => {
    const { ses, store, setMock, removeMock, baseSet } =
      createStatefulMockSession([
        {
          name: "first",
          value: "old-value",
          domain: "github.com",
          hostOnly: true,
          path: "/",
          secure: true,
          httpOnly: true,
        },
      ]);
    let writes = 0;
    setMock.mockImplementation(async (details: CookiesSetDetails) => {
      writes += 1;
      if (writes === 3) {
        throw new Error("cookie db busy");
      }
      await baseSet(details);
    });

    await expect(
      importManualCookiesToSession(
        ses,
        "github.com",
        "first=new-value; second=ghost; third=boom",
      ),
    ).rejects.toThrow("cookie db busy");

    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledWith("https://github.com/", "second");
    expect(store.get("first\0github.com\0/")?.value).toBe("old-value");
    expect(store.has("second\0github.com\0/")).toBe(false);
  });

  it("[P2-2] aggregates both primary write failure and rollback failure instead of swallowing rollback errors", async () => {
    const { ses, setMock, removeMock, baseSet } = createStatefulMockSession([
      {
        name: "theme",
        value: "light",
        domain: "github.com",
        hostOnly: true,
        path: "/",
        secure: true,
        httpOnly: true,
      },
    ]);
    let setCalls = 0;
    setMock.mockImplementation(async (details: CookiesSetDetails) => {
      setCalls += 1;
      if (setCalls === 1 || setCalls === 2) {
        await baseSet(details);
        return;
      }
      if (setCalls === 3) {
        throw new Error("primary write io error");
      }
      throw new Error("rollback restore failed");
    });
    removeMock.mockRejectedValueOnce(new Error("rollback remove failed"));

    let caught: unknown;
    try {
      await importManualCookiesToSession(
        ses,
        "github.com",
        "theme=dark; added=1; boom=2",
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const msg = (caught as Error).message;
    expect(msg).toContain("primary write io error");
    expect(msg).toContain("rollback remove failed");
    expect(msg).toContain("rollback restore failed");
  });
});
