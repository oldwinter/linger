import { describe, expect, it } from "vitest";

import type { TeamHubRoutine } from "@/features/teamhub/teamhub-types";

import {
  classifySourceDiagnosticReason,
  parseAutomationSourceDiagnostic,
  sanitizeSourceDiagnosticDetail,
} from "./source-diagnostic-model";

describe("source-diagnostic-model", () => {
  describe("classifySourceDiagnosticReason", () => {
    it.each([
      "HTTP 401 Unauthorized: Bad credentials",
      "HTTP/2 401",
      "status=403 Forbidden: Resource not accessible by integration",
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
    ])("classifies explicit auth/credential failure: %s", (reason) => {
      expect(classifySourceDiagnosticReason(reason)).toBe("auth_credential");
    });

    it.each([
      "HTTP 500 Internal Server Error (outbound_circuit_open)",
      "outbound_circuit_open: connector circuit open after consecutive upstream 5xx responses",
      "HTTP 502 Bad Gateway",
      "HTTP/1.1 503 Service Unavailable",
      "HTTP 504 Gateway Timeout",
      "HTTP 429 Too Many Requests (rate_limited)",
      "request timed out after 30s (ETIMEDOUT)",
      "connect ECONNREFUSED 127.0.0.1:443",
      "network error: socket hang up",
      "context deadline exceeded",
      "status_code=503 temporarily unavailable",
      "upstream returned 500",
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
      "webhook endpoint is disabled",
      "connected source was removed or disconnected",
      "connection status is error",
      // Conflicting signals must fall back honestly to unknown.
      "HTTP 401 Unauthorized after HTTP 503 Service Unavailable",
      "HTTP 403 API rate limit exceeded",
    ])(
      "falls back honestly to unknown on insufficient, free-text, or conflicting evidence: %s",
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
      expect(sanitized).not.toContain("C:\\Users\\alice");
      expect(sanitized).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw");
      expect(sanitized).not.toContain("]]");
    });

    it("preserves non-secret diagnostic prose and error status words", () => {
      const detail =
        'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)';
      expect(sanitizeSourceDiagnosticDetail(detail)).toBe(detail);
      expect(sanitizeSourceDiagnosticDetail("Authorization: expired")).toBe(
        "Authorization: expired",
      );
      expect(sanitizeSourceDiagnosticDetail("api_key: missing")).toBe(
        "api_key: missing",
      );
    });

    it("handles empty, null, undefined, and control characters safely", () => {
      expect(sanitizeSourceDiagnosticDetail(undefined)).toBe("");
      expect(sanitizeSourceDiagnosticDetail(null)).toBe("");
      expect(sanitizeSourceDiagnosticDetail("  \u0000HTTP 401\u0007  ")).toBe(
        "HTTP 401",
      );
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

      const transient = parseAutomationSourceDiagnostic(
        'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)',
      );
      expect(transient).toEqual({
        kind: "transient_service",
        sourceName: "GitHub",
        sanitizedDetail:
          'source "GitHub" failed: HTTP 500 Internal Server Error (outbound_circuit_open)',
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
