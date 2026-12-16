import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { ALLOWED_V0_ROUTE_SPECS, isAllowedV0Route } from "./gateway.js";

it("maintains parity with TeamHub mobilegateway/allowlist.go and validates every allowlisted route against TeamHub publicRoutes", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testDir, "../../../../..");

  // 1. Every route in apps/teamhub/internal/mobilegateway/allowlist.go (except intentionally
  //    excluded mobile relay control-plane routes) must be allowed by CompanionGateway.
  const goAllowlistPath = path.join(
    repoRoot,
    "apps/teamhub/internal/mobilegateway/allowlist.go",
  );
  const goAllowlistSource = readFileSync(goAllowlistPath, "utf8");
  const goRoutePattern = /\{"([A-Z]+)",\s*"(\/v[01][^"]+)"\}/gu;
  const excludedGoRoutes = new Set([
    "GET /v0/mobile/relays",
    "POST /v0/mobile/relays",
    "DELETE /v0/mobile/relays/:",
  ]);
  let matchedGoRoutes = 0;
  for (const match of goAllowlistSource.matchAll(goRoutePattern)) {
    const method = match[1]!;
    const pattern = match[2]!;
    const key = `${method} ${pattern}`;
    matchedGoRoutes += 1;
    const samplePath = pattern
      .split("/")
      .map((seg, idx) => (seg === ":" ? `seg_${idx}` : seg))
      .join("/");
    if (excludedGoRoutes.has(key)) {
      expect(
        isAllowedV0Route(method, samplePath),
        `${key} must remain excluded from CompanionGateway`,
      ).toBe(false);
    } else {
      expect(
        isAllowedV0Route(method, samplePath),
        `${key} from mobilegateway/allowlist.go must be allowed by CompanionGateway`,
      ).toBe(true);
    }
  }
  expect(matchedGoRoutes).toBeGreaterThan(50);

  // 2. Every route in ALLOWED_V0_ROUTE_SPECS must be unique, correspond to a real
  //    TeamHub public route in routes_public.go, and never match forbidden control-plane prefixes.
  const publicRoutesPath = path.join(
    repoRoot,
    "apps/teamhub/internal/app/routes_public.go",
  );
  const publicRoutesSource = readFileSync(publicRoutesPath, "utf8");
  const methodLookup: Record<string, string> = {
    "http.MethodGet": "GET",
    "http.MethodPost": "POST",
    "http.MethodPut": "PUT",
    "http.MethodPatch": "PATCH",
    "http.MethodDelete": "DELETE",
    "http.MethodHead": "HEAD",
  };
  const publicRoutes = new Set<string>();
  const publicRoutePattern = /route\((http\.Method\w+),\s*"([^"]+)"/gu;
  for (const match of publicRoutesSource.matchAll(publicRoutePattern)) {
    const method = methodLookup[match[1]!];
    if (!method) continue;
    const normalized = `/${match[2]!
      .replace(/^\/+|\/+$/gu, "")
      .split("/")
      .map((seg) => (seg.startsWith(":") ? ":" : seg))
      .join("/")}`;
    publicRoutes.add(`${method} ${normalized}`);
  }
  expect(publicRoutes.size).toBeGreaterThan(100);

  const forbiddenSubstrings = [
    "/v0/auth/",
    "/v0/account/",
    "/v0/local/",
    "/v0/agent-runtime/",
    "/api/",
    "/internal/",
    "/v0/me/phone-pairings",
    "/v0/me/phones",
    "/v0/me/desktop/handoff-state",
    "/v0/mobile/relays",
    "/v0/voice-provider-keys",
    "/v1/voice-companion/dj/",
    "/v1/voice-companion/meeting-coach/",
    "/v1/voice-companion/voices",
    "/collaboration-credentials",
    "/local-computer-enrollments",
    "/mcp-servers",
    "/mcp-settings",
    "/external-channels",
    "/external-askers",
    "/webhooks",
    "/local-arena/battles",
    "/local-arena/scoreboard",
    "/local-arena/self-refine",
    "/local-benchmarks",
    "/compute-mesh",
    "/privacy-router/glossary",
    "/privacy-router/sessions/",
    "/privacy-router/routing/",
    "/privacy-router/savings/",
    "/connectors/google-direct",
    "/antigravity-accounts",
    "/export-package",
    "/import-package",
  ];

  const seen = new Set<string>();
  for (const [method, pattern] of ALLOWED_V0_ROUTE_SPECS) {
    const key = `${method} ${pattern}`;
    expect(seen.has(key), `duplicate allowlist entry: ${key}`).toBe(false);
    seen.add(key);
    expect(
      publicRoutes.has(key),
      `${key} must exist in apps/teamhub/internal/app/routes_public.go`,
    ).toBe(true);
    for (const forbidden of forbiddenSubstrings) {
      expect(
        pattern.includes(forbidden),
        `${key} must not match forbidden control-plane pattern ${forbidden}`,
      ).toBe(false);
    }
  }
});
