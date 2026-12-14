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

  test("wave2-automation-privacy-ratchet CLI exits 0 with 2 passing guards", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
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
      assert.ok(
        res.violations.some((v) =>
          v.includes("buildDaemonPrivacyPolicyPayload"),
        ),
      );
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
  });
});
