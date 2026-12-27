import { describe, expect, it } from "vitest";

import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import {
  classifySourceDiagnosticReason,
  parseAutomationSourceDiagnostic,
  sanitizeSourceDiagnosticDetail,
} from "./source-diagnostic-model";

const ISTANBUL = "\u0130stanbul";

const BASELINE_PATHOLOGICAL_SCALE = 1;
const FULL_PATHOLOGICAL_SCALE = 5;
const LINEAR_TIMING_ITERATIONS = 5;
const MAX_LINEAR_SCALING_RATIO = 12;
const LINEAR_SCALING_NOISE_FLOOR_MS = 100;
const MAX_CATASTROPHIC_BEST_MS = 1_500;

interface PathologicalDiagnosticCorpus {
  readonly unknownInputs: readonly string[];
  readonly authInput: string;
}

function buildPathologicalDiagnosticCorpus(
  scale: number,
): PathologicalDiagnosticCorpus {
  return {
    unknownInputs: [
      `source "GitHub" failed: ${"a b ".repeat(1_000 * scale)}`,
      `/Users/${"segment ".repeat(500 * scale)}`,
      `https://${"a:b".repeat(1_400 * scale)}`,
      `-----BEGIN ${"A".repeat(4_000 * scale)}`,
      "-----BEGIN ".repeat(400 * scale),
      `${"A".repeat(64)}\n`.repeat(64 * scale),
      `source "${"x".repeat(4_000 * scale)}`,
      `no ${"word ".repeat(800 * scale)}`,
      `no (HTTP 500, HTTP 401) ${"word ".repeat(800 * scale)}`,
      `{"token":"${"a".repeat(4_000 * scale)}`,
      `{"token":"${'\\"'.repeat(2_000 * scale)}`,
      `${'{"token":"'.repeat(400 * scale)}`,
      `token: ${"a".repeat(4_000 * scale)}`,
      `https://example.invalid/feed?token=${"a".repeat(4_000 * scale)}`,
    ],
    authInput: "no valid token; ".repeat(250 * scale),
  };
}

function runPathologicalDiagnosticCorpus(
  corpus: PathologicalDiagnosticCorpus,
): number {
  let checksum = 0;
  for (const sample of corpus.unknownInputs) {
    checksum += sanitizeSourceDiagnosticDetail(sample).length;
    checksum += parseAutomationSourceDiagnostic(sample).kind.length;
  }
  checksum += parseAutomationSourceDiagnostic(corpus.authInput).kind.length;
  return checksum;
}

function measurePathologicalCorpusMs(
  corpus: PathologicalDiagnosticCorpus,
): number {
  const startMs = performance.now();
  const checksum = runPathologicalDiagnosticCorpus(corpus);
  const elapsedMs = performance.now() - startMs;
  expect(checksum).toBeGreaterThan(0);
  return elapsedMs;
}

describe("source-diagnostic-model", () => {
  describe("classifySourceDiagnosticReason", () => {
    it.each([
      "HTTP 401 Unauthorized: Bad credentials",
      "HTTP 401 error",
      "HTTP/2 401",
      "status=401",
      "status_code=401",
      "statusCode: 403",
      "http_status: 401",
      "status=403 Forbidden: Resource not accessible by integration",
      "returned status 401",
      "request returned 401 (invalid_token)",
      "auth_expired",
      "reauth_required",
      "authentication_required",
      "GitHub OAuth token expired",
      "Linear API credential revoked",
      "Authorization: expired",
      "X-Api-Key: missing",
      "connection status is revoked",
      "insufficient_scope for repository read",
      "not authorized to read repository",
      "not logged in",
      "not signed in",
      "No valid token: HTTP 401 Unauthorized",
      "No valid token found",
      "No valid token provided",
      "No access token",
      "No access token available",
      "No auth token",
      "No credentials provided",
      "No credentials configured",
      "No credentials in request",
      "No API key",
      "No API key configured",
      "No API key set",
      "no HTTP 503 error; bad credentials",
      "HTTP 401 Unauthorized (no healthy upstream was affected)",
    ])("classifies explicit auth/credential failure: %s", (reason) => {
      expect(classifySourceDiagnosticReason(reason)).toBe("auth_credential");
    });

    it.each([
      "HTTP 500 Internal Server Error (outbound_circuit_open)",
      "HTTP 503 error",
      "outbound_circuit_open: connector circuit open after consecutive upstream 5xx responses",
      "HTTP 502 Bad Gateway",
      "HTTP/1.1 503 Service Unavailable",
      "HTTP 504 Gateway Timeout",
      "HTTP 429 Too Many Requests (rate_limited)",
      "status_code=503",
      "statusCode: 502",
      "http_status: 500",
      "status=504",
      "returned 500: outbound_circuit_open",
      "upstream returned HTTP 500",
      "dial tcp: i/o timeout",
      "read tcp 10.0.0.1:443: i/o timeout",
      "could not connect: dial tcp: i/o timeout",
      "Client.Timeout exceeded while awaiting headers",
      "request timed out after 30s (ETIMEDOUT)",
      "connect ECONNREFUSED 127.0.0.1:443",
      "network error: socket hang up",
      "no healthy upstream (HTTP 503)",
      "no healthy upstream",
      "no healthy upstream available",
      "no available upstream",
      "no healthy backend",
      "dial tcp 10.0.0.1:443: connect: no route to host",
      "lookup api.github.com: no such host",
      "HTTP 503 Service Unavailable (no API key required)",
      "HTTP 503 Service Unavailable (no credentials were rejected)",
      "HTTP 503 Service Unavailable from https://example.invalid/feed?token=qa-unauthorized-demo",
      '{"token":"demo\\\\","status":"HTTP 503"}',
      "context deadline exceeded",
      "gateway timeout",
      "timeout",
      "(no timeout occurred) HTTP 503 error",
      "(no HTTP 401, 403 or timeout occurred) HTTP 503 error",
      "no HTTP 401.5 or 500,000 encountered. HTTP 503 error",
    ])("classifies explicit transient service failure: %s", (reason) => {
      expect(classifySourceDiagnosticReason(reason)).toBe("transient_service");
    });

    it.each([
      "",
      "   ",
      "upstream response schema mismatch on cursor page 3",
      "checked 500 records and found empty response",
      "PR #401 could not be parsed",
      "issue ENG-403 missing required field",
      "took 502ms to evaluate rule",
      // Codex Round 1 & Round 2 counter-examples: bare counts, decimals, thousands, and negated clauses.
      "query returned 401 records",
      "returned 401 ms",
      "returned 401.5 ms",
      "returned 500 rows",
      "returned 500,000 records",
      "returned 503 items",
      "query returned 401",
      "HTTP 401.5",
      "status=500,000",
      "status=1401",
      "status=4010",
      "status=0.503",
      "status=1,500",
      "no HTTP 401 Unauthorized encountered",
      // Codex Round 3 counter-examples: parenthesized and comma-separated negated enumerations.
      "No HTTP errors (HTTP 500, HTTP 401) encountered",
      "No HTTP errors (HTTP 401, HTTP 500) encountered",
      "No HTTP errors (HTTP 500; HTTP 401) encountered",
      "No HTTP errors (e.g. HTTP 500. HTTP 401) encountered",
      "no HTTP 401 Unauthorized, 403 Forbidden or timeout occurred",
      "no HTTP 503 error, bad credentials",
      "no credentials error occurred",
      "no api key errors",
      // Codex Round 4 & Round 5 counter-examples: prose stating no credential is required or rejected.
      "Invalid JSON from public endpoint (no API key required)",
      "No access token required.",
      "No credentials were rejected",
      "No credentials, API keys or tokens were rejected",
      "No credentials provided, API keys or tokens were rejected",
      "No credentials [extra]",
      "No credentials failed",
      "No API key needed",
      "No API key-based auth required",
      "No credentials found invalid",
      "No credentials provided were rejected",
      "No healthy upstream was dropped",
      "No healthy upstream failed",
      "No healthy upstream, backend or proxy failed",
      // Codex Round 6 counter-examples: URL query params and secret values must not pollute classification.
      "Invalid JSON from https://example.invalid/feed?token=qa-unauthorized-demo",
      "Invalid JSON from https://example.invalid/feed?token=qa-reader-demo",
      "Invalid JSON from https://example.invalid/feed?api_key=qa-timeout-demo&code=unauthorized",
      '{"token":"qa-unauthorized-demo"}',
      '{"token":"qa-unauthorized-demo',
      "token: Token qa-unauthorized-demo",
      "token: Bearer qa-timeout-demo",
      // Codex Round 7 counter-examples: single-pass span masking preserves conflicting HTTP statuses.
      "https://example.invalid/feed?token=qa-reader-demo HTTP 503 error: bad credentials",
      "https://example.invalid/feed?token=qa-reader-demo HTTP 401 error, outbound_circuit_open",
      'Authorization: Token "demoOnly929xAVX"',
      'token: Bearer "abc123"',
      "without HTTP 503 error",
      "no timeout occurred",
      "no   timeout occurred",
      "no i/o timeout",
      "without timeout",
      "not unauthorized",
      "no rate limit hit",
      "not temporarily unavailable",
      "non-timeout parser failure",
      "no (HTTP 401) error encountered",
      "client timeout=30s, unexpected response schema",
      "webhook endpoint is disabled",
      "connected source was removed or disconnected",
      "connection status is error",
      // Conflicting signals must fall back honestly to unknown.
      "No valid token: HTTP 503",
      "no healthy upstream (HTTP 401)",
      "not signed in: HTTP 503 Service Unavailable",
      "HTTP 500 error after HTTP 401",
      "HTTP 503 error: bad credentials",
      "HTTP 401 error, outbound_circuit_open",
      "HTTP 401 Unauthorized after HTTP 503 Service Unavailable",
      "HTTP 403 API rate limit exceeded",
      "status_code=401 and outbound_circuit_open",
    ])(
      "falls back honestly to unknown on insufficient, negated, decimal/count, or conflicting evidence: %s",
      (reason) => {
        expect(classifySourceDiagnosticReason(reason)).toBe("unknown");
      },
    );
  });

  describe("sanitizeSourceDiagnosticDetail", () => {
    it("redacts tokens, auth headers, query secrets, URL userinfo, PEM blocks, webhook paths, and host paths", () => {
      const raw = [
        'source "GitHub" failed: HTTP 401',
        "Authorization: Bearer ghp_1234567890abcdef123456",
        "X-Api-Key: lin_api_secretValue987654",
        "url=https://alice:superpass@api.example.com/v1?access_token=ya29.a0AfH6SMBx1234567890&client_secret=mysecretvalue",
        "hook=/hooks/v1/wh_abcdef1234567890",
        "jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123",
        "slack=xoxb-1234567890-abcdef123456",
        "openai=sk-proj-abc1234567890xyz",
        "path=/Users/alice/Documents/secret-repo/config.json",
        "appSupport=/Users/alice/Library/Application Support/LingerX/state.db",
        "win=C:\\Users\\alice\\AppData\\token.json",
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----",
      ].join("\n");

      const sanitized = sanitizeSourceDiagnosticDetail(raw);

      expect(sanitized).toContain("HTTP 401");
      expect(sanitized).toContain("Authorization: Bearer [REDACTED]");
      expect(sanitized).toContain("X-Api-Key: [REDACTED]");
      expect(sanitized).toContain("https://[REDACTED]@api.example.com/v1");
      expect(sanitized).toContain("access_token=[REDACTED]");
      expect(sanitized).toContain("client_secret=[REDACTED]");
      expect(sanitized).toContain("[redacted-path]");
      expect(sanitized).not.toContain("ghp_1234567890abcdef123456");
      expect(sanitized).not.toContain("lin_api_secretValue987654");
      expect(sanitized).not.toContain("superpass");
      expect(sanitized).not.toContain("ya29.a0AfH6SMBx1234567890");
      expect(sanitized).not.toContain("mysecretvalue");
      expect(sanitized).not.toContain("wh_abcdef1234567890");
      expect(sanitized).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
      expect(sanitized).not.toContain("xoxb-1234567890-abcdef123456");
      expect(sanitized).not.toContain("sk-proj-abc1234567890xyz");
      expect(sanitized).not.toContain("/Users/alice/");
      expect(sanitized).not.toContain("state.db");
      expect(sanitized).not.toContain("C:\\Users\\alice");
      expect(sanitized).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw");
      expect(sanitized).not.toContain("]]");
    });

    it("redacts head-truncated, tail-truncated, and Unicode-preceded PEM blocks without offset drift", () => {
      const tailTruncated =
        "error: -----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
      expect(sanitizeSourceDiagnosticDetail(tailTruncated)).toBe(
        "error: [REDACTED]",
      );

      const headTruncated =
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nABCD12345678\n-----END RSA PRIVATE KEY-----";
      expect(sanitizeSourceDiagnosticDetail(headTruncated)).toBe("[REDACTED]");

      const unicodePrefixed = `source "${ISTANBUL}" failed: -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----`;
      expect(sanitizeSourceDiagnosticDetail(unicodePrefixed)).toBe(
        `source "${ISTANBUL}" failed: [REDACTED]`,
      );
    });

    it("redacts explicit colon/JSON/short token credentials and never exempts Authorization headers", () => {
      expect(sanitizeSourceDiagnosticDetail("token: demoOnly929xAVX")).toBe(
        "token: [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("token: abc123")).toBe(
        "token: [REDACTED]",
      );
      expect(
        sanitizeSourceDiagnosticDetail('{"token":"demoOnly929xAVX"}'),
      ).toBe('{"token":"[REDACTED]"}');
      expect(sanitizeSourceDiagnosticDetail("token abc123")).toBe(
        "token [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("Bearer abc123")).toBe(
        "Bearer [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("Basic abc123")).toBe(
        "Basic [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("token PrOviDeD")).toBe(
        "token [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("Token provided")).toBe(
        "Token [REDACTED]",
      );
      expect(
        sanitizeSourceDiagnosticDetail('{"Authorization":"Token PrOviDeD"}'),
      ).toBe('{"Authorization":"[REDACTED]"}');
      expect(
        sanitizeSourceDiagnosticDetail("Authorization: Token PrOviDeD"),
      ).toBe("Authorization: Token [REDACTED]");
      expect(
        sanitizeSourceDiagnosticDetail("Authorization: Token provided"),
      ).toBe("Authorization: Token [REDACTED]");
      expect(sanitizeSourceDiagnosticDetail("Authorization: expired")).toBe(
        "Authorization: [REDACTED]",
      );
      expect(
        sanitizeSourceDiagnosticDetail('{"message":"token: demoOnly929xAVX"}'),
      ).toBe('{"message":"token: [REDACTED]"}');
      // Codex Round 6: scheme+secret in key-value fields, truncated/escaped/multiline JSON secrets, URL query params.
      expect(
        sanitizeSourceDiagnosticDetail("token: Token demoOnly929xAVX"),
      ).toBe("token: Token [REDACTED]");
      expect(sanitizeSourceDiagnosticDetail("token: Bearer abc123")).toBe(
        "token: Bearer [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("token: API-Key secret99")).toBe(
        "token: API-Key [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("token: Bot secret99")).toBe(
        "token: Bot [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail("token=Bearer abc123")).toBe(
        "token=Bearer [REDACTED]",
      );
      expect(sanitizeSourceDiagnosticDetail('{"token":"demoOnly929xAVX')).toBe(
        '{"token":"[REDACTED]',
      );
      expect(
        sanitizeSourceDiagnosticDetail('{"token":"demo\\"Only929xAVX"}'),
      ).toBe('{"token":"[REDACTED]"}');
      expect(
        sanitizeSourceDiagnosticDetail('{"token":\n  "demoOnly929xAVX"}'),
      ).toBe('{"token":\n  "[REDACTED]"}');
      expect(
        sanitizeSourceDiagnosticDetail(
          '{"outer":"{\\"token\\":\\"demoOnly929xAVX\\"}"}',
        ),
      ).toBe('{"outer":"{\\"token\\":\\"[REDACTED]\\"}"}');
      expect(
        sanitizeSourceDiagnosticDetail(
          "Invalid JSON from https://example.invalid/feed?token=qa-unauthorized-demo",
        ),
      ).toBe("Invalid JSON from https://example.invalid/feed?token=[REDACTED]");
      // Codex Round 7: optional auth scheme before quoted value, nested JSON.stringify
      // backslash depths, trailing literal backslashes before closing quote, and idempotency.
      expect(
        sanitizeSourceDiagnosticDetail(
          'Authorization: Token "demoOnly929xAVX"',
        ),
      ).toBe('Authorization: Token "[REDACTED]"');
      expect(sanitizeSourceDiagnosticDetail('token: Bearer "abc123"')).toBe(
        'token: Bearer "[REDACTED]"',
      );
      expect(
        sanitizeSourceDiagnosticDetail('Authorization: Token "demoOnly929xAVX'),
      ).toBe('Authorization: Token "[REDACTED]');
      const nestedJson = JSON.stringify({
        outer: JSON.stringify({ token: 'demo"Only929xAVX' }),
      });
      const sanitizedNested = sanitizeSourceDiagnosticDetail(nestedJson);
      expect(sanitizedNested).toBe(
        '{"outer":"{\\"token\\":\\"[REDACTED]\\"}"}',
      );
      expect(sanitizedNested).not.toContain("demo");
      expect(sanitizedNested).not.toContain("Only929xAVX");
      const nestedTrailingBs = JSON.stringify({
        outer: JSON.stringify({ token: "demo\\", status: "ok" }),
      });
      expect(sanitizeSourceDiagnosticDetail(nestedTrailingBs)).toBe(
        '{"outer":"{\\"token\\":\\"[REDACTED]\\",\\"status\\":\\"ok\\"}"}',
      );
      expect(
        sanitizeSourceDiagnosticDetail(
          '{"token":"demo\\\\","status":"HTTP 503"}',
        ),
      ).toBe('{"token":"[REDACTED]","status":"HTTP 503"}');
      expect(
        sanitizeSourceDiagnosticDetail(
          "https://example.invalid/feed?token=qa-reader-demo HTTP 503 error: bad credentials",
        ),
      ).toBe(
        "https://example.invalid/feed?token=[REDACTED] HTTP 503 error: bad credentials",
      );
      // Redaction is strictly idempotent on already-redacted placeholders (no `]]` artifacts).
      for (const alreadyRedacted of [
        "Authorization: Bearer [REDACTED]",
        'Authorization: Token "[REDACTED]"',
        "https://example.invalid/feed?token=[REDACTED]",
        "token: [REDACTED]",
        '{"token":"[REDACTED]"}',
      ]) {
        expect(sanitizeSourceDiagnosticDetail(alreadyRedacted)).toBe(
          alreadyRedacted,
        );
      }
    });

    it("preserves non-secret diagnostic prose, HTTP statuses after token:, and lowercase token predicates", () => {
      const detail =
        'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)';
      expect(sanitizeSourceDiagnosticDetail(detail)).toBe(detail);
      expect(sanitizeSourceDiagnosticDetail("api_key: missing")).toBe(
        "api_key: missing",
      );
      expect(sanitizeSourceDiagnosticDetail("No access token required.")).toBe(
        "No access token required.",
      );
      expect(sanitizeSourceDiagnosticDetail("No valid token provided")).toBe(
        "No valid token provided",
      );
      expect(
        sanitizeSourceDiagnosticDetail("No valid token: HTTP 401 Unauthorized"),
      ).toBe("No valid token: HTTP 401 Unauthorized");
      expect(sanitizeSourceDiagnosticDetail("No valid token: HTTP 503")).toBe(
        "No valid token: HTTP 503",
      );
    });

    it("handles empty, null, undefined, and control characters safely", () => {
      expect(sanitizeSourceDiagnosticDetail(undefined)).toBe("");
      expect(sanitizeSourceDiagnosticDetail(null)).toBe("");
      expect(sanitizeSourceDiagnosticDetail("  \u0000HTTP 401\u0007  ")).toBe(
        "HTTP 401",
      );
    });

    it("sanitizes and parses 20 KB pathological single-line and multi-line inputs in linear time", () => {
      const smallCorpus = buildPathologicalDiagnosticCorpus(
        BASELINE_PATHOLOGICAL_SCALE,
      );
      const largeCorpus = buildPathologicalDiagnosticCorpus(
        FULL_PATHOLOGICAL_SCALE,
      );

      for (const sample of largeCorpus.unknownInputs) {
        const sanitized = sanitizeSourceDiagnosticDetail(sample);
        expect(sanitized.length).toBeGreaterThan(0);
        const parsed = parseAutomationSourceDiagnostic(sample);
        expect(parsed.kind).toBe("unknown");
      }
      expect(parseAutomationSourceDiagnostic(largeCorpus.authInput).kind).toBe(
        "auth_credential",
      );

      // Warm up V8 JIT on the baseline size after the 20 KB correctness pass.
      expect(runPathologicalDiagnosticCorpus(smallCorpus)).toBeGreaterThan(0);

      // Interleave 4 KB vs 20 KB (5x size) runs and take best-of-5 minimums so
      // transient 4-vCPU scheduler preemptions and GC pauses are filtered out
      // while genuine super-linear/ReDoS regressions still fail every sample.
      let smallBestMs = Number.POSITIVE_INFINITY;
      let largeBestMs = Number.POSITIVE_INFINITY;
      for (let i = 0; i < LINEAR_TIMING_ITERATIONS; i += 1) {
        if (i % 2 === 0) {
          smallBestMs = Math.min(
            smallBestMs,
            measurePathologicalCorpusMs(smallCorpus),
          );
          largeBestMs = Math.min(
            largeBestMs,
            measurePathologicalCorpusMs(largeCorpus),
          );
        } else {
          largeBestMs = Math.min(
            largeBestMs,
            measurePathologicalCorpusMs(largeCorpus),
          );
          smallBestMs = Math.min(
            smallBestMs,
            measurePathologicalCorpusMs(smallCorpus),
          );
        }
      }

      // Linear O(n) scaling across a 5x size increase stays near ~5x, whereas
      // quadratic/exponential backtracking jumps >=25x; the 100 ms noise floor
      // prevents sub-millisecond baseline jitter from tripping the ratio guard.
      expect(largeBestMs).toBeLessThanOrEqual(
        Math.max(
          smallBestMs * MAX_LINEAR_SCALING_RATIO,
          LINEAR_SCALING_NOISE_FLOOR_MS,
        ),
      );
      expect(largeBestMs).toBeLessThan(MAX_CATASTROPHIC_BEST_MS);
    });
  });

  describe("parseAutomationSourceDiagnostic", () => {
    it("extracts canonical source names from TeamHub source prefix and classifies reason body only", () => {
      const auth = parseAutomationSourceDiagnostic(
        'source "github" failed: HTTP 401 Unauthorized: Bad credentials',
      );
      expect(auth).toEqual({
        kind: "auth_credential",
        sourceName: "GitHub",
        sanitizedDetail:
          'source "github" failed: HTTP 401 Unauthorized: Bad credentials',
      });

      const returnedAuth = parseAutomationSourceDiagnostic(
        'source "github" failed: returned status 401',
      );
      expect(returnedAuth).toEqual({
        kind: "auth_credential",
        sourceName: "GitHub",
        sanitizedDetail: 'source "github" failed: returned status 401',
      });

      const transient = parseAutomationSourceDiagnostic(
        'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)',
      );
      expect(transient).toEqual({
        kind: "transient_service",
        sourceName: "GitHub",
        sanitizedDetail:
          'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)',
      });

      const returnedTransient = parseAutomationSourceDiagnostic(
        'source "github" failed: returned HTTP 500: outbound_circuit_open',
      );
      expect(returnedTransient).toEqual({
        kind: "transient_service",
        sourceName: "GitHub",
        sanitizedDetail:
          'source "github" failed: returned HTTP 500: outbound_circuit_open',
      });

      // Custom source names keep original casing and do not trigger false
      // classification from words inside the source label itself.
      const customSource = parseAutomationSourceDiagnostic(
        'source "Auth-Gateway" failed: unexpected payload shape',
      );
      expect(customSource).toEqual({
        kind: "unknown",
        sourceName: "Auth-Gateway",
        sanitizedDetail:
          'source "Auth-Gateway" failed: unexpected payload shape',
      });

      const publicFeedNoApiKeyRequired = parseAutomationSourceDiagnostic(
        'source "Public Feed" failed: Invalid JSON from public endpoint (no API key required)',
      );
      expect(publicFeedNoApiKeyRequired).toEqual({
        kind: "unknown",
        sourceName: "Public Feed",
        sanitizedDetail:
          'source "Public Feed" failed: Invalid JSON from public endpoint (no API key required)',
      });

      const missingTokenProvided = parseAutomationSourceDiagnostic(
        'source "GitHub" failed: No valid token provided',
      );
      expect(missingTokenProvided).toEqual({
        kind: "auth_credential",
        sourceName: "GitHub",
        sanitizedDetail: 'source "GitHub" failed: No valid token provided',
      });

      const authHeaderExpired = parseAutomationSourceDiagnostic(
        'source "GitHub" failed: Authorization: expired',
      );
      expect(authHeaderExpired).toEqual({
        kind: "auth_credential",
        sourceName: "GitHub",
        sanitizedDetail: 'source "GitHub" failed: Authorization: [REDACTED]',
      });

      const noAccessTokenRequired = parseAutomationSourceDiagnostic(
        "No access token required.",
      );
      expect(noAccessTokenRequired).toEqual({
        kind: "unknown",
        sourceName: null,
        sanitizedDetail: "No access token required.",
      });

      const noCredsCommaList = parseAutomationSourceDiagnostic(
        "No credentials, API keys or tokens were rejected",
      );
      expect(noCredsCommaList).toEqual({
        kind: "unknown",
        sourceName: null,
        sanitizedDetail: "No credentials, API keys or tokens were rejected",
      });

      const urlTokenUnauthorized = parseAutomationSourceDiagnostic(
        "Invalid JSON from https://example.invalid/feed?token=qa-unauthorized-demo",
      );
      expect(urlTokenUnauthorized).toEqual({
        kind: "unknown",
        sourceName: null,
        sanitizedDetail:
          "Invalid JSON from https://example.invalid/feed?token=[REDACTED]",
      });

      const truncatedJsonToken = parseAutomationSourceDiagnostic(
        'source "GitHub" failed: {"token":"demoOnly929xAVX',
      );
      expect(truncatedJsonToken).toEqual({
        kind: "unknown",
        sourceName: "GitHub",
        sanitizedDetail: 'source "GitHub" failed: {"token":"[REDACTED]',
      });

      const urlConflict503Creds = parseAutomationSourceDiagnostic(
        "https://example.invalid/feed?token=qa-reader-demo HTTP 503 error: bad credentials",
      );
      expect(urlConflict503Creds).toEqual({
        kind: "unknown",
        sourceName: null,
        sanitizedDetail:
          "https://example.invalid/feed?token=[REDACTED] HTTP 503 error: bad credentials",
      });

      const urlConflict401Circuit = parseAutomationSourceDiagnostic(
        "https://example.invalid/feed?token=qa-reader-demo HTTP 401 error, outbound_circuit_open",
      );
      expect(urlConflict401Circuit).toEqual({
        kind: "unknown",
        sourceName: null,
        sanitizedDetail:
          "https://example.invalid/feed?token=[REDACTED] HTTP 401 error, outbound_circuit_open",
      });
    });

    it("preserves Unicode source labels whose lowercase form expands UTF-16 length", () => {
      const istanbul = parseAutomationSourceDiagnostic(
        `source "${ISTANBUL}" failed: HTTP 500`,
      );
      expect(istanbul).toEqual({
        kind: "transient_service",
        sourceName: ISTANBUL,
        sanitizedDetail: `source "${ISTANBUL}" failed: HTTP 500`,
      });

      const istanbulDelimiterless = parseAutomationSourceDiagnostic(
        `source "${ISTANBUL}" unavailable`,
      );
      expect(istanbulDelimiterless).toEqual({
        kind: "unknown",
        sourceName: ISTANBUL,
        sanitizedDetail: `source "${ISTANBUL}" unavailable`,
      });
    });

    it("preserves source badge and classifies as unknown for delimiterless source prefix without leaking label tokens into classification", () => {
      const reportSource = parseAutomationSourceDiagnostic(
        'source "500-report" failed',
      );
      expect(reportSource).toEqual({
        kind: "unknown",
        sourceName: "500-report",
        sanitizedDetail: 'source "500-report" failed',
      });

      const timeoutSource = parseAutomationSourceDiagnostic(
        'source "timeout" failed',
      );
      expect(timeoutSource).toEqual({
        kind: "unknown",
        sourceName: "timeout",
        sanitizedDetail: 'source "timeout" failed',
      });

      const unavailableSource = parseAutomationSourceDiagnostic(
        'source "github" unavailable',
      );
      expect(unavailableSource).toEqual({
        kind: "unknown",
        sourceName: "GitHub",
        sanitizedDetail: 'source "github" unavailable',
      });
    });

    it("supports unavailable prefix and escaped quotes inside source label", () => {
      const parsed = parseAutomationSourceDiagnostic(
        'source "linear" unavailable: auth_expired',
      );
      expect(parsed.kind).toBe("auth_credential");
      expect(parsed.sourceName).toBe("Linear");

      const quoted = parseAutomationSourceDiagnostic(
        'source "Acme \\"Prod\\" API" failed: HTTP 503 Service Unavailable',
      );
      expect(quoted.kind).toBe("transient_service");
      expect(quoted.sourceName).toBe('Acme "Prod" API');
    });

    it("falls back to structured routine metadata for source name when detail has no prefix", () => {
      const prWatchRoutine: Pick<
        TeamHubRoutine,
        "cadence" | "listener" | "watch_pr"
      > = {
        cadence: {
          kind: "once_wait",
          timezone: "UTC",
          wait_event_source: "github",
          wait_event_key: "org/repo#12",
        },
      };
      const parsed = parseAutomationSourceDiagnostic(
        "HTTP 502 Bad Gateway",
        prWatchRoutine,
      );
      expect(parsed).toEqual({
        kind: "transient_service",
        sourceName: "GitHub",
        sanitizedDetail: "HTTP 502 Bad Gateway",
      });

      const emptyDetail = parseAutomationSourceDiagnostic("", {
        listener: { app: "gmail" },
      });
      expect(emptyDetail).toEqual({
        kind: "unknown",
        sourceName: "Gmail",
        sanitizedDetail: null,
      });
    });

    it("does not guess a source name from free-text prose without structured fields", () => {
      const parsed = parseAutomationSourceDiagnostic(
        "upstream returned unexpected data",
      );
      expect(parsed).toEqual({
        kind: "unknown",
        sourceName: null,
        sanitizedDetail: "upstream returned unexpected data",
      });
    });
  });
});
