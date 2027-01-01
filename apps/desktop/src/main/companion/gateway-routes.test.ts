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

it("allows Personal Pulse v2 Today's Brief routes and rejects unallowlisted methods, subpaths, and traversal", () => {
  const allowedCases: readonly (readonly [string, string])[] = [
    ["GET", "/v0/tenants/ten_1/personal-pulse/moments"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/moments/feedback"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/moments/seen"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/curation"],
    ["PUT", "/v0/tenants/ten_1/personal-pulse/curation"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/ideas"],
  ];
  for (const [method, routePath] of allowedCases) {
    expect(
      isAllowedV0Route(method, routePath),
      `expected ${method} ${routePath} to be allowed`,
    ).toBe(true);
  }

  const deniedCases: readonly (readonly [string, string])[] = [
    ["POST", "/v0/tenants/ten_1/personal-pulse/moments"],
    ["DELETE", "/v0/tenants/ten_1/personal-pulse/moments"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/moments/feedback"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/moments/seen"],
    ["PATCH", "/v0/tenants/ten_1/personal-pulse/curation"],
    ["DELETE", "/v0/tenants/ten_1/personal-pulse/curation"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/ideas"],
    ["DELETE", "/v0/tenants/ten_1/personal-pulse/ideas/idea_1"],
    ["PATCH", "/v0/tenants/ten_1/personal-pulse/ideas/idea_1"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/ideas/distill"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/ideas/idea_1/promote"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/goals"],
    ["DELETE", "/v0/tenants/ten_1/personal-pulse/goals/goal_1"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/goals/goal_1/spawn-work-item"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/dream-curation-status"],
    ["GET", "/v0/tenants/ten_1/personal-pulse/moments/extra"],
    ["PUT", "/v0/tenants/ten_1/personal-pulse/curation/extra"],
    ["GET", "/v0/tenants/../personal-pulse/moments"],
    ["GET", "/v0/tenants/%2e%2e/personal-pulse/moments"],
    ["POST", "/v0/tenants/ten_1%2fadmin/personal-pulse/moments/feedback"],
    ["PUT", "/v0/tenants/ten_1%5cadmin/personal-pulse/curation"],
    ["POST", "/v0/tenants/ten_1/personal-pulse/ideas/"],
    ["GET", "/v0/tenants//personal-pulse/moments"],
    ["GET", "/v0/personal-pulse/moments"],
  ];
  for (const [method, routePath] of deniedCases) {
    expect(
      isAllowedV0Route(method, routePath),
      `expected ${method} ${routePath} to be rejected`,
    ).toBe(false);
  }
});

it("allows Personal Vocabulary & Languages routes and rejects PUT, mutations on wiki-suggestions, and traversal", () => {
  const allowedCases: readonly (readonly [string, string])[] = [
    ["GET", "/v0/tenants/ten_1/voice-settings"],
    ["PATCH", "/v0/tenants/ten_1/voice-settings"],
    ["GET", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
  ];
  for (const [method, routePath] of allowedCases) {
    expect(
      isAllowedV0Route(method, routePath),
      `expected ${method} ${routePath} to be allowed`,
    ).toBe(true);
  }

  const deniedCases: readonly (readonly [string, string])[] = [
    ["PUT", "/v0/tenants/ten_1/voice-settings"],
    ["POST", "/v0/tenants/ten_1/voice-settings"],
    ["DELETE", "/v0/tenants/ten_1/voice-settings"],
    ["POST", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
    ["PUT", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
    ["PATCH", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
    ["DELETE", "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions"],
    ["GET", "/v0/tenants/ten_1/voice-settings/extra"],
    [
      "GET",
      "/v0/tenants/ten_1/voice-settings/vocabulary/wiki-suggestions/extra",
    ],
    ["GET", "/v0/tenants/../voice-settings"],
    ["PATCH", "/v0/tenants/%2e%2e/voice-settings"],
    ["PATCH", "/v0/tenants/ten_1%2fadmin/voice-settings"],
    [
      "GET",
      "/v0/tenants/ten_1%5cadmin/voice-settings/vocabulary/wiki-suggestions",
    ],
    ["PATCH", "/v0/tenants/ten_1/voice-settings/"],
    ["GET", "/v0/tenants//voice-settings"],
    ["GET", "/v0/voice-provider-keys"],
  ];
  for (const [method, routePath] of deniedCases) {
    expect(
      isAllowedV0Route(method, routePath),
      `expected ${method} ${routePath} to be rejected`,
    ).toBe(false);
  }
});

function extractLocalComputerSchemaProperties(domainYaml: string): string[] {
  const normalizedYaml = domainYaml.replace(/\r\n?/gu, "\n");
  const schemaMatch = normalizedYaml.match(
    /^ {4}LocalComputer:\n([\s\S]*?)^ {4}LocalComputerPage:/mu,
  );
  expect(schemaMatch).not.toBeNull();
  const propertiesSection = schemaMatch![1]!;
  return [...propertiesSection.matchAll(/^ {8}([a-z][a-z0-9_]*):/gmu)].map(
    (m) => m[1]!,
  );
}

it("allows strictly read-only GET /v0/tenants/:tenantId/local-computers and proves schema carries zero secret fields", () => {
  expect(isAllowedV0Route("GET", "/v0/tenants/ten_1/local-computers")).toBe(
    true,
  );

  const deniedCases: readonly (readonly [string, string])[] = [
    ["POST", "/v0/tenants/ten_1/local-computers"],
    ["PUT", "/v0/tenants/ten_1/local-computers"],
    ["PATCH", "/v0/tenants/ten_1/local-computers"],
    ["DELETE", "/v0/tenants/ten_1/local-computers"],
    ["GET", "/v0/tenants/ten_1/local-computers/comp_1"],
    ["POST", "/v0/tenants/ten_1/local-computers/comp_1"],
    ["PUT", "/v0/tenants/ten_1/local-computers/comp_1"],
    ["PATCH", "/v0/tenants/ten_1/local-computers/comp_1"],
    ["DELETE", "/v0/tenants/ten_1/local-computers/comp_1"],
    ["POST", "/v0/tenants/ten_1/local-computer-enrollments"],
    ["GET", "/v0/tenants/ten_1/local-computers/"],
    ["GET", "/v0/tenants//local-computers"],
    ["GET", "/v0/tenants/../local-computers"],
    ["GET", "/v0/tenants/%2e%2e/local-computers"],
    ["GET", "/v0/tenants/ten_1%2fadmin/local-computers"],
    ["GET", "/v0/tenants/ten_1%5cadmin/local-computers"],
    ["GET", "/v0/local-computers"],
  ];
  for (const [method, routePath] of deniedCases) {
    expect(
      isAllowedV0Route(method, routePath),
      `expected ${method} ${routePath} to be rejected`,
    ).toBe(false);
  }

  // Audit the OpenAPI LocalComputer response schema directly to prove no secret,
  // credential, token, authorization_code, or private-key fields are returned.
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testDir, "../../../../..");
  const domainYaml = readFileSync(
    path.join(repoRoot, "contracts/openapi/components/domain.yaml"),
    "utf8",
  );
  const topLevelProps = extractLocalComputerSchemaProperties(domainYaml);
  const lfDomainYaml = domainYaml.replace(/\r\n?/gu, "\n");
  const crlfDomainYaml = lfDomainYaml.replace(/\n/gu, "\r\n");
  expect(extractLocalComputerSchemaProperties(lfDomainYaml)).toEqual(
    topLevelProps,
  );
  expect(extractLocalComputerSchemaProperties(crlfDomainYaml)).toEqual(
    topLevelProps,
  );
  expect(topLevelProps).toEqual([
    "platform",
    "computer_id",
    "display_name",
    "status",
    "upgrade_required",
    "daemon_version",
    "recommended_version",
    "last_seen_at",
    "active_operations",
    "runtimes",
    "local_plugins",
    "allow_unverified_plugins",
    "workspace_grants",
  ]);
  const forbiddenFieldPattern =
    /(?:token|secret|password|credential|private_key|authorization_code|code_verifier|cookie|api_key)/i;
  for (const prop of topLevelProps) {
    expect(
      forbiddenFieldPattern.test(prop),
      `LocalComputer schema property ${prop} must not expose credentials or secrets`,
    ).toBe(false);
  }
});
