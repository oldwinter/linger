import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "../src/sensitive-text.js";
import {
  truncateUtf16,
  truncateUtf16WithEllipsis,
} from "../src/text-truncate.js";

describe("redactSensitiveText", () => {
  it("redacts PEM private keys, Bearer/Basic auth headers, and full cookie headers", () => {
    expect(
      redactSensitiveText(
        "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      ),
    ).toBe("[Redacted private key]");

    expect(redactSensitiveText("Authorization: Bearer tok-secret-12345")).toBe(
      "Authorization: Bearer [Redacted]",
    );

    expect(redactSensitiveText("Authorization: Basic dXNlcjpwYXNz")).toBe(
      "Authorization: Basic [Redacted]",
    );

    expect(redactSensitiveText("Proxy-Authorization: Basic dXNlcjpwYXNz")).toBe(
      "Proxy-Authorization: Basic [Redacted]",
    );

    expect(
      redactSensitiveText(
        "Authorization: CustomScheme secret-val\nCookie: a=1; session=secret\nSet-Cookie: sid=xyz; HttpOnly",
      ),
    ).toBe(
      "Authorization: [Redacted]\nCookie: [Redacted]\nSet-Cookie: [Redacted]",
    );
  });

  it("does not over-redact ordinary prose containing the word Basic", () => {
    expect(redactSensitiveText("Basic usage of the tool failed")).toBe(
      "Basic usage of the tool failed",
    );
    expect(redactSensitiveText("Basic authentication failed")).toBe(
      "Basic authentication failed",
    );
  });

  it("preserves trailing prose after mid-sentence Bearer and Basic auth headers", () => {
    expect(
      redactSensitiveText(
        "401 with Authorization: Bearer tok-secret-12345 while calling upstream",
      ),
    ).toBe("401 with Authorization: Bearer [Redacted] while calling upstream");

    expect(
      redactSensitiveText(
        "407 with Proxy-Authorization: Basic dXNlcjpwYXNz while calling proxy",
      ),
    ).toBe(
      "407 with Proxy-Authorization: Basic [Redacted] while calling proxy",
    );

    expect(
      redactSensitiveText(
        "Authorization: Basic dXNlcjpwYXNz after retry succeeded",
      ),
    ).toBe("Authorization: Basic [Redacted] after retry succeeded");
  });

  it("redacts both auth and cookie headers on the same line without exempting Bearer inside cookies", () => {
    expect(
      redactSensitiveText(
        "Authorization: Bearer tok-secret-12345; Cookie: a=1; session=secret",
      ),
    ).toBe("Authorization: Bearer [Redacted]; Cookie: [Redacted]");

    expect(redactSensitiveText("Cookie: Bearer foo; session=secret")).toBe(
      "Cookie: [Redacted]",
    );

    expect(redactSensitiveText("Set-Cookie: Basic bar; HttpOnly")).toBe(
      "Set-Cookie: [Redacted]",
    );
  });

  it("redacts JSON array cookie/authorization values and non-HTTP or empty-user credential URLs", () => {
    const token = "secret" + "-header-" + "999";
    const jsonPayload = JSON.stringify({
      "set-cookie": ["sid=abc; HttpOnly", "csrf=xyz"],
      "proxy-authorization": ["Basic " + "dXNlcjpwYXNz"],
      authorization: ["Bearer " + token],
    });
    const redactedJson = redactSensitiveText(jsonPayload);
    expect(redactedJson).not.toContain("sid=abc");
    expect(redactedJson).not.toContain("csrf=xyz");
    expect(redactedJson).not.toContain("dXNlcjpwYXNz");
    expect(redactedJson).not.toContain(token);

    const pgUrl =
      "postgres://" + "admin" + ":" + "p4ssw0rd" + "@db.internal:5432/app";
    const wssUrl = "wss://" + "svc" + ":" + "wssecret" + "@relay.internal/ws";
    const patUrl =
      "https://" + ":" + "pat_value_123" + "@git.example.test/repo.git";
    const redactedUrls = redactSensitiveText(`${pgUrl} ${wssUrl} ${patUrl}`);
    expect(redactedUrls).toBe(
      "postgres://[Redacted]:[Redacted]@db.internal:5432/app wss://[Redacted]:[Redacted]@relay.internal/ws https://[Redacted]:[Redacted]@git.example.test/repo.git",
    );

    // Pathological unclosed bracketed value stays strictly linear.
    const startedAt = performance.now();
    const unclosed = `"set-cookie": [` + "a".repeat(30_000);
    expect(redactSensitiveText(unclosed)).toContain('"set-cookie"');
    expect(performance.now() - startedAt).toBeLessThan(200);
  });
});

describe("UTF-16 surrogate-safe truncation", () => {
  it("never leaves a trailing lone high surrogate at truncation boundaries", () => {
    const emoji = "😀";
    const text = `ab${emoji}cd`;
    // Index 2 is high surrogate, index 3 is low surrogate.
    expect(truncateUtf16(text, 3)).toBe("ab");
    expect(truncateUtf16(text, 4)).toBe(`ab${emoji}`);
    expect(truncateUtf16(text, 0)).toBe("");

    expect(truncateUtf16WithEllipsis(text, 4)).toBe("ab…");
    expect(truncateUtf16WithEllipsis(text, 5)).toBe(`ab${emoji}…`);
    expect(truncateUtf16WithEllipsis(text, 1)).toBe("…");
    expect(truncateUtf16WithEllipsis(text, 0)).toBe("");
  });
});
