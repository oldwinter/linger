import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkAutomationPrecheckAndRunSanitizationBoundary,
  checkPrivacyAirlockOrgRegexSyncAndTelemetry,
  checkWebProxyOpenApiPrefixParity,
} from "./wave2-automation-privacy-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "wave2-automation-privacy-ratchet.mjs");

function withMockTree(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "evo-wave2-ap-ratchet-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("evolution/guards Wave 2 Airlock & Automation live repository ratchets", () => {
  test("Guard 25: privacy-airlock-org-regex-sync-and-telemetry passes (#1197 / PR #1250)", () => {
    const res = checkPrivacyAirlockOrgRegexSyncAndTelemetry(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("Guard 26: automation-precheck-and-run-sanitization-boundary passes (PR #1245)", () => {
    const res = checkAutomationPrecheckAndRunSanitizationBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("Guard 27: web-proxy-openapi-prefix-parity passes with zero legacy gaps (#1293, #1315)", () => {
    const res = checkWebProxyOpenApiPrefixParity(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.missingGaps, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
    assert.ok(res.measured.requiredPrefixes.includes("/v0"));
    assert.ok(res.measured.requiredPrefixes.includes("/api/v1"));
    assert.ok(res.measured.requiredPrefixes.includes("/hooks/v1"));
    assert.ok(res.measured.requiredPrefixes.includes("/channels/v1"));
    assert.ok(res.measured.requiredPrefixes.includes("/v1/enterprise"));
    assert.ok(res.measured.requiredPrefixes.includes("/v1/voice-companion"));
    assert.ok(res.measured.requiredPrefixes.includes("/v1/rooms"));
    assert.ok(res.measured.requiredPrefixes.includes("/v1/tenants"));
  });

  test("wave2-automation-privacy-ratchet CLI exits 0 with 3 passing guards", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 3);
    assert.deepEqual(parsed.violations, []);
  });
});

describe("evolution/guards Wave 2 Airlock & Automation synthetic regression proofs", () => {
  test("Guard 25 catches dropped org regex_rules validation, polling storms, and missing audit telemetry (#1197)", () => {
    const regressed = {
      "apps/computer/local-daemon/internal/privacy/detector.go": [
        "package privacy",
        "func (d *HybridDetector) SetRegexRules(rules []OrgRegexRule) error {",
        "  // CompileOrgRegexRules(rules)",
        "  return nil",
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/daemon/local_ai_control.go": [
        "package daemon",
        "func (c *LocalAiController) updatePolicyWithRegexRules() (map[string]any, error) {",
        "  return map[string]any{}, nil",
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/daemon/local_ai_control_audit.go": [
        "package daemon",
        "func (c *LocalAiController) validatePersonalRegexRulesLocked(proposed []privacy.OrgRegexRule) error {",
        "  return nil",
        "}",
        "func (c *LocalAiController) recordAudit(record privacy.AuditRecord, targetHost, domainClass string) {",
        "  _ = record",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/app/handlers_enterprise_policy.go": [
        "package app",
        "func (a *App) reconcileEnterpriseDaemonAirlockConfig() {",
        "  if privacyPoliciesDiffer(a, b) || len(orgRegexRules) > 0 {",
        '    _, _ = a.dispatchDaemonLocalAiControl(ctx, computer, "update_policy", nil)',
        "  }",
        "}",
        "func (a *App) buildDaemonPrivacyPolicyPayload() map[string]any {",
        "  return map[string]any{}",
        "}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkPrivacyAirlockOrgRegexSyncAndTelemetry(root);
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some((v) => v.includes("HybridDetector.SetRegexRules")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("updatePolicyWithRegexRules")),
      );
      assert.ok(
        res.violations.some((v) =>
          v.includes("validatePersonalRegexRulesLocked"),
        ),
      );
      assert.ok(res.violations.some((v) => v.includes("recordAudit")));
      assert.ok(
        res.violations.some((v) =>
          v.includes("reconcileEnterpriseDaemonAirlockConfig"),
        ),
      );
    });

    const orgPolicyFix = {
      "apps/computer/local-daemon/internal/privacy/detector.go": [
        "package privacy",
        "func (d *HybridDetector) SetRegexRules(rules []OrgRegexRule) error {",
        "  _, err := CompileOrgRegexRules(rules)",
        "  return err",
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/daemon/local_ai_control.go": [
        "package daemon",
        "func (c *LocalAiController) updatePolicyWithRegexRules() (map[string]any, error) {",
        "  _, _ = privacy.CompileOrgRegexRules(nil)",
        "  _ = c.validatePersonalRegexRulesLocked(nil)",
        "  merged := mergeDaemonRegexRules(nil, nil)",
        "  _ = c.detector.SetRegexRules(merged)",
        '  return map[string]any{"regex_rules": c.effectiveRegexRulesLocked()}, nil',
        "}",
      ].join("\n"),
      "apps/computer/local-daemon/internal/daemon/local_ai_control_audit.go": [
        "package daemon",
        "func (c *LocalAiController) validatePersonalRegexRulesLocked(proposed []privacy.OrgRegexRule) error {",
        "  if !daemonRegexListRetainsOrgRule(proposed, privacy.OrgRegexRule{}) {",
        "    _ = privacy.ErrorCodeOrgPolicyLocked",
        '    c.enqueuePolicyViolationAuditLocked("a", "b", "c")',
        "  }",
        "  return nil",
        "}",
        "func (c *LocalAiController) recordAudit(record privacy.AuditRecord, targetHost, domainClass string) {",
        "  rf, rt := resolveAuditRoute(record, targetHost, domainClass)",
        "  eu := resolveAuditEngineUsed(record, c.policy, false)",
        "  _ = LocalAiAuditEvent{RouteFrom: rf, RouteTo: rt, EngineUsed: eu}",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/app/handlers_enterprise_policy.go": [
        "package app",
        "func (a *App) reconcileEnterpriseDaemonAirlockConfig() {",
        "  if a.cfg.Enterprise.Mode {",
        '    _, _ = a.dispatchDaemonLocalAiControl(ctx, computer, "update_org_policy", nil)',
        "  }",
        "}",
      ].join("\n"),
    };

    withMockTree(orgPolicyFix, (root) => {
      const res = checkPrivacyAirlockOrgRegexSyncAndTelemetry(root);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });
  });

  test("Guard 26 catches --precheck allowlist weakening, run redaction removal, cross-Agent bypass, and memory policy relaxation (PR #1245)", () => {
    const regressed = {
      "apps/computer/local-daemon/internal/permission/allowlist.go": [
        "package permission",
        "func isTeamHubPrecheckGuardedPath(path []string) bool {",
        '  return len(path) > 0 && path[0] == "automation"',
        "}",
        "func defaultTeamHubJudgeFlags(path []string) []string {",
        "  return nil",
        "}",
        "func (c TeamHubCommand) hasJudgeFlags() bool { return len(c.JudgeFlags) > 0 }",
        "func TeamHubAllowedCommands(dir string) ([]TeamHubCommand, error) { return nil, nil }",
      ].join("\n"),
      "apps/teamhub/internal/reminder/runs_sanitize.go": [
        "package reminder",
        "func SanitizeTriggerPayloadSummary(raw string, extra ...string) string { return raw }",
        "func redactRunTextSecrets(raw string, extra ...string) string {",
        "  // runSecretGitHubTokenPattern",
        "  return raw",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/reminder/runs.go": [
        "package reminder",
        "func recordRoutineRunTx() error { return nil }",
        "func finalizeRoutineRunDeliveryTx() error { return nil }",
      ].join("\n"),
      "apps/teamhub/internal/app/handlers_reminders.go": [
        "package app",
        "func sanitizeRoutineRunModelFields(run reminder.RoutineRun) sanitizedRoutineRunFields {",
        "  return sanitizedRoutineRunFields{}",
        "}",
        "func publicRoutineRunModel(run reminder.RoutineRun) httpapi.RoutineRun {",
        "  return httpapi.RoutineRun{}",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/app/contract_server_agent_routines.go": [
        "package app",
        "func agentRoutineRunModel(run reminder.RoutineRun) teamhubagentapi.RoutineRun {",
        "  return teamhubagentapi.RoutineRun{}",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/reminder/cross_agent.go": [
        "package reminder",
        "func resolveSponsorSpecialistInTx() error { return nil }",
        "func prepareCrossAgentTargetDirectRoomWriteTx() error { return nil }",
        "func (s *Service) CreateForTargetAgent() error { return nil }",
        "func (s *Service) UpsertWatchPRForTargetAgent() error { return nil }",
      ].join("\n"),
      "apps/teamhub/internal/agentauth/action_policy.go": [
        "package agentauth",
        "var ActionPolicyTable = map[string]ActionPolicy{",
        '  "forget_memory": {',
        "    Tier: ActionTierA,",
        "    ReadOnlySweepAllowed: true,",
        "    TaskContextAllowed: true,",
        "    ExternalNonOwnerAllowed: true,",
        "    GeneralAgentAllowed: true,",
        "  },",
        '  "tidy_memory": {',
        "    Tier: ActionTierLegacy,",
        "    ReadOnlySweepAllowed: true,",
        "    TaskContextAllowed: true,",
        "    ExternalNonOwnerAllowed: true,",
        "    GeneralAgentAllowed: true,",
        "  },",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/agentruntimestate/memory_tidy.go": [
        "package agentruntimestate",
        "func (s *Service) ResolveMemoryTidyTarget() (MemoryTidyTarget, error) {",
        "  return MemoryTidyTarget{}, nil",
        "}",
      ].join("\n"),
    };

    withMockTree(regressed, (root) => {
      const res = checkAutomationPrecheckAndRunSanitizationBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(
        res.violations.some(
          (v) =>
            v.includes("isTeamHubPrecheckGuardedPath") &&
            v.includes('"routine"'),
        ),
      );
      assert.ok(
        res.violations.some((v) => v.includes("defaultTeamHubJudgeFlags")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("TeamHubAllowedCommands")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("SanitizeTriggerPayloadSummary")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("runSecretGitHubTokenPattern")),
      );
      assert.ok(res.violations.some((v) => v.includes("recordRoutineRunTx")));
      assert.ok(
        res.violations.some((v) => v.includes("publicRoutineRunModel")),
      );
      assert.ok(
        res.violations.some((v) => v.includes("resolveSponsorSpecialistInTx")),
      );
      assert.ok(res.violations.some((v) => v.includes("CreateForTargetAgent")));
      assert.ok(
        res.violations.some((v) =>
          v.includes('ActionPolicyTable["forget_memory"]'),
        ),
      );
      assert.ok(
        res.violations.some((v) =>
          v.includes('ActionPolicyTable["tidy_memory"]'),
        ),
      );
      assert.ok(
        res.violations.some((v) => v.includes("ResolveMemoryTidyTarget")),
      );
    });

    const hardenedCrossAgent = {
      "apps/computer/local-daemon/internal/permission/allowlist.go": [
        "package permission",
        "func isTeamHubPrecheckGuardedPath(path []string) bool {",
        '  switch path[0] { case "automation", "routine", "memory": return true; case "agent": return len(path) >= 2 && path[1] == "look-around" }',
        "  return false",
        "}",
        "func defaultTeamHubJudgeFlags(path []string) []string {",
        '  if isTeamHubPrecheckGuardedPath(path) { return []string{"--precheck"} }',
        "  return nil",
        "}",
        "func (c TeamHubCommand) hasJudgeFlags() bool { return len(effectiveTeamHubJudgeFlags(c.Path, c.JudgeFlags)) > 0 }",
        "func TeamHubAllowedCommands(dir string) ([]TeamHubCommand, error) {",
        "  _ = effectiveTeamHubJudgeFlags(nil, nil)",
        "  return nil, nil",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/reminder/runs_sanitize.go": [
        "package reminder",
        "func SanitizeTriggerPayloadSummary(raw string, extra ...string) string {",
        "  _ = redactRunPayloadValue(raw, extra...)",
        "  return fence.NeutralizeTags(redactRunTextSecrets(raw, extra...))",
        "}",
        "func redactRunTextSecrets(raw string, extra ...string) string {",
        '  s := strings.ReplaceAll(raw, "\\x00", "")',
        "  _ = []any{runSecretIngestPathPattern, runSecretWebhookSecPattern, runSecretWebhookIDPattern, runSecretBearerPattern, runSecretBasicPattern, runSecretAWSAKIAPattern, runSecretAWSTempPattern, runSecretGitHubTokenPattern, runSecretOpenAIKeyPattern, runSecretStripeKeyPattern, runSecretPEMPattern}",
        "  return s",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/reminder/runs.go": [
        "package reminder",
        "func recordRoutineRunTx() error {",
        '  _ = redactRunTextSecrets(""); _ = SanitizeTriggerPayloadSummary(""); return nil',
        "}",
        "func finalizeRoutineRunDeliveryTx() error {",
        '  _ = redactRunTextSecrets(""); return nil',
        "}",
      ].join("\n"),
      "apps/teamhub/internal/app/handlers_reminders.go": [
        "package app",
        "func sanitizeRoutineRunModelFields(run reminder.RoutineRun) sanitizedRoutineRunFields {",
        "  _ = reminder.SanitizeTriggerPayloadSummary(run.TriggerPayloadSummary)",
        "  return sanitizedRoutineRunFields{}",
        "}",
        "func publicRoutineRunModel(run reminder.RoutineRun) httpapi.RoutineRun {",
        "  _ = sanitizeRoutineRunModelFields(run); return httpapi.RoutineRun{}",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/app/contract_server_agent_routines.go": [
        "package app",
        "func agentRoutineRunModel(run reminder.RoutineRun) teamhubagentapi.RoutineRun {",
        "  _ = sanitizeRoutineRunModelFields(run); return teamhubagentapi.RoutineRun{}",
        "}",
      ].join("\n"),
      "apps/teamhub/internal/reminder/cross_agent.go": [
        "package reminder",
        "func validateCrossAgentContext(auth agentauth.Authorization, target string) (string, error) {",
        '  if auth.ExternalAttribution.ExternalNonOwner { return "", ErrForbidden }',
        "  return target, nil",
        "}",
        "func resolveSponsorSpecialistInTx() error {",
        "  _, _ = queries.IsActiveRoomMember(ctx, params)",
        '  if reg.AgentType != "general" || reg.CreatedByActorID != ownerActorID { return ErrForbidden }',
        "  return nil",
        "}",
        "func prepareCrossAgentTargetDirectRoomWriteTx() error {",
        "  _ = agentcredential.RevalidateInTx(ctx, tx, p)",
        "  return rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth)",
        "}",
        "func (s *Service) CreateForTargetAgent() error {",
        "  _ = agentcredential.RevalidateInTx(ctx, tx, p)",
        "  return rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth)",
        "}",
        "func (s *Service) UpsertWatchPRForTargetAgent() error {",
        "  _ = agentcredential.RevalidateInTx(ctx, tx, p)",
        "  return rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth)",
        "}",
        "func (s *Service) ListForTargetAgent() error { return rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth) }",
        "func (s *Service) GetForTargetAgent() error { return rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth) }",
      ].join("\n"),
      "apps/teamhub/internal/agentauth/action_policy.go": [
        "package agentauth",
        "var ActionPolicyTable = map[string]ActionPolicy{",
        '  "forget_memory": { Tier: ActionTierB, ReadOnlySweepAllowed: false, TaskContextAllowed: false, ExternalNonOwnerAllowed: false, GeneralAgentAllowed: false },',
        '  "tidy_memory": { Tier: ActionTierLegacy, ReadOnlySweepAllowed: false, TaskContextAllowed: false, ExternalNonOwnerAllowed: false, GeneralAgentAllowed: true },',
        "}",
      ].join("\n"),
      "apps/teamhub/internal/agentruntimestate/memory_tidy.go": [
        "package agentruntimestate",
        "func (s *Service) ResolveMemoryTidyTarget() (MemoryTidyTarget, error) {",
        '  if crossAgent && (reg.AgentType != "general" || reg.CreatedByActorID != ownerActorID) { return MemoryTidyTarget{}, ErrMemoryForbidden }',
        "  return MemoryTidyTarget{}, nil",
        "}",
      ].join("\n"),
    };

    withMockTree(hardenedCrossAgent, (root) => {
      const res = checkAutomationPrecheckAndRunSanitizationBoundary(root, {
        cross_agent_read_external_non_owner_legacy_gaps: [
          "GetForTargetAgent",
          "ListForTargetAgent",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 2);
      assert.deepEqual(res.measured.unprotectedCrossAgentReadFns, []);
    });

    const unhardenedReadCrossAgent = {
      ...hardenedCrossAgent,
      "apps/teamhub/internal/reminder/cross_agent.go": hardenedCrossAgent[
        "apps/teamhub/internal/reminder/cross_agent.go"
      ]
        .replace(
          '  if auth.ExternalAttribution.ExternalNonOwner { return "", ErrForbidden }\n',
          "",
        )
        .replace(
          "func (s *Service) ListForTargetAgent() error { return rejectCrossAgentExternalNonOwnerInTx(ctx, queries, auth) }",
          "func (s *Service) ListForTargetAgent() error { return nil }",
        ),
    };
    withMockTree(unhardenedReadCrossAgent, (root) => {
      const res = checkAutomationPrecheckAndRunSanitizationBoundary(root, {
        cross_agent_read_external_non_owner_legacy_gaps: [],
      });
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.includes("ListForTargetAgent")));
    });
  });

  test("Guard 27 catches unproxied new OpenAPI /v1/* prefixes, Node Services shadowing, and emits ratchet-down when #1293 is fixed", () => {
    const openapi = [
      "openapi: 3.1.0",
      "paths:",
      "  /v0/me:",
      "    get: {}",
      "  /api/v1/computers/{id}/herdr-core/status:",
      "    get: {}",
      "  /v1/voice-companion/voices:",
      "    get: {}",
      "  /v1/rooms/{roomId}/runs/{runId}/resume:",
      "    post: {}",
      "  /v1/tenants/{tenantId}/restart-resume-settings:",
      "    get: {}",
      "  /v1/new-feature/items:",
      "    get: {}",
      "  /hooks/v1/{hookId}:",
      "    post: {}",
      "components:",
      "  schemas: {}",
    ].join("\n");

    const regressedStatic = [
      "const reservedPathPrefixes = [",
      '  "/v0",',
      '  "/api/v1",',
      '  "/v1/voice-companion",',
      '  // "/v1/new-feature",',
      "];",
      "export function serviceProxyRoutes(environment) {",
      "  const agentService = environment.TEAMHUB_NODE_SERVICES_URL;",
      "  return {",
      '    "/v0": environment.TEAMHUB_BASE_URL,',
      '    "/api/v1": environment.TEAMHUB_BASE_URL,',
      '    "/v1": environment.TEAMHUB_BASE_URL,',
      '    "/v1/voice-companion": environment.TEAMHUB_BASE_URL,',
      '    "/v1/runner-gateway": environment.TEAMHUB_BASE_URL,',
      '    "/v1/local-mcp-relay": agentService,',
      '    "/v1/context-content": agentService,',
      "  };",
      "}",
    ].join("\n");

    const regressedVite = [
      "export function resolveDevelopmentProxy(teamHubBaseUrl: string, documentRuntimeUrl: string, agentServiceUrl: string): Record<string, ProxyOptions> {",
      "  return {",
      '    "/v0": { target: teamHubBaseUrl },',
      '    "/api/v1": { target: teamHubBaseUrl },',
      '    "/v1/voice-companion": { target: teamHubBaseUrl },',
      '    "/v1/runner-gateway": { target: agentServiceUrl },',
      '    "/v1/local-mcp-relay": { target: agentServiceUrl },',
      '    "/v1/context-content": { target: agentServiceUrl },',
      "  };",
      "}",
    ].join("\n");

    const legacyBaseline = {
      web_proxy_openapi_prefix_legacy_gaps: [
        "static-host-proxy:/v1/rooms",
        "static-host-proxy:/v1/tenants",
        "static-host-reserved:/v1/rooms",
        "static-host-reserved:/v1/tenants",
        "vite-proxy:/v1/rooms",
        "vite-proxy:/v1/tenants",
      ],
    };

    withMockTree(
      {
        "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml": openapi,
        "apps/web/static-host.mjs": regressedStatic,
        "apps/web/vite.config.ts": regressedVite,
      },
      (root) => {
        const res = checkWebProxyOpenApiPrefixParity(root, legacyBaseline);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes('must not map bare "/v1"')),
        );
        assert.ok(
          res.violations.some((v) => v.includes('"/v1/runner-gateway"')),
        );
        assert.ok(
          res.violations.some(
            (v) =>
              v.includes('"/v1/new-feature"') &&
              v.includes("static-host-reserved"),
          ),
        );
        assert.ok(
          res.violations.some(
            (v) =>
              v.includes('"/v1/new-feature"') &&
              v.includes("static-host-proxy"),
          ),
        );
        assert.ok(
          res.violations.some(
            (v) => v.includes('"/v1/new-feature"') && v.includes("vite-proxy"),
          ),
        );
      },
    );

    const fixedOpenapi = openapi
      .replace("  /v1/new-feature/items:\n    get: {}\n", "")
      .replace("  /hooks/v1/{hookId}:\n    post: {}\n", "");
    const fixedStatic = [
      "const reservedPathPrefixes = [",
      '  "/v0",',
      '  "/api/v1",',
      '  "/v1/voice-companion",',
      '  "/v1/rooms",',
      '  "/v1/tenants",',
      "];",
      "export function serviceProxyRoutes(environment) {",
      "  const agentService = environment.TEAMHUB_NODE_SERVICES_URL;",
      "  return {",
      '    "/v0": environment.TEAMHUB_BASE_URL,',
      '    "/api/v1": environment.TEAMHUB_BASE_URL,',
      '    "/v1/voice-companion": environment.TEAMHUB_BASE_URL,',
      '    "/v1/rooms": environment.TEAMHUB_BASE_URL,',
      '    "/v1/tenants": environment.TEAMHUB_BASE_URL,',
      '    "/v1/runner-gateway": agentService,',
      '    "/v1/local-mcp-relay": agentService,',
      '    "/v1/context-content": agentService,',
      "  };",
      "}",
    ].join("\n");
    const fixedVite = [
      "export function resolveDevelopmentProxy(teamHubBaseUrl: string, documentRuntimeUrl: string, agentServiceUrl: string): Record<string, ProxyOptions> {",
      "  return {",
      '    "/v0": { target: teamHubBaseUrl },',
      '    "/api/v1": { target: teamHubBaseUrl },',
      '    "/v1/voice-companion": { target: teamHubBaseUrl },',
      '    "/v1/rooms": { target: teamHubBaseUrl },',
      '    "/v1/tenants": { target: teamHubBaseUrl },',
      '    "/v1/runner-gateway": { target: agentServiceUrl },',
      '    "/v1/local-mcp-relay": { target: agentServiceUrl },',
      '    "/v1/context-content": { target: agentServiceUrl },',
      "  };",
      "}",
    ].join("\n");

    withMockTree(
      {
        "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml":
          fixedOpenapi,
        "apps/web/static-host.mjs": fixedStatic,
        "apps/web/vite.config.ts": fixedVite,
      },
      (root) => {
        const res = checkWebProxyOpenApiPrefixParity(root, legacyBaseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.ratchetDownCandidates.length, 6);
        assert.deepEqual(res.measured.missingGaps, []);
      },
    );

    // #1315 proof: catches OpenAPI /<segment>/v1 (/hooks/v1, /channels/v1) and
    // Go-mounted /v1/enterprise routes outside OpenAPI when missing from web proxies.
    const openapi1315 = [
      "openapi: 3.1.0",
      "paths:",
      "  /v0/session:",
      "    get: {}",
      "  /api/v1/terminal/attach:",
      "    get: {}",
      "  /hooks/v1/{hookId}:",
      "    post: {}",
      "  /channels/v1/{provider}/{relayRouteId}:",
      "    post: {}",
      "  /v1/voice-companion/status:",
      "    get: {}",
      "components: {}",
    ].join("\n");
    const enterpriseGo = [
      "package app",
      "func (a *App) registerEnterpriseAuxiliaryRoutes(engine *gin.Engine) {",
      '  engine.GET("/v1/enterprise/inference/v1/models", a.enterpriseInferenceModels)',
      '  engine.POST("/v1/enterprise/inference/v1/chat/completions", a.enterpriseInferenceChatCompletions)',
      "}",
    ].join("\n");
    withMockTree(
      {
        "contracts/openapi/teamhub-public/teamhub-api.openapi.yaml":
          openapi1315,
        "apps/teamhub/internal/app/feature_enterprise.go": enterpriseGo,
        "apps/web/static-host.mjs": fixedStatic,
        "apps/web/vite.config.ts": fixedVite,
      },
      (root) => {
        const res = checkWebProxyOpenApiPrefixParity(root, {
          web_proxy_openapi_prefix_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        for (const prefix of ["/hooks/v1", "/channels/v1", "/v1/enterprise"]) {
          assert.ok(
            res.violations.some(
              (v) =>
                v.includes(`"${prefix}"`) && v.includes("static-host-reserved"),
            ),
            `missing static-host-reserved violation for ${prefix}`,
          );
          assert.ok(
            res.violations.some(
              (v) =>
                v.includes(`"${prefix}"`) && v.includes("static-host-proxy"),
            ),
            `missing static-host-proxy violation for ${prefix}`,
          );
          assert.ok(
            res.violations.some(
              (v) => v.includes(`"${prefix}"`) && v.includes("vite-proxy"),
            ),
            `missing vite-proxy violation for ${prefix}`,
          );
        }
      },
    );
  });
});
