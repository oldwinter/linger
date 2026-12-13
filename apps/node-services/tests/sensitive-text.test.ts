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

  it("redacts prefixed env assignments, provider/LingerX tokens, escaped JSON, CLI flags, PGP blocks, and folded/URL-encoded auth without corrupting benign values", () => {
    const synthGh = "gh" + "p_" + "AbCdEfGhIj0123456789KlMnOpQrStUvWxYz";
    const synthAws = "AK" + "IA" + "0123456789ABCDEF";
    const synthStripe = "sk" + "_live_" + "0123456789abcdefABCDEF99";
    const synthGl = "gl" + "pat-" + "AbCdEf0123456789_-Xy";
    const synthLinger = "th" + "_run_" + "AbCdEf0123456789xyz";
    const synthJwt =
      "eyJhbGciOiJIUzI1NiJ9" +
      "." +
      "eyJzdWIiOiJ1c3JfMTIzNDUifQ" +
      "." +
      "SigPart0123456789AbCd";
    const synthSecret = "val" + "_secret_987654321";
    const synthPass = "DbP" + "4ssWord_9876";
    const synthB64 = Buffer.from("svc:" + synthPass).toString("base64");
    const pgpBlock =
      "-----BEG" +
      "IN PGP PRIVATE KEY BLOCK-----\nVersion: Test\n\nlQOYBGbody1234567890\n-----END PGP PRIVATE KEY BLOCK-----";

    const samples = [
      `export OPENAI_API_KEY=${synthSecret} && pnpm dev`,
      `DATABASE_PASSWORD=${synthPass} PGHOST=127.0.0.1`,
      `push failed with ${synthGh} and ${synthAws} and ${synthStripe} and ${synthGl}`,
      `runner rejected ${synthLinger} and jwt ${synthJwt}`,
      `nested="{\\\\"client_secret\\\\":\\\\"${synthSecret}\\\\",\\\\"ok\\\\":true}"`,
      `{"auths":{"reg.local":{"auth":"${synthB64}"}}}`,
      `curl -sS -u deploy:${synthPass} https://api.example.test/deploy`,
      `cli --api-key ${synthSecret} --password ${synthPass} --dry-run`,
      `proxy header=Authorization%3A%20Bearer%20${synthSecret} status=401`,
      `Authorization: Bearer\n  ${synthSecret}\nHost: api.example.test`,
      `https://s3.example.test/obj?X-Amz-Signature=${synthSecret}&X-Amz-Expires=300`,
      `https://app.example.test/cb#access_token=${synthSecret}&token_type=bearer`,
      `https://api.example.test/search?q=logs&api_key=${synthSecret}#top`,
      pgpBlock,
    ];

    for (const sample of samples) {
      const once = redactSensitiveText(sample);
      expect(once).not.toContain(synthGh);
      expect(once).not.toContain(synthAws);
      expect(once).not.toContain(synthStripe);
      expect(once).not.toContain(synthGl);
      expect(once).not.toContain(synthLinger);
      expect(once).not.toContain(synthJwt);
      expect(once).not.toContain(synthSecret);
      expect(once).not.toContain(synthPass);
      expect(once).not.toContain(synthB64);
      expect(once).not.toContain("lQOYBGbody1234567890");
      // Strict idempotency
      expect(redactSensitiveText(once)).toBe(once);
    }

    // Surrounding URL fragment and sibling escaped JSON fields stay intact.
    expect(
      redactSensitiveText(
        `https://api.example.test/search?q=logs&api_key=${synthSecret}#top`,
      ),
    ).toBe("https://api.example.test/search?q=logs&api_key=[Redacted]#top");
    expect(
      redactSensitiveText(
        `nested="{\\\\"client_secret\\\\":\\\\"${synthSecret}\\\\",\\\\"ok\\\\":true}"`,
      ),
    ).toContain('\\\\"ok\\\\":true');

    // Benign JSON boolean flags and token counters are never corrupted.
    const benign = [
      '{"has_password":true,"requires_token":false,"api_key_configured":true}',
      "MAX_TOKENS=4096 token_count=128 NODE_ENV=production secret_name=prod-db",
      "Cursor pagination next_page=eyJwYWdlIjoyfQ== returned 25 records.",
    ];
    for (const text of benign) {
      expect(redactSensitiveText(text)).toBe(text);
    }

    // Additional ReDoS probes remain strictly linear.
    const t0 = performance.now();
    redactSensitiveText('\\"api_key\\":\\"' + '\\"'.repeat(10_000) + "tail");
    redactSensitiveText("A_".repeat(8_000) + "TOKEN = " + "x".repeat(1_000));
    expect(performance.now() - t0).toBeLessThan(200);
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
