// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, commit b2511c5411ecae7a0f8262b4f86868805a6c8c7c)

import { randomBytes } from "node:crypto";

import { isRecord } from "@linger/service-kit";
import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";

import { readBodyWithLimit, type HttpHost } from "../../../http-host.js";
import type { SoulGrowthService } from "./service.js";
import {
  isValidSoulGrowthAgentId,
  isValidSoulGrowthTenantId,
} from "./traits-md.js";

export const SOUL_GROWTH_HTTP_PREFIX = "/internal/v1/soul-growth";
const MAX_JSON_BODY_BYTES = 16 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_TRAIT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const textDecoder = new TextDecoder();

export interface MountSoulGrowthRoutesOptions {
  readonly http: HttpHost;
  readonly service: SoulGrowthService;
  readonly serviceToken: string;
  readonly logger: Pick<JsonLogger, "log">;
}

function hasForbiddenKeys(value: unknown, depth = 0): boolean {
  if (depth > 6) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys((value as Record<string, unknown>)[key], depth + 1)) {
      return true;
    }
  }
  return false;
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): Response {
  return Response.json(
    {
      error: {
        code,
        message,
        request_id: `request_${randomBytes(16).toString("hex")}`,
      },
    },
    { status },
  );
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function isValidTraitId(value: string | null): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 64 &&
    value === value.trim() &&
    !FORBIDDEN_KEYS.has(value) &&
    !value.includes("..") &&
    SAFE_TRAIT_ID_PATTERN.test(value)
  );
}

/**
 * Mounts tenant-scoped `/internal/v1/soul-growth/tenants/:tenantId/*` routes on
 * Node Services' shared `HttpHost`, authenticated by the `node-services-internal`
 * bearer token and authorized fail-closed against registered tenant ownership,
 * keeping `agent-manager-http-server.ts` untouched.
 */
export function mountSoulGrowthRoutes(
  options: MountSoulGrowthRoutesOptions,
): () => void {
  const { http, service, serviceToken, logger } = options;

  const handleRequest = async (request: Request): Promise<Response> => {
    if (
      !serviceToken ||
      !hasBearerToken(
        request.headers.get("authorization") ?? undefined,
        serviceToken,
      )
    ) {
      return errorResponse(401, "unauthenticated", "Unauthorized");
    }

    const url = new URL(request.url);
    const suffix = url.pathname.slice(SOUL_GROWTH_HTTP_PREFIX.length);
    const segments = suffix.split("/").filter(Boolean);

    try {
      // Every route MUST be explicitly tenant-scoped; never fall back to an unscoped global bucket.
      if (segments[0] !== "tenants" || segments.length < 3) {
        return errorResponse(
          400,
          "missing_tenant_id",
          "Tenant scope (/tenants/:tenantId/...) is required",
        );
      }

      const tenantId = decodeSegment(segments[1]!);
      if (!tenantId || !isValidSoulGrowthTenantId(tenantId)) {
        return errorResponse(400, "invalid_tenant_id", "Invalid tenantId");
      }

      const tail = segments.slice(2);

      // PATCH /internal/v1/soul-growth/tenants/:tenantId/config
      if (
        tail.length === 1 &&
        tail[0] === "config" &&
        request.method === "PATCH"
      ) {
        const tenantAuth = await service.resolveTenantAuthorization(tenantId);
        if (!tenantAuth.authorized) {
          return errorResponse(
            tenantAuth.status,
            tenantAuth.code,
            tenantAuth.message,
          );
        }

        const bytes = await readBodyWithLimit(request, MAX_JSON_BODY_BYTES);
        if (!bytes) {
          return errorResponse(
            413,
            "payload_too_large",
            "Request body too large",
          );
        }
        let body: unknown;
        try {
          body = JSON.parse(textDecoder.decode(bytes));
        } catch {
          return errorResponse(400, "invalid_request", "Invalid JSON body");
        }
        if (!isRecord(body) || hasForbiddenKeys(body)) {
          return errorResponse(
            400,
            "invalid_request",
            "Invalid config payload",
          );
        }
        for (const key of Object.keys(body)) {
          if (key !== "enabled" && key !== "everyDays") {
            return errorResponse(
              400,
              "invalid_request",
              `Unknown config key: ${key}`,
            );
          }
        }
        if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
          return errorResponse(
            400,
            "invalid_request",
            "enabled must be boolean",
          );
        }
        if (
          body.everyDays !== undefined &&
          (typeof body.everyDays !== "number" ||
            !Number.isFinite(body.everyDays))
        ) {
          return errorResponse(
            400,
            "invalid_request",
            "everyDays must be a finite number",
          );
        }
        const config = await service.updateConfig(tenantId, {
          ...(typeof body.enabled === "boolean"
            ? { enabled: body.enabled }
            : {}),
          ...(typeof body.everyDays === "number"
            ? { everyDays: body.everyDays }
            : {}),
        });
        return Response.json({ config });
      }

      // Routes under /tenants/:tenantId/agents/:agentId/...
      if (tail[0] === "agents" && tail.length >= 2) {
        const agentId = decodeSegment(tail[1]!);
        if (!agentId || !isValidSoulGrowthAgentId(agentId)) {
          return errorResponse(400, "invalid_agent_id", "Invalid agentId");
        }

        const auth = await service.resolveTenantAgentAuthorization(
          tenantId,
          agentId,
        );
        if (!auth.authorized) {
          return errorResponse(auth.status, auth.code, auth.message);
        }

        // GET /tenants/:tenantId/agents/:agentId
        if (tail.length === 2 && request.method === "GET") {
          return Response.json(await service.getStatus(tenantId, agentId));
        }

        // POST /tenants/:tenantId/agents/:agentId/run
        if (
          tail.length === 3 &&
          tail[2] === "run" &&
          request.method === "POST"
        ) {
          return Response.json(await service.runNow(tenantId, agentId));
        }

        // POST /tenants/:tenantId/agents/:agentId/restore-replaced
        if (
          tail.length === 3 &&
          tail[2] === "restore-replaced" &&
          request.method === "POST"
        ) {
          return Response.json(
            await service.restoreReplacedTrait(tenantId, agentId),
          );
        }

        // DELETE /tenants/:tenantId/agents/:agentId/traits/:traitId
        if (
          tail.length === 4 &&
          tail[2] === "traits" &&
          request.method === "DELETE"
        ) {
          const traitId = decodeSegment(tail[3]!);
          if (!isValidTraitId(traitId)) {
            return errorResponse(400, "invalid_trait_id", "Invalid traitId");
          }
          return Response.json(
            await service.deleteTrait(tenantId, agentId, traitId),
          );
        }

        // POST /tenants/:tenantId/agents/:agentId/traits/:traitId/lock
        if (
          tail.length === 5 &&
          tail[2] === "traits" &&
          tail[4] === "lock" &&
          request.method === "POST"
        ) {
          const traitId = decodeSegment(tail[3]!);
          if (!isValidTraitId(traitId)) {
            return errorResponse(400, "invalid_trait_id", "Invalid traitId");
          }
          return Response.json(
            await service.toggleLockTrait(tenantId, agentId, traitId),
          );
        }
      }

      return errorResponse(404, "not_found", "Unknown soul-growth endpoint");
    } catch (error) {
      logger.log("warn", "soul_growth.http_request_failed", { error });
      return errorResponse(
        500,
        "internal_error",
        "Soul-growth operation failed",
      );
    }
  };

  return http.mount({
    prefixes: [SOUL_GROWTH_HTTP_PREFIX],
    fetch: handleRequest,
  });
}
