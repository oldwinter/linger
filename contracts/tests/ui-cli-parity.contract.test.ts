import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";
import { describe, expect, it } from "vitest";

import {
  commandManifest,
  legacyConfirmExitZeroCommands,
} from "../../apps/teamhub-cli/src/command-manifest.js";
import {
  auditAgentApiOrphans,
  collectAgentOpenApiNormalizedOps,
  collectCliReferencedAgentPaths,
  collectMountedGoAgentRoutes,
  DAEMON_OR_INTERNAL_AGENT_ROUTES,
  NON_OPENAPI_DIRECT_AGENT_ROUTES,
} from "./agent-api-orphan-gate.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const publicOpenApiPath = path.join(
  repoRoot,
  "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml",
);
const parityRegistryPath = path.join(
  repoRoot,
  "contracts/cli-parity/registry.yaml",
);
const goActionPolicyPath = path.join(
  repoRoot,
  "apps/teamhub/internal/agentauth/action_policy.go",
);

// Ratchet ceiling: Wave 1-3 PRs may only reduce planned_max_count, never raise it.
// Wave 0 baseline: 63; Wave 1A shipped privacy + models/magpie + system (-20 => 43).
const BASELINE_PLANNED_MAX_COUNT = 43;

const CLOSED_EXEMPTION_REASONS = new Set([
  "human_decider_only",
  "human_auth_or_credentials",
  "human_device_pairing",
  "inbound_webhook_or_callback",
  "sse_or_realtime_stream",
  "binary_or_media_transport",
  "browser_ephemeral",
  "desktop_ipc_only",
  "unfinished_or_retired_surface",
  "ui_workflow_only",
]);

const ALLOWED_WAVES = new Set(["wave-1a", "wave-1b", "wave-2", "wave-3"]);
const ALLOWED_TIERS = new Set(["A", "B", "C"]);
const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

interface ParityOperation {
  readonly method: string;
  readonly path: string;
  readonly operation_id: string;
  readonly domain: string;
  readonly status: "mapped" | "planned" | "exempt";
  readonly tier?: "A" | "B" | "C";
  readonly mapped_cli?: readonly string[];
  readonly server_action?: string;
  readonly wave?: string;
  readonly planned_cli?: string;
  readonly exemption_reason?: string;
  readonly hard_deny?: boolean;
  readonly notes?: string;
}

interface VirtualSurface {
  readonly id: string;
  readonly domain: string;
  readonly status: "mapped" | "planned" | "exempt";
  readonly wave?: string;
  readonly tier?: "A" | "B" | "C";
  readonly planned_cli?: string;
  readonly mapped_cli?: readonly string[];
  readonly server_action?: string;
  readonly exemption_reason?: string;
  readonly notes: string;
}

interface ParityRegistry {
  readonly schema_version: number;
  readonly planned_max_count: number;
  readonly exemption_reasons: readonly string[];
  readonly virtual_surfaces: readonly VirtualSurface[];
  readonly operations: readonly ParityOperation[];
}

interface GoActionPolicyEntry {
  readonly tier: string;
  readonly requiresConfirmationCard: boolean;
}

function loadPublicOpenApiOperations(): Map<string, string> {
  const baseDir = path.dirname(publicOpenApiPath);
  const root = parse(readFileSync(publicOpenApiPath, "utf8")) as {
    paths?: Record<string, Record<string, unknown>>;
  };
  const cache = new Map<string, unknown>();
  const resolveRef = (ref: string, fromDir: string): unknown => {
    const [filePart, fragment] = ref.split("#");
    const targetFile = path.resolve(fromDir, filePart ?? "");
    if (!cache.has(targetFile)) {
      cache.set(targetFile, parse(readFileSync(targetFile, "utf8")));
    }
    let current = cache.get(targetFile);
    if (fragment) {
      for (const segment of fragment.split("/").filter(Boolean)) {
        const key = segment.replace(/~1/gu, "/").replace(/~0/gu, "~");
        current =
          current && typeof current === "object"
            ? (current as Record<string, unknown>)[key]
            : undefined;
      }
    }
    return current;
  };

  const operations = new Map<string, string>();
  for (const [routePath, rawItem] of Object.entries(root.paths ?? {})) {
    const resolved = (
      typeof rawItem?.$ref === "string"
        ? resolveRef(rawItem.$ref, baseDir)
        : rawItem
    ) as Record<string, { operationId?: string }> | undefined;
    if (!resolved) continue;
    for (const method of HTTP_METHODS) {
      const op = resolved[method];
      if (!op) continue;
      operations.set(
        `${method.toUpperCase()} ${routePath}`,
        op.operationId ?? "",
      );
    }
  }
  return operations;
}

/**
 * Parses Go's single-source `actionPolicyTable` from
 * `apps/teamhub/internal/agentauth/action_policy.go` (W0-1 PR #588) for
 * 3-edge parity verification (`registry.yaml` <-> `command-manifest.ts` <->
 * Go `ActionPolicyTable`).
 */
function parseGoActionPolicyTable(
  source: string,
): Map<string, GoActionPolicyEntry> {
  const tableStart = source.indexOf(
    "var actionPolicyTable = map[string]ActionPolicy{",
  );
  if (tableStart < 0) return new Map();
  const tableEnd = source.indexOf("\n}", tableStart);
  const body =
    tableEnd > tableStart
      ? source.slice(tableStart, tableEnd)
      : source.slice(tableStart);
  const entries = new Map<string, GoActionPolicyEntry>();
  const entryPattern = /"([a-z0-9_.-]+)"\s*:\s*\{([^}]*)\}/gu;
  for (const match of body.matchAll(entryPattern)) {
    const actionName = match[1]!;
    const block = match[2]!;
    const tierMatch = /Tier\s*:\s*(ActionTier[A-Za-z0-9]+)/u.exec(block);
    const requiresConfirm = /RequiresConfirmationCard\s*:\s*true/u.test(block);
    entries.set(actionName, {
      tier: tierMatch?.[1] ?? "unknown",
      requiresConfirmationCard: requiresConfirm,
    });
  }
  return entries;
}

const FORBIDDEN_HARD_DENY_SERVER_ACTIONS = [
  "decide_decision",
  "submit_privacy_router_decision",
  "send_mail_canvas",
  "decline_mail_canvas",
  "change_password",
  "list_external_connection_agent_access",
  "set_external_connection_agent_access",
  "update_proactive_rule_mandate",
  "approve_paired_phone",
];

// Frozen pre-Wave-0 direct-bearer Tier B upload commands that authenticate via
// dedicated Agent bearer routes rather than actionPolicyTable. No new Tier B/C
// or confirm-gated command may be added here.
const LEGACY_DIRECT_BEARER_TIER_B_COMMANDS = new Set([
  "docs file put",
  "profile skill publish",
]);

function auditActionPolicyParity(input: {
  readonly registry: ParityRegistry;
  readonly manifestByCommand: ReadonlyMap<
    string,
    { readonly approval: string }
  >;
  readonly legacyConfirmCommands: ReadonlySet<string>;
  readonly goPolicyTable: ReadonlyMap<string, GoActionPolicyEntry>;
}): string[] {
  const violations: string[] = [];

  for (const forbidden of FORBIDDEN_HARD_DENY_SERVER_ACTIONS) {
    if (input.goPolicyTable.has(forbidden)) {
      violations.push(
        `Hard DENY human-only action "${forbidden}" must never appear in Go actionPolicyTable`,
      );
    }
  }

  for (const op of input.registry.operations) {
    if (op.status !== "mapped") continue;
    const commandKey = op.mapped_cli?.join(" ") ?? "";
    const manifestEntry = input.manifestByCommand.get(commandKey);
    if (!manifestEntry) continue;

    const isLegacyDirectBearer =
      LEGACY_DIRECT_BEARER_TIER_B_COMMANDS.has(commandKey);
    const isLegacyConfirm = input.legacyConfirmCommands.has(commandKey);
    const requiresServerAction =
      (op.tier === "B" ||
        op.tier === "C" ||
        manifestEntry.approval === "confirm") &&
      !isLegacyDirectBearer &&
      !isLegacyConfirm;

    if (requiresServerAction && !op.server_action) {
      violations.push(
        `${op.method} ${op.path} (${commandKey}): non-legacy tier ${String(op.tier)} / approval "${manifestEntry.approval}" mapped route must declare server_action`,
      );
      continue;
    }

    if (op.server_action && !input.goPolicyTable.has(op.server_action)) {
      violations.push(
        `${op.method} ${op.path} (${commandKey}): server_action "${op.server_action}" missing from Go actionPolicyTable`,
      );
      continue;
    }

    if (op.server_action) {
      const policy = input.goPolicyTable.get(op.server_action)!;
      const mustConfirmCard =
        (manifestEntry.approval === "confirm" && !isLegacyConfirm) ||
        (op.tier === "C" && policy.tier !== "ActionTierLegacy");
      if (mustConfirmCard && !policy.requiresConfirmationCard) {
        violations.push(
          `${op.method} ${op.path} (${commandKey}): tier ${String(op.tier)} / manifest approval "${manifestEntry.approval}" requires Go actionPolicyTable["${op.server_action}"] to set RequiresConfirmationCard: true`,
        );
      }
    }
  }

  for (const surface of input.registry.virtual_surfaces) {
    if (surface.status !== "mapped") continue;
    const commandKey = surface.mapped_cli?.join(" ") ?? "";
    const manifestEntry = input.manifestByCommand.get(commandKey);
    if (!manifestEntry) continue;

    const isLegacyDirectBearer =
      LEGACY_DIRECT_BEARER_TIER_B_COMMANDS.has(commandKey);
    const isLegacyConfirm = input.legacyConfirmCommands.has(commandKey);
    const requiresServerAction =
      (surface.tier === "B" ||
        surface.tier === "C" ||
        manifestEntry.approval === "confirm") &&
      !isLegacyDirectBearer &&
      !isLegacyConfirm;

    if (requiresServerAction && !surface.server_action) {
      violations.push(
        `virtual_surface:${surface.id} (${commandKey}): non-legacy tier ${String(surface.tier)} / approval "${manifestEntry.approval}" mapped surface must declare server_action`,
      );
      continue;
    }

    if (
      surface.server_action &&
      !input.goPolicyTable.has(surface.server_action)
    ) {
      violations.push(
        `virtual_surface:${surface.id} (${commandKey}): server_action "${surface.server_action}" missing from Go actionPolicyTable`,
      );
      continue;
    }

    if (surface.server_action) {
      const policy = input.goPolicyTable.get(surface.server_action)!;
      const mustConfirmCard =
        (manifestEntry.approval === "confirm" && !isLegacyConfirm) ||
        (surface.tier === "C" && policy.tier !== "ActionTierLegacy");
      if (mustConfirmCard && !policy.requiresConfirmationCard) {
        violations.push(
          `virtual_surface:${surface.id} (${commandKey}): tier ${String(surface.tier)} / manifest approval "${manifestEntry.approval}" requires Go actionPolicyTable["${surface.server_action}"] to set RequiresConfirmationCard: true`,
        );
      }
    }
  }

  return violations;
}

describe("UI-CLI Sidecar Parity Gate", () => {
  const registry = parse(
    readFileSync(parityRegistryPath, "utf8"),
  ) as ParityRegistry;
  const publicOps = loadPublicOpenApiOperations();
  const manifest = commandManifest();
  const manifestByCommand = new Map(
    manifest.commands.map((entry) => [entry.command.join(" "), entry]),
  );

  it("covers 100% of public OpenAPI operations with no missing, duplicate, or stale entries", () => {
    expect(registry.schema_version).toBe(1);
    expect(publicOps.size).toBeGreaterThan(300);

    const seen = new Map<string, ParityOperation>();
    const duplicates: string[] = [];
    for (const op of registry.operations) {
      const key = `${op.method} ${op.path}`;
      if (seen.has(key)) duplicates.push(key);
      seen.set(key, op);
    }
    expect(duplicates).toEqual([]);

    const missing = [...publicOps.keys()].filter((key) => !seen.has(key));
    const stale = [...seen.keys()].filter((key) => !publicOps.has(key));
    expect(
      missing,
      "Public OpenAPI operations missing from registry.yaml",
    ).toEqual([]);
    expect(
      stale,
      "Stale operations in registry.yaml not present in OpenAPI",
    ).toEqual([]);

    const operationIdMismatches: string[] = [];
    for (const [key, expectedId] of publicOps.entries()) {
      const actualId = seen.get(key)?.operation_id;
      if (actualId !== expectedId) {
        operationIdMismatches.push(
          `${key}: expected ${expectedId}, got ${actualId}`,
        );
      }
    }
    expect(operationIdMismatches).toEqual([]);
  });

  it("enforces strict tri-state schema, closed exemption enum, and planned-count ratchet", () => {
    expect(new Set(registry.exemption_reasons)).toEqual(
      CLOSED_EXEMPTION_REASONS,
    );

    let plannedCount = 0;
    for (const op of registry.operations) {
      const label = `${op.method} ${op.path}`;
      expect(["mapped", "planned", "exempt"], label).toContain(op.status);
      expect(op.domain.trim().length, label).toBeGreaterThan(0);

      if (op.status === "mapped") {
        expect(
          Array.isArray(op.mapped_cli) && op.mapped_cli.length > 0,
          label,
        ).toBe(true);
        expect(ALLOWED_TIERS.has(op.tier ?? ""), label).toBe(true);
        expect(op.exemption_reason, label).toBeUndefined();
        expect(op.hard_deny, label).toBeUndefined();
      } else if (op.status === "planned") {
        plannedCount += 1;
        expect(ALLOWED_WAVES.has(op.wave ?? ""), label).toBe(true);
        expect(ALLOWED_TIERS.has(op.tier ?? ""), label).toBe(true);
        expect(
          typeof op.planned_cli === "string" &&
            op.planned_cli.trim().length > 0,
          label,
        ).toBe(true);
        expect(op.exemption_reason, label).toBeUndefined();
        expect(op.mapped_cli, label).toBeUndefined();
      } else {
        expect(
          CLOSED_EXEMPTION_REASONS.has(op.exemption_reason ?? ""),
          `${label}: invalid exemption_reason "${String(op.exemption_reason)}"`,
        ).toBe(true);
        expect(
          typeof op.notes === "string" && op.notes.trim().length > 0,
          label,
        ).toBe(true);
        expect(op.mapped_cli, label).toBeUndefined();
      }
    }

    // Ratchet: planned_max_count may only decrease as Waves 1-3 land.
    expect(registry.planned_max_count).toBe(0);
    expect(registry.planned_max_count).toBeLessThanOrEqual(
      BASELINE_PLANNED_MAX_COUNT,
    );
    expect(plannedCount).toBeLessThanOrEqual(registry.planned_max_count);
  });

  it("locks Hard DENY human-only endpoints, Local-First exemptions, and #604/#580 reality", () => {
    const byKey = new Map(
      registry.operations.map((op) => [`${op.method} ${op.path}`, op]),
    );

    const hardDenyEndpoints = [
      "POST /v0/decisions/{decisionId}",
      "POST /v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/decisions/{decisionId}",
      "POST /v0/documents/{documentId}/mail",
      "POST /v0/documents/{documentId}/mail/decline",
    ];
    for (const key of hardDenyEndpoints) {
      const entry = byKey.get(key);
      expect(entry, `Missing Hard DENY endpoint ${key}`).toBeDefined();
      expect(entry?.status, key).toBe("exempt");
      expect(entry?.exemption_reason, key).toBe("human_decider_only");
      expect(entry?.hard_deny, key).toBe(true);
      expect(entry?.mapped_cli, key).toBeUndefined();
    }

    const hardDenyAuthAndPairingEndpoints: ReadonlyArray<{
      readonly key: string;
      readonly reason: string;
    }> = [
      {
        key: "POST /v0/account/password",
        reason: "human_auth_or_credentials",
      },
      {
        key: "GET /v0/external-connections/{externalConnectionId}/agent-grants",
        reason: "human_auth_or_credentials",
      },
      {
        key: "PUT /v0/external-connections/{externalConnectionId}/agent-grants/{agentActorId}",
        reason: "human_auth_or_credentials",
      },
      {
        key: "PUT /v0/tenants/{tenantId}/me/proactive-rules/{ruleId}/mandate",
        reason: "human_auth_or_credentials",
      },
      {
        key: "POST /v0/me/phones/{phoneId}/approve",
        reason: "human_device_pairing",
      },
    ];
    for (const item of hardDenyAuthAndPairingEndpoints) {
      const entry = byKey.get(item.key);
      expect(entry, `Missing Hard DENY endpoint ${item.key}`).toBeDefined();
      expect(entry?.status, item.key).toBe("exempt");
      expect(entry?.exemption_reason, item.key).toBe(item.reason);
      expect(entry?.hard_deny, item.key).toBe(true);
      expect(entry?.mapped_cli, item.key).toBeUndefined();
    }

    const retiredOrUnfinishedEndpoints = [
      // 1. Retired Compute Mesh (LF-04 PR #553)
      "GET /v0/local-computers/{computerId}/compute-mesh",
      "PUT /v0/local-computers/{computerId}/compute-mesh/game-mode",
      // 2. Retired fake voice cloning /voices CRUD (LF-01 PR #559)
      "GET /v1/voice-companion/voices",
      "POST /v1/voice-companion/voices",
      "DELETE /v1/voice-companion/voices/{profileId}",
      "PUT /v1/voice-companion/voices/assignments/{role}",
      // 3. Retired empty meeting-coach (LF-01 PR #559)
      "GET /v1/voice-companion/meeting-coach/state",
      "POST /v1/voice-companion/meeting-coach/mode",
      "POST /v1/voice-companion/meeting-coach/cards/{cardId}/pin",
    ];
    for (const key of retiredOrUnfinishedEndpoints) {
      const entry = byKey.get(key);
      expect(entry, `Missing retired/unfinished endpoint ${key}`).toBeDefined();
      expect(entry?.status, key).toBe("exempt");
      expect(entry?.exemption_reason, key).toBe(
        "unfinished_or_retired_surface",
      );
    }

    // 4. Local Jury SSE stream stays exempt while single-shot debate & guard stay mapped.
    expect(byKey.get("POST /v0/local-arena/debates/stream")).toMatchObject({
      status: "exempt",
      exemption_reason: "sse_or_realtime_stream",
    });

    // PR #604 Wiki P2-2 Knowledge Garden sanitized export ships with CLI support.
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/personal-wiki/garden-export"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "export-garden"],
      server_action: "wiki_garden_export",
    });

    // Sidebar organization and Room pinning ship with full CLI parity.
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/sidebar-organization"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["sidebar", "show"],
      server_action: "sidebar_organization_get",
    });
    expect(
      byKey.get("PUT /v0/tenants/{tenantId}/sidebar-organization"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["sidebar", "group", "create"],
      server_action: "sidebar_organization_update",
    });
    expect(byKey.get("PUT /v0/rooms/{roomId}/pin")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["sidebar", "pin"],
      server_action: "sidebar_organization_pin",
    });

    // Needs You inbox, Room lifecycle, and Message pinning ship with full CLI parity.
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/inbox/needs-you"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["inbox", "list"],
      server_action: "inbox_needs_you_list",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/inbox/needs-you/snooze"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["inbox", "snooze"],
      server_action: "inbox_needs_you_snooze",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/inbox/needs-you/unsnooze"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["inbox", "unsnooze"],
      server_action: "inbox_needs_you_unsnooze",
    });
    expect(byKey.get("GET /v0/rooms/{roomId}")).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["room", "get"],
      server_action: "room_get",
    });
    expect(byKey.get("PATCH /v0/rooms/{roomId}")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["room", "update"],
      server_action: "room_update",
    });
    expect(byKey.get("PUT /v0/rooms/{roomId}/archive")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["room", "archive"],
      server_action: "room_archive_update",
    });
    expect(byKey.get("DELETE /v0/rooms/{roomId}")).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["room", "delete"],
      server_action: "room_delete",
    });
    // Side Chat list/create/update/delete/compare/recap ship through the Agent
    // facade; the cross-Tenant sidebar collection remains a UI navigation view.
    expect(byKey.get("GET /v0/rooms/{roomId}/side-chats")).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["side-chat", "list"],
      server_action: "side_chat_list",
    });
    expect(byKey.get("POST /v0/rooms/{roomId}/side-chats")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["side-chat", "create"],
      server_action: "side_chat_create",
    });
    expect(
      byKey.get("PATCH /v0/rooms/{roomId}/side-chats/{sideChatId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["side-chat", "update"],
      server_action: "side_chat_update",
    });
    expect(
      byKey.get("DELETE /v0/rooms/{roomId}/side-chats/{sideChatId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["side-chat", "delete"],
      server_action: "side_chat_delete",
    });
    expect(
      byKey.get("GET /v0/rooms/{roomId}/side-chats/{sideChatId}/comparison"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["side-chat", "compare"],
      server_action: "side_chat_compare",
    });
    expect(
      byKey.get("POST /v0/rooms/{roomId}/side-chats/{sideChatId}/recap"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["side-chat", "recap"],
      server_action: "side_chat_recap",
    });
    expect(byKey.get("GET /v0/rooms/{roomId}/pins")).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["message", "pins"],
      server_action: "message_pins_list",
    });
    expect(
      byKey.get("PUT /v0/rooms/{roomId}/messages/{messageId}/pin"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["message", "pin"],
      server_action: "message_pin_add",
    });
    expect(
      byKey.get("DELETE /v0/rooms/{roomId}/messages/{messageId}/pin"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["message", "unpin"],
      server_action: "message_pin_remove",
    });

    // Personal Wiki & Memory parity (all 11 Wave-2 wiki endpoints mapped).
    expect(byKey.get("GET /v0/tenants/{tenantId}/personal-wiki")).toMatchObject(
      {
        status: "mapped",
        tier: "A",
        mapped_cli: ["wiki", "status"],
        server_action: "wiki_status",
      },
    );
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/personal-wiki/refresh"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["wiki", "refresh"],
      server_action: "wiki_refresh",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/personal-wiki/preview"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "preview"],
      server_action: "wiki_preview",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/personal-wiki/graph"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "graph"],
      server_action: "wiki_graph",
    });
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/personal-wiki/documents/{documentId}/related",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "related"],
      server_action: "wiki_related",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/personal-wiki/annotations"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "annotations", "list"],
      server_action: "wiki_annotations_list",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/personal-wiki/annotations"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["wiki", "annotations", "add"],
      server_action: "wiki_annotations_add",
    });
    expect(
      byKey.get(
        "PATCH /v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["wiki", "annotations", "update"],
      server_action: "wiki_annotations_update",
    });
    expect(
      byKey.get(
        "DELETE /v0/tenants/{tenantId}/personal-wiki/annotations/{annotationId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["wiki", "annotations", "delete"],
      server_action: "wiki_annotations_delete",
    });
    expect(byKey.get("GET /v0/tenants/{tenantId}/memory")).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "memory", "list"],
      server_action: "wiki_memory_list",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/memory/{entryId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["wiki", "memory", "get"],
      server_action: "wiki_memory_get",
    });

    // Live Studio, Life Alchemy, and Pinned Widgets parity (11 endpoints mapped).
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/studio/snapshot"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["studio", "snapshot"],
      server_action: "studio_snapshot",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/studio/timelapse"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["studio", "timelapse"],
      server_action: "studio_timelapse",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/life-alchemy/overview"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["alchemy", "status"],
      server_action: "alchemy_status",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/life-alchemy/tickets/generate"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["alchemy", "tickets", "generate"],
      server_action: "alchemy_tickets_generate",
    });
    expect(
      byKey.get("PATCH /v0/tenants/{tenantId}/life-alchemy/tickets/{ticketId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["alchemy", "tickets", "update"],
      server_action: "alchemy_tickets_update",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/life-alchemy/flashback/action"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["alchemy", "flashback", "act"],
      server_action: "alchemy_flashback_act",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/life-alchemy/undercurrents/{experimentId}/action",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["alchemy", "undercurrents", "act"],
      server_action: "alchemy_undercurrents_act",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/pinned-widgets"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["widgets", "list"],
      server_action: "widgets_list",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/pinned-widgets"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["widgets", "create"],
      server_action: "widgets_create",
    });
    expect(
      byKey.get("PATCH /v0/tenants/{tenantId}/pinned-widgets/{widgetId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["widgets", "update"],
      server_action: "widgets_update",
    });
    expect(
      byKey.get("DELETE /v0/tenants/{tenantId}/pinned-widgets/{widgetId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["widgets", "delete"],
      server_action: "widgets_delete",
    });

    // Voice Briefing, Local ASR, and Local TTS parity (all 14 briefing endpoints mapped; planned_max_count = 0).
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["briefing", "asr", "status"],
      server_action: "briefing_asr_status",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["briefing", "asr", "refresh"],
      server_action: "briefing_asr_refresh",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-speech/actions",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["briefing", "asr", "action"],
      server_action: "briefing_asr_action",
    });
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["briefing", "tts", "status"],
      server_action: "briefing_tts_status",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["briefing", "tts", "refresh"],
      server_action: "briefing_tts_refresh",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["briefing", "tts", "action"],
      server_action: "briefing_tts_action",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["briefing", "tts", "speak"],
      server_action: "briefing_tts_speak",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/voice-companion/briefing-context"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["briefing", "context"],
      server_action: "briefing_context",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/voice-companion/barge-in"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["briefing", "barge-in"],
      server_action: "briefing_barge_in",
    });
    expect(byKey.get("GET /v1/voice-companion/briefings/latest")).toMatchObject(
      {
        status: "mapped",
        tier: "A",
        mapped_cli: ["briefing", "latest"],
        server_action: "briefing_latest",
      },
    );
    expect(
      byKey.get("POST /v1/voice-companion/briefings/generate"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["briefing", "generate"],
      server_action: "briefing_generate",
    });
    expect(
      byKey.get(
        "GET /v1/voice-companion/briefings/{briefingId}/chapters/{chapterIndex}/audio",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["briefing", "audio"],
      server_action: "briefing_audio",
    });
    expect(
      byKey.get("POST /v1/voice-companion/audio/transcribe"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["briefing", "transcribe"],
      server_action: "briefing_transcribe",
    });
    expect(byKey.get("POST /v1/voice-companion/dj/speak")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["briefing", "dj", "speak"],
      server_action: "briefing_dj_speak",
    });

    // Library Image Gallery parity (5 endpoints mapped: Tier A list, Tier B hide/restore/restore-all, Tier C clear).
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/library/gallery"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["gallery", "list"],
      server_action: "gallery_list",
    });
    expect(
      byKey.get(
        "DELETE /v0/tenants/{tenantId}/library/gallery/{documentVersionId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["gallery", "hide"],
      server_action: "gallery_hide",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/library/gallery/{documentVersionId}/restore",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["gallery", "restore"],
      server_action: "gallery_restore",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/library/gallery/restore-all"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["gallery", "restore-all"],
      server_action: "gallery_restore_all",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/library/gallery/clear"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["gallery", "clear"],
      server_action: "gallery_clear",
    });

    // Anarlog Meeting Workspace parity (P0-5a: 7 endpoints mapped — 2 Tier A, 4 Tier B, 1 Tier C).
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["meetings", "memo", "get"],
      server_action: "meetings_memo_get",
    });
    expect(
      byKey.get(
        "PUT /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/memo",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "memo", "set"],
      server_action: "meetings_memo_set",
    });
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["meetings", "transcript", "get"],
      server_action: "meetings_transcript_get",
    });
    expect(
      byKey.get(
        "POST /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/transcript/edits",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "transcript", "edit"],
      server_action: "meetings_transcript_edit",
    });
    expect(
      byKey.get(
        "PUT /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "speakers", "set"],
      server_action: "meetings_speaker_set",
    });
    expect(
      byKey.get(
        "DELETE /v0/tenants/{tenantId}/me/meetings/{captureSessionId}/speakers/{speakerId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "speakers", "delete"],
      server_action: "meetings_speaker_delete",
    });
    expect(
      byKey.get("DELETE /v0/tenants/{tenantId}/me/meetings/{captureSessionId}"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["meetings", "hide"],
      server_action: "meetings_hide",
    });

    // Anarlog Meeting Workspace Slice 2 parity (P0-5b: 9 endpoints mapped — 2 Tier A, 6 Tier B, 1 Tier C).
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/me/meetings/preferences"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["meetings", "preferences", "get"],
      server_action: "meetings_preferences_get",
    });
    expect(
      byKey.get("PUT /v0/tenants/{tenantId}/me/meetings/preferences"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "preferences", "set"],
      server_action: "meetings_preferences_set",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/me/meetings/templates"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["meetings", "templates", "list"],
      server_action: "meetings_templates_list",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/me/meetings/templates"),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "templates", "create"],
      server_action: "meetings_templates_create",
    });
    expect(
      byKey.get(
        "PATCH /v0/tenants/{tenantId}/me/meetings/templates/{templateId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "templates", "update"],
      server_action: "meetings_templates_update",
    });
    expect(
      byKey.get(
        "DELETE /v0/tenants/{tenantId}/me/meetings/templates/{templateId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["meetings", "templates", "delete"],
      server_action: "meetings_templates_delete",
    });
    expect(
      byKey.get(
        "PUT /v0/tenants/{tenantId}/me/meetings/templates/{templateId}/favorite",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "templates", "favorite"],
      server_action: "meetings_templates_favorite",
    });
    expect(
      byKey.get(
        "PUT /v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "series-defaults", "set"],
      server_action: "meetings_series_defaults_set",
    });
    expect(
      byKey.get(
        "DELETE /v0/tenants/{tenantId}/me/meetings/series-defaults/{calendarSeriesId}",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["meetings", "series-defaults", "delete"],
      server_action: "meetings_series_defaults_delete",
    });

    // Library Full-Text Search, Cloud Storage Summary, and Trash parity (P0-4).
    expect(byKey.get("GET /v0/library/documents/search")).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["docs", "search"],
      server_action: "library_docs_search",
    });
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/storage/summary"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["docs", "storage"],
      server_action: "library_storage_summary",
    });
    expect(byKey.get("GET /v0/tenants/{tenantId}/library/trash")).toMatchObject(
      {
        status: "mapped",
        tier: "A",
        mapped_cli: ["docs", "trash", "list"],
        server_action: "library_trash_list",
      },
    );
    expect(byKey.get("DELETE /v0/documents/{documentId}")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["docs", "trash", "move"],
      server_action: "library_trash_move",
    });
    expect(byKey.get("POST /v0/documents/batch-trash")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["docs", "trash", "move"],
      server_action: "library_trash_move",
    });
    expect(byKey.get("POST /v0/documents/{documentId}/restore")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["docs", "trash", "restore"],
      server_action: "library_trash_restore",
    });
    expect(
      byKey.get("POST /v0/tenants/{tenantId}/library/trash/purge"),
    ).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["docs", "trash", "purge"],
      server_action: "library_trash_purge",
    });

    // 5. Physical Desktop IPC / browser-ephemeral virtual surfaces
    const virtualById = new Map(
      registry.virtual_surfaces.map((surface) => [surface.id, surface]),
    );
    expect(virtualById.get("bot_fm.browser_playback_store")).toMatchObject({
      status: "exempt",
      exemption_reason: "browser_ephemeral",
    });
    expect(virtualById.get("desktop.hud_window")).toMatchObject({
      status: "exempt",
      exemption_reason: "desktop_ipc_only",
    });
    expect(virtualById.get("desktop.quick_note_and_prefs")).toMatchObject({
      status: "exempt",
      exemption_reason: "desktop_ipc_only",
    });
    expect(virtualById.get("local_models.custom_import")).toMatchObject({
      status: "mapped",
      tier: "B",
      mapped_cli: ["models", "custom", "import"],
      server_action: "models_custom_import",
    });
    expect(virtualById.get("local_models.multimodal_remove")).toMatchObject({
      status: "mapped",
      tier: "C",
      mapped_cli: ["models", "multimodal", "remove"],
      server_action: "models_multimodal_remove",
    });

    // SSE telemetry stream must remain exempt while single-shot snapshot is mapped.
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry",
      ),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["system", "status"],
      server_action: "system_status",
    });

    // Personal Pulse Goals read query is wired to `teamhub pulse goals` (Tier A)
    // while goal creation, contract edits, and deletion stay human-only.
    expect(
      byKey.get("GET /v0/tenants/{tenantId}/personal-pulse/goals"),
    ).toMatchObject({
      status: "mapped",
      tier: "A",
      mapped_cli: ["pulse", "goals"],
      server_action: "get_personal_goals",
    });
    expect(
      byKey.get(
        "GET /v0/tenants/{tenantId}/local-computers/{computerId}/system-telemetry/stream",
      ),
    ).toMatchObject({
      status: "exempt",
      exemption_reason: "sse_or_realtime_stream",
    });
  });

  it("cross-checks registry.yaml mapped_cli entries against command-manifest.ts approvals", () => {
    expect(manifest.schema_version).toBe(2);
    expect(manifestByCommand.get("capabilities search")?.approval).toBe(
      "allow",
    );

    for (const op of registry.operations) {
      if (op.status !== "mapped") continue;
      const commandKey = op.mapped_cli!.join(" ");
      const manifestEntry = manifestByCommand.get(commandKey);
      expect(
        manifestEntry,
        `${op.method} ${op.path} maps to unknown CLI command "${commandKey}"`,
      ).toBeDefined();

      if (op.tier === "A") {
        expect(
          manifestEntry?.approval,
          `Tier A read-only mapped command "${commandKey}" must resolve to "allow"`,
        ).toBe("allow");
      }

      if (op.tier === "C" && !legacyConfirmExitZeroCommands.has(commandKey)) {
        expect(
          manifestEntry?.approval,
          `Non-legacy Tier C command "${commandKey}" must never resolve to "allow" in command-manifest.ts`,
        ).not.toBe("allow");
      }
    }

    for (const surface of registry.virtual_surfaces) {
      if (surface.status !== "mapped") continue;
      const commandKey = surface.mapped_cli!.join(" ");
      const manifestEntry = manifestByCommand.get(commandKey);
      expect(
        manifestEntry,
        `virtual_surface:${surface.id} maps to unknown CLI command "${commandKey}"`,
      ).toBeDefined();
      if (surface.tier === "A") {
        expect(
          manifestEntry?.approval,
          `Tier A virtual surface "${commandKey}" must resolve to "allow"`,
        ).toBe("allow");
      }
      if (
        surface.tier === "C" &&
        !legacyConfirmExitZeroCommands.has(commandKey)
      ) {
        expect(
          manifestEntry?.approval,
          `Non-legacy Tier C virtual surface "${commandKey}" must never resolve to "allow"`,
        ).not.toBe("allow");
      }
    }
  });

  it("unconditionally enforces 3rd-edge Go ActionPolicyTable parity and validates synthetic drift detection", () => {
    const goSource = readFileSync(goActionPolicyPath, "utf8");
    const goPolicyTable = parseGoActionPolicyTable(goSource);
    expect(goPolicyTable.size).toBeGreaterThan(100);
    expect(
      auditActionPolicyParity({
        registry,
        manifestByCommand,
        legacyConfirmCommands: legacyConfirmExitZeroCommands,
        goPolicyTable,
      }),
    ).toEqual([]);

    // Synthetic unit verification of the 3rd-edge cross-check hook so it is
    // proven even before W0-1 PR #588 merges into main.
    const syntheticValidGo = `
package agentauth
var actionPolicyTable = map[string]ActionPolicy{
  "privacy_policy_set": {
    Tier: ActionTierC,
    RequiresConfirmationCard: true,
  },
  "list_available_agents": {
    Tier: ActionTierLegacy,
  },
}
`;
    const parsedValid = parseGoActionPolicyTable(syntheticValidGo);
    expect(parsedValid.get("privacy_policy_set")).toEqual({
      tier: "ActionTierC",
      requiresConfirmationCard: true,
    });

    const syntheticRegistry: ParityRegistry = {
      schema_version: 1,
      planned_max_count: 0,
      exemption_reasons: [...CLOSED_EXEMPTION_REASONS],
      virtual_surfaces: [],
      operations: [
        {
          method: "PATCH",
          path: "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/policy",
          operation_id: "updatePrivacyRouterPolicy",
          domain: "privacy",
          status: "mapped",
          tier: "C",
          mapped_cli: ["privacy", "policy", "set"],
          server_action: "privacy_policy_set",
        },
      ],
    };
    const syntheticManifest = new Map([
      ["privacy policy set", { approval: "confirm" }],
    ]);

    expect(
      auditActionPolicyParity({
        registry: syntheticRegistry,
        manifestByCommand: syntheticManifest,
        legacyConfirmCommands: new Set(),
        goPolicyTable: parsedValid,
      }),
    ).toEqual([]);

    // Drift #1: command marked "confirm" in CLI manifest but missing RequiresConfirmationCard: true in Go!
    const syntheticMissingConfirm = parseGoActionPolicyTable(`
package agentauth
var actionPolicyTable = map[string]ActionPolicy{
  "privacy_policy_set": {
    Tier: ActionTierB,
    RequiresConfirmationCard: false,
  },
}
`);
    expect(
      auditActionPolicyParity({
        registry: syntheticRegistry,
        manifestByCommand: syntheticManifest,
        legacyConfirmCommands: new Set(),
        goPolicyTable: syntheticMissingConfirm,
      }),
    ).toEqual([expect.stringContaining("RequiresConfirmationCard: true")]);

    // Drift #3: non-legacy Tier B/C mapped route missing server_action!
    const syntheticMissingServerAction: ParityRegistry = {
      ...syntheticRegistry,
      operations: [
        {
          method: "PATCH",
          path: "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/policy",
          operation_id: "updatePrivacyRouterPolicy",
          domain: "privacy",
          status: "mapped",
          tier: "C",
          mapped_cli: ["privacy", "policy", "set"],
        },
      ],
    };
    expect(
      auditActionPolicyParity({
        registry: syntheticMissingServerAction,
        manifestByCommand: syntheticManifest,
        legacyConfirmCommands: new Set(),
        goPolicyTable: parsedValid,
      }),
    ).toEqual([expect.stringContaining("must declare server_action")]);

    // Drift #2: Hard DENY action accidentally added to Go actionPolicyTable!
    const syntheticHardDenyLeak = parseGoActionPolicyTable(`
package agentauth
var actionPolicyTable = map[string]ActionPolicy{
  "privacy_policy_set": {
    Tier: ActionTierC,
    RequiresConfirmationCard: true,
  },
  "submit_privacy_router_decision": {
    Tier: ActionTierC,
    RequiresConfirmationCard: true,
  },
}
`);
    expect(
      auditActionPolicyParity({
        registry: syntheticRegistry,
        manifestByCommand: syntheticManifest,
        legacyConfirmCommands: new Set(),
        goPolicyTable: syntheticHardDenyLeak,
      }),
    ).toEqual([
      expect.stringContaining(
        'Hard DENY human-only action "submit_privacy_router_decision"',
      ),
    ]);
  });

  it("enforces zero untracked orphaned Agent API routes and audits non-OpenAPI local-media routes", () => {
    const mountedRoutes = collectMountedGoAgentRoutes(repoRoot);
    const openApiOps = collectAgentOpenApiNormalizedOps(repoRoot);
    const cliReferencedPaths = collectCliReferencedAgentPaths(repoRoot);

    expect(mountedRoutes.length).toBeGreaterThan(200);
    expect(openApiOps.size).toBeGreaterThan(200);
    expect(
      cliReferencedPaths.has("/api/agent/v1/personal-pulse/goals/query"),
    ).toBe(true);

    const audit = auditAgentApiOrphans({
      mountedRoutes,
      openApiOps,
      cliReferencedPaths,
      daemonOrInternalAllowlist: DAEMON_OR_INTERNAL_AGENT_ROUTES,
      nonOpenApiAllowlist: NON_OPENAPI_DIRECT_AGENT_ROUTES,
    });

    expect(
      audit.untrackedOrphans,
      "Mounted /api/agent/v1/* routes missing both live teamhub-cli wiring and DAEMON_OR_INTERNAL_AGENT_ROUTES allowlist",
    ).toEqual([]);
    expect(
      audit.staleDaemonAllowlist,
      "Stale entries in DAEMON_OR_INTERNAL_AGENT_ROUTES not mounted in TeamHub",
    ).toEqual([]);
    expect(
      audit.cliWiredDaemonAllowlist,
      "Routes in DAEMON_OR_INTERNAL_AGENT_ROUTES are already wired in teamhub-cli; remove from allowlist",
    ).toEqual([]);
    expect(audit.emptyReasons).toEqual([]);
    expect(
      audit.undocumentedNonOpenApi,
      "Mounted /api/agent/v1/* routes missing from teamhub-agent-api/openapi.yaml and NON_OPENAPI_DIRECT_AGENT_ROUTES",
    ).toEqual([]);
    expect(
      audit.staleNonOpenApiAllowlist,
      "Stale entries in NON_OPENAPI_DIRECT_AGENT_ROUTES",
    ).toEqual([]);

    // Synthetic drift verification: catches untracked orphan routes, stale
    // allowlist entries, and undocumented off-spec routes.
    const synthetic = auditAgentApiOrphans({
      mountedRoutes: [
        {
          method: "POST",
          path: "/api/agent/v1/example/orphan",
          key: "POST /api/agent/v1/example/orphan",
          sourceFile: "routes_agent_api.go",
        },
      ],
      openApiOps: new Set(),
      cliReferencedPaths: new Set(),
      daemonOrInternalAllowlist: {
        "POST /api/agent/v1/deleted/route": "stale entry",
      },
      nonOpenApiAllowlist: {},
    });
    expect(synthetic.untrackedOrphans).toEqual([
      "POST /api/agent/v1/example/orphan (routes_agent_api.go)",
    ]);
    expect(synthetic.staleDaemonAllowlist).toEqual([
      "POST /api/agent/v1/deleted/route",
    ]);
    expect(synthetic.undocumentedNonOpenApi).toEqual([
      "POST /api/agent/v1/example/orphan (routes_agent_api.go)",
    ]);
  });
});
