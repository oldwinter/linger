import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkAutomationRunSecretRedactionCompleteness,
  checkDaemonLineageReaperSafetyInvariants,
  checkEnterpriseRegexCrossStackParity,
} from "./wave2-parity-redaction-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "wave2-parity-redaction-ratchet.mjs");
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-parity-guard-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeEnterpriseRegexFixtures(overrides = {}) {
  return {
    "apps/teamhub/internal/enterprise/policy/types.go": `package policy
const (
  MaxOrgRegexRules = 100
  MaxRegexPatternLen = 256
  MaxCompiledNFAInsts = 4096
)
`,
    "apps/teamhub/internal/enterprise/policy/regex.go": `package policy
import "strings"
func checkSyntaxBounds() {
  const maxRepeatBound = 100
  _ = maxRepeatBound
}
func isValidCategoryName(cat string) bool {
  if len(cat) == 0 || len(cat) > 64 { return false }
  if cat[0] < 'A' || cat[0] > 'Z' { return false }
  return true
}
func ValidateRegexRule(pattern string) bool {
  return !strings.Contains(pattern, "\\x00")
}
`,
    "apps/teamhub/internal/enterprise/policy/merge.go": `package policy
func ValidateOrgPolicy() error { return nil }
`,
    "apps/computer/local-daemon/internal/privacy/org_regex.go": `package privacy
const (
  MaxOrgRegexRules = 100
  MaxOrgRegexPatternLen = 256
  MaxOrgRegexNFAInsts = 4096
  MaxOrgRegexRepeatBound = 100
)
func isValidOrgCategory(cat string) bool {
  s := string(cat)
  if len(s) == 0 || len(s) > 64 { return false }
  if s[0] < 'A' || s[0] > 'Z' { return false }
  return true
}
`,
    ...overrides,
  };
}

function makeAutomationRedactionFixtures(overrides = {}) {
  return {
    "apps/teamhub/internal/reminder/runs_sanitize.go": `package reminder
import "regexp"
var (
  runSecretPEMPattern = regexp.MustCompile(\`(?is)-----begin [a-z0-9 -]*private key(?: block)?-----[\\s\\S]*?(?:-----end [a-z0-9 -]*private key(?: block)?-----|$)\`)
)
func truncateRunText(raw string, limit int) string { return raw }
func redactRunTextSecrets(raw string) string { return runSecretPEMPattern.ReplaceAllString(raw, "[REDACTED]") }
`,
    "apps/teamhub/internal/reminder/once_wait.go": `package reminder
func formatFireDetail(detail string) string {
  return redactRunTextSecrets(detail)
}
`,
    "apps/teamhub/internal/reminder/scheduler.go": `package reminder
func fire() {
  _ = "skipped_precheck"
}
`,
    "apps/teamhub/internal/reminder/precheck_runner.go": `package reminder
func formatPrecheckDetail(prefix string, raw []byte, truncated bool) string { return prefix }
func sanitizePrecheckDetail(raw []byte, truncated bool) string { return string(raw) }
`,
    "apps/teamhub/internal/reminder/runs.go": `package reminder
func recordRoutineRunTx() {
  _ = InsertRoutineRunParams{
    Summary: truncateRunText(redactRunTextSecrets(in.Summary), maxRunSummaryRunes),
    ErrorMessage: truncateRunText(redactRunTextSecrets(in.ErrorMessage), maxRunErrorRunes),
  }
}
`,
    "apps/teamhub/internal/agentruntimestate/run_session.go": `package agentruntimestate
func TruncateRoutineRunText(raw string, maxRunes int) string { return raw }
func completeRoutineRunsForTerminalLocalRunTx() error {
  summary := TruncateRoutineRunText(RedactAgentText(payload.Summary), MaxRoutineRunTextRunes)
  _ = summary
  return nil
}
`,
    "apps/teamhub/internal/app/handlers_reminders.go": `package app
func sanitizeRoutineRunModelFields(run RoutineRun) sanitizedRoutineRunFields {
  var fields sanitizedRoutineRunFields
  return fields
}
`,
    ...overrides,
  };
}

function makeLineageFixtures(overrides = {}) {
  return {
    "apps/computer/local-daemon/internal/process/lineage.go": `package process
import ("path/filepath"; "strings")
func InjectLineageEnv(env map[string]string) map[string]string {
  out := map[string]string{
    EnvManaged: "1",
    EnvDaemonInstance: "inst",
    EnvDaemonPID: "123",
    EnvOperationID: "op_1",
  }
  return out
}
func isDaemonExecutableName(value string) bool {
  base := strings.ToLower(filepath.Base(value))
  return base == "linger-computer" || base == "linger-computer-" || base == "linger-computer-daemon"
}
func isManagedWorktreePath(candidate, root string) bool {
  rel, err := filepath.Rel(root, candidate)
  if err != nil || rel == ".." { return false }
  return hasWorkitemWtSegment(rel)
}
`,
    "apps/computer/local-daemon/internal/process/lineage_unix.go": `package process
func reapStaleOrphansPlatform() ReapReport {
  otherLiveDaemons := map[int]bool{}
  if p.isDaemonBinary() || ancestors[p.PID] || isProcessAliveInHost(ownerPID, byPID) { _ = otherLiveDaemons }
  return ReapReport{}
}
func signalVerifiedTargets() int {
  if pgid == ownPGID || m.isDaemonBinary() || !verifyProcessIdentity(m.PID, t.StartToken) { return 0 }
  return 1
}
`,
    "apps/computer/local-daemon/internal/process/lineage_darwin.go": `package process
func snapshotLineageProcesses() ([]lineageProcessInfo, error) {
  var info lineageProcessInfo
  info.CWD = darwinProcessCWD(pid)
  return []lineageProcessInfo{info}, nil
}
func verifyProcessIdentity(pid int, expectedStartToken string) bool {
  if pid <= 1 || expectedStartToken == "" { return false }
  return token == expectedStartToken
}
`,
    "apps/computer/local-daemon/internal/process/lineage_linux.go": `package process
func verifyProcessIdentity(pid int, expectedStartToken string) bool {
  if pid <= 1 || expectedStartToken == "" { return false }
  return startToken == expectedStartToken
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Wave 2 parity, redaction, and lineage ratchets", () => {
  test("Guard 28: TeamHub <-> Local-Daemon enterprise regex limits and #1301 baseline pass on live repo", () => {
    const res = checkEnterpriseRegexCrossStackParity(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.limits.MaxOrgRegexRules.teamhub, 100);
    assert.equal(res.measured.limits.MaxOrgRegexRules.daemon, 100);
    assert.equal(res.measured.limits.MaxRegexPatternLen.teamhub, 256);
    assert.equal(res.measured.limits.MaxRegexPatternLen.daemon, 256);
    assert.equal(res.measured.limits.CategoryMaxLen.teamhub, 64);
    assert.equal(res.measured.limits.CategoryMaxLen.daemon, 64);
    assert.deepEqual(res.measured.observedGaps, []);
  });

  test("Guard 29: Automation run secret redaction completeness passes with zero #1299 gaps on live repo", () => {
    const res = checkAutomationRunSecretRedactionCompleteness(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.equal(res.measured.pemCoverage.coversFull, true);
    assert.equal(res.measured.pemCoverage.coversTruncated, true);
    assert.deepEqual(res.measured.observedGaps, []);
  });

  test("Guard 30: Local-Daemon cross-PGID lineage reaper safety invariants pass with zero #1302 debt", () => {
    const res = checkDaemonLineageReaperSafetyInvariants(
      REPO_ROOT,
      LIVE_BASELINE,
    );
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.measured.observedGaps, []);
  });

  test("standalone CLI exits 0 with 3 checks on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 3);
  });
});

describe("evolution/guards synthetic Wave 2 parity, redaction, and lineage proofs", () => {
  test("Guard 28 catches cross-stack limit drift and Daemon category weakening (#1301)", () => {
    withTempRepo(
      makeEnterpriseRegexFixtures({
        "apps/teamhub/internal/enterprise/policy/types.go": `package policy
const (
  MaxOrgRegexRules = 200
  MaxRegexPatternLen = 512
  MaxCompiledNFAInsts = 4096
)
`,
        "apps/computer/local-daemon/internal/privacy/org_regex.go": `package privacy
const (
  MaxOrgRegexRules = 100
  MaxOrgRegexPatternLen = 256
  MaxOrgRegexNFAInsts = 4096
  MaxOrgRegexRepeatBound = 100
)
func isValidOrgCategory(cat string) bool {
  if len(cat) == 0 || len(cat) > 32 { return false }
  return true
}
`,
      }),
      (dir) => {
        const res = checkEnterpriseRegexCrossStackParity(dir, {
          enterprise_regex_parity_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("MaxOrgRegexRules")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("MaxRegexPatternLen")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("Category max-length")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("isValidOrgCategory")),
          res.violations.join("\n"),
        );
      },
    );
  });

  test("Guard 28 emits ratchetDownCandidates for #1301 regex-based category + handler NUL fixes without false positives", () => {
    withTempRepo(
      makeEnterpriseRegexFixtures({
        "apps/teamhub/internal/enterprise/policy/regex.go": `package policy
import "regexp"
var validCategoryRe = regexp.MustCompile(\`^[A-Z][A-Z0-9_-]{0,63}$\`)
func checkSyntaxBounds() { const maxRepeatBound = 100; _ = maxRepeatBound }
func isValidCategoryName(cat string) bool { return validCategoryRe.MatchString(cat) }
`,
        "apps/teamhub/internal/app/handlers_enterprise_policy.go": `package app
import "strings"
func validatePolicyInput(s string) bool { return strings.IndexByte(s, 0) < 0 }
`,
      }),
      (dir) => {
        const res = checkEnterpriseRegexCrossStackParity(dir, {
          enterprise_regex_parity_legacy_gaps: [
            "teamhub:category-leading-upper",
            "teamhub:policy-nul-byte-guard",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.measured.limits.CategoryMaxLen.teamhub, 64);
        assert.equal(res.ratchetDownCandidates.length, 2);
      },
    );
  });

  test("Guard 29 catches header-only PEM regex and unredacted fire/error/terminal summary sinks (#1299)", () => {
    withTempRepo(
      makeAutomationRedactionFixtures({
        "apps/teamhub/internal/reminder/runs_sanitize.go": `package reminder
import "regexp"
var runSecretPEMPattern = regexp.MustCompile(\`(?i)-----begin [a-z0-9 -]*private key(?: block)?-----\`)
func truncateRunText(raw string, limit int) string { return raw }
func redactRunTextSecrets(raw string) string { return runSecretPEMPattern.ReplaceAllString(raw, "[REDACTED]") }
`,
        "apps/teamhub/internal/reminder/once_wait.go": `package reminder
func formatFireDetail(detail string) string { return detail }
`,
        "apps/teamhub/internal/reminder/runs.go": `package reminder
func recordRoutineRunTx() {
  _ = InsertRoutineRunParams{
    Summary: truncateRunText(redactRunTextSecrets(in.Summary), maxRunSummaryRunes),
    ErrorMessage: truncateRunText(in.ErrorMessage, maxRunErrorRunes),
  }
}
`,
        "apps/teamhub/internal/agentruntimestate/run_session.go": `package agentruntimestate
func TruncateRoutineRunText(raw string, maxRunes int) string { return raw }
func completeRoutineRunsForTerminalLocalRunTx() error {
  summary := TruncateRoutineRunText(payload.Summary, MaxRoutineRunTextRunes)
  _ = summary
  return nil
}
`,
      }),
      (dir) => {
        const res = checkAutomationRunSecretRedactionCompleteness(dir, {
          automation_run_redaction_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.equal(res.violations.length, 5, res.violations.join("\n"));
      },
    );
  });

  test("Guard 29 emits all 5 ratchetDownCandidates on full #1299 fix and avoids false positives on partial PEM fix", () => {
    withTempRepo(makeAutomationRedactionFixtures(), (dir) => {
      const res = checkAutomationRunSecretRedactionCompleteness(dir, {
        automation_run_redaction_legacy_gaps: [
          "pem-multiline-body",
          "pem-truncated-body",
          "reminder-last-fire-detail",
          "reminder-run-error-message",
          "terminal-local-run-summary",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 5);
    });

    // Partial fix: full BEGIN..END PEM redacted via (?is)...*? without EOF branch.
    // Must NOT false-positive while truncated gap remains in baseline.
    withTempRepo(
      makeAutomationRedactionFixtures({
        "apps/teamhub/internal/reminder/runs_sanitize.go": `package reminder
import "regexp"
var runSecretPEMPattern = regexp.MustCompile(\`(?is)-----begin [a-z0-9 -]*private key(?: block)?-----.*?-----end [a-z0-9 -]*private key(?: block)?-----\`)
func truncateRunText(raw string, limit int) string { return raw }
func redactRunTextSecrets(raw string) string { return runSecretPEMPattern.ReplaceAllString(raw, "[REDACTED]") }
`,
      }),
      (dir) => {
        const res = checkAutomationRunSecretRedactionCompleteness(dir, {
          automation_run_redaction_legacy_gaps: [
            "pem-multiline-body",
            "pem-truncated-body",
            "reminder-last-fire-detail",
            "reminder-run-error-message",
            "terminal-local-run-summary",
          ],
        });
        assert.equal(res.ok, true, res.violations.join("\n"));
        assert.equal(res.measured.pemCoverage.coversFull, true);
        assert.equal(res.measured.pemCoverage.coversTruncated, false);
        assert.equal(res.ratchetDownCandidates.length, 4);
      },
    );
  });

  test("Guard 29 compiles Go RE2 (?P<name>...) PEM regexes and fails closed on uncompilable patterns (#1363)", () => {
    // PoC 1: Go RE2 named capture group (?P<hdr>...) without EOF branch must compile and catch truncated PEM leak.
    withTempRepo(
      makeAutomationRedactionFixtures({
        "apps/teamhub/internal/reminder/runs_sanitize.go": `package reminder
import "regexp"
var runSecretPEMPattern = regexp.MustCompile(\`(?is)(?P<hdr>-----begin [a-z0-9 -]*private key(?: block)?-----)[\\s\\S]*?-----end [a-z0-9 -]*private key(?: block)?-----\`)
func truncateRunText(raw string, limit int) string { return raw }
func redactRunTextSecrets(raw string) string { return runSecretPEMPattern.ReplaceAllString(raw, "[REDACTED]") }
`,
      }),
      (dir) => {
        const res = checkAutomationRunSecretRedactionCompleteness(dir, {
          automation_run_redaction_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.equal(res.measured.pemCoverage.uncompilablePatternCount, 0);
        assert.equal(res.measured.pemCoverage.coversFull, true);
        assert.equal(res.measured.pemCoverage.coversTruncated, false);
        assert.deepEqual(res.measured.observedGaps, ["pem-truncated-body"]);
      },
    );

    // PoC 2: Uncompilable Go RE2 pattern (e.g. (?U) or POSIX class) must fail closed, never pass via substring hints.
    withTempRepo(
      makeAutomationRedactionFixtures({
        "apps/teamhub/internal/reminder/runs_sanitize.go": `package reminder
import "regexp"
var runSecretPEMPattern = regexp.MustCompile(\`(?isU)-----begin [[:alpha:]]+ private key-----[\\s\\S]*?-----end private key-----\`)
func truncateRunText(raw string, limit int) string { return raw }
func redactRunTextSecrets(raw string) string { return runSecretPEMPattern.ReplaceAllString(raw, "[REDACTED]") }
`,
      }),
      (dir) => {
        const res = checkAutomationRunSecretRedactionCompleteness(dir, {
          automation_run_redaction_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.equal(res.measured.pemCoverage.uncompilablePatternCount, 1);
        assert.equal(res.measured.pemCoverage.coversFull, false);
        assert.equal(res.measured.pemCoverage.coversTruncated, false);
        assert.deepEqual(res.measured.observedGaps, [
          "pem-multiline-body",
          "pem-truncated-body",
        ]);
      },
    );
  });

  test("Guard 30 catches missing anti-PID-reuse / L1 daemon preservation and ratchets down #1302 fixes", () => {
    withTempRepo(
      makeLineageFixtures({
        "apps/computer/local-daemon/internal/process/lineage_unix.go": `package process
func reapStaleOrphansPlatform() ReapReport { return ReapReport{} }
func signalVerifiedTargets() int { return 1 }
`,
        "apps/computer/local-daemon/internal/process/lineage_darwin.go": `package process
func snapshotLineageProcesses() ([]lineageProcessInfo, error) { return nil, nil }
func verifyProcessIdentity(pid int, expectedStartToken string) bool { return true }
`,
      }),
      (dir) => {
        const res = checkDaemonLineageReaperSafetyInvariants(dir, {
          daemon_lineage_reaper_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("reapStaleOrphansPlatform")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("signalVerifiedTargets")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("verifyProcessIdentity (darwin)"),
          ),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("info.CWD")),
          res.violations.join("\n"),
        );
      },
    );

    withTempRepo(makeLineageFixtures(), (dir) => {
      const res = checkDaemonLineageReaperSafetyInvariants(dir, {
        daemon_lineage_reaper_legacy_gaps: [
          "daemon-comm-truncation",
          "darwin-lineage-cwd",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 2);
    });
  });
});
