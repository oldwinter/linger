import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { describe, expect, it, vi } from "vitest";

import {
  buildWebhookCallbackUrl,
  createWebhookEndpoint,
  isSafeRelativeWebhookIngestPath,
  isValidWebhookEndpoint,
  isValidWebhookEndpointWithSecret,
  rotateWebhookSecret,
  updateWebhookEndpoint,
  webhooksListQueryOptions,
} from "./webhook-queries";
import {
  requireValidWebhookEndpoint,
  requireValidWebhookEndpointWithSecret,
  WEBHOOK_INVALID_RESPONSE_CODE,
} from "./webhook-response-guard";

type WebhookEndpoint = components["schemas"]["WebhookEndpoint"];

const HOSTILE_INGEST_PATHS = [
  "//[bad",
  "\\[bad",
  "//evil.example/steal",
  "/\\evil.example/steal",
  "\\\\evil.example\\steal",
  "//host:99999/x",
  "https://evil.example/x",
  "http://evil.example/x",
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "/..//evil.example/steal",
  "/./..//evil.example/steal",
  " /v0/webhooks/ingest/tok_1",
  "/v0/webhooks/ingest/tok_1 ",
  "/v0/webhooks/ingest/tok 1",
  "/v0/webhooks/ingest/\ttok_1",
  "/v0/webhooks/ingest/\rtok_1",
  "/v0/webhooks/ingest/\ntok_1",
  "/v0/webhooks/ingest/\u0000tok_1",
  "/v0/webhooks/ingest/\u001ftok_1",
  "/v0/webhooks/ingest/\u007ftok_1",
  "/v0/webhooks/ingest/\u0085tok_1",
  "/v0/webhooks/ingest/\u009ftok_1",
  "/v0/webhooks/ingest/\u00a0tok_1",
] as const;

const VALID_INGEST_PATHS = [
  "/hooks/v1/wh_0123456789abcdef",
  "/v0/webhooks/ingest/tok_1",
  "v0/webhooks/ingest/tok_1",
  "hooks/v1/wh_relative_01",
] as const;

function makeEndpoint(
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    adapter: "github",
    created_at: "2026-12-04T10:00:00Z",
    created_by_actor_id: "actor-1",
    enabled: true,
    filters: {},
    id: "wh_unit_1",
    ingest_path: "/v0/webhooks/ingest/tok_1",
    name: "Unit Hook",
    owner_actor_id: "actor-1",
    rate_limit_per_hour: 200,
    secret_epoch: 1,
    tenant_id: "tenant-unit",
    updated_at: "2026-12-04T11:00:00Z",
    ...overrides,
  };
}

describe("isSafeRelativeWebhookIngestPath and buildWebhookCallbackUrl (#3444)", () => {
  it("accepts valid leading-slash and relative ingest_path values", () => {
    for (const path of VALID_INGEST_PATHS) {
      expect(isSafeRelativeWebhookIngestPath(path)).toBe(true);
    }
    expect(
      buildWebhookCallbackUrl(
        "/v0/webhooks/ingest/tok_1",
        "https://teamhub.example",
      ),
    ).toBe("https://teamhub.example/v0/webhooks/ingest/tok_1");
    expect(
      buildWebhookCallbackUrl(
        "v0/webhooks/ingest/tok_1",
        "https://teamhub.example",
      ),
    ).toBe("https://teamhub.example/v0/webhooks/ingest/tok_1");
    expect(
      buildWebhookCallbackUrl(
        "/hooks/v1/wh_0123456789abcdef",
        "http://127.0.0.1:8080/prefix",
      ),
    ).toBe("http://127.0.0.1:8080/hooks/v1/wh_0123456789abcdef");
  });

  it("rejects non-strings, empty strings, backslashes, control chars, protocol-relative, and scheme-bearing ingest_path values", () => {
    for (const nonString of [null, undefined, "", "   ", 42, {}, []]) {
      expect(isSafeRelativeWebhookIngestPath(nonString)).toBe(false);
    }
    for (const hostile of HOSTILE_INGEST_PATHS) {
      expect(isSafeRelativeWebhookIngestPath(hostile)).toBe(false);
      expect(() =>
        buildWebhookCallbackUrl(hostile, "https://teamhub.example"),
      ).not.toThrow();
      expect(buildWebhookCallbackUrl(hostile, "https://teamhub.example")).toBe(
        "",
      );
      expect(buildWebhookCallbackUrl(hostile)).toBe("");
    }
  });

  it("fails closed to empty string when configuredBaseUrl is malformed or non-http(s)", () => {
    for (const badBase of [
      "http://[bad",
      "not-a-valid-url",
      "javascript:alert(1)",
      "ftp://files.example",
      "file:///etc/passwd",
      "data:text/plain,hello",
    ]) {
      expect(() =>
        buildWebhookCallbackUrl("/v0/webhooks/ingest/tok_1", badBase),
      ).not.toThrow();
      expect(
        buildWebhookCallbackUrl("/v0/webhooks/ingest/tok_1", badBase),
      ).toBe("");
    }
  });

  it("enforces safe relative ingest_path across endpoint guards and GET/POST/PATCH/rotate-secret API helpers", async () => {
    const omittedPathEndpoint = makeEndpoint();
    Reflect.deleteProperty(omittedPathEndpoint, "ingest_path");
    expect(isValidWebhookEndpoint(omittedPathEndpoint)).toBe(true);
    expect(
      isValidWebhookEndpointWithSecret({
        endpoint: omittedPathEndpoint,
        secret: "whsec_valid",
      }),
    ).toBe(false);
    expect(() => requireValidWebhookEndpoint(omittedPathEndpoint)).toThrow();

    for (const validPath of VALID_INGEST_PATHS) {
      const endpoint = makeEndpoint({ ingest_path: validPath });
      expect(isValidWebhookEndpoint(endpoint)).toBe(true);
      expect(
        isValidWebhookEndpointWithSecret({
          endpoint,
          secret: "whsec_valid",
        }),
      ).toBe(true);
      expect(requireValidWebhookEndpoint(endpoint, endpoint.id)).toEqual(
        endpoint,
      );
      expect(
        requireValidWebhookEndpointWithSecret(
          { endpoint, secret: "whsec_valid" },
          endpoint.id,
        ),
      ).toEqual({ endpoint, secret: "whsec_valid" });
    }

    for (const hostile of HOSTILE_INGEST_PATHS) {
      const badEndpoint = makeEndpoint({
        id: "wh_unit_1",
        ingest_path: hostile,
      });
      expect(isValidWebhookEndpoint(badEndpoint)).toBe(false);
      expect(
        isValidWebhookEndpointWithSecret({
          endpoint: badEndpoint,
          secret: "whsec_should_not_leak",
        }),
      ).toBe(false);

      const api = {
        GET: vi.fn().mockResolvedValue({
          data: JSON.stringify({
            items: [
              makeEndpoint({
                id: "wh_ok_1",
                ingest_path: "/v0/webhooks/ingest/tok_1",
              }),
              makeEndpoint({
                id: "wh_ok_2",
                ingest_path: "v0/webhooks/ingest/tok_2",
              }),
              badEndpoint,
            ],
          }),
        }),
        PATCH: vi.fn().mockResolvedValue({
          data: JSON.stringify(badEndpoint),
        }),
        POST: vi.fn().mockResolvedValue({
          data: JSON.stringify({
            endpoint: badEndpoint,
            secret: "whsec_should_not_leak",
          }),
        }),
      };

      const listOptions = webhooksListQueryOptions(api as never, "tenant-unit");
      const listed = await listOptions.queryFn!({} as never);
      expect(listed.items.map((item) => item.id)).toEqual([
        "wh_ok_1",
        "wh_ok_2",
      ]);

      await expect(
        createWebhookEndpoint(api as never, "tenant-unit", {
          adapter: "github",
          name: "Bad Hook",
        }),
      ).rejects.toMatchObject({ code: WEBHOOK_INVALID_RESPONSE_CODE });

      await expect(
        updateWebhookEndpoint(api as never, "tenant-unit", "wh_unit_1", {
          enabled: false,
        }),
      ).rejects.toMatchObject({ code: WEBHOOK_INVALID_RESPONSE_CODE });

      await expect(
        rotateWebhookSecret(api as never, "tenant-unit", "wh_unit_1"),
      ).rejects.toMatchObject({ code: WEBHOOK_INVALID_RESPONSE_CODE });
    }
  });
});
