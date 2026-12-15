import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkAutoReviewAndOutboundGuardSecurityBoundary as checkGuard46,
  checkOpenKitchenAirgapAndTeachTaskIsolationBoundary as checkGuard47,
} from "./wave4-autoreview-airgap-teachtask-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave4-autoreview-airgap-teachtask-ratchet.mjs",
);
const LIVE_BASELINE = JSON.parse(
  fs.readFileSync(path.join(GUARD_DIR, "ratchet-baselines.json"), "utf8"),
);

const REVIEWER_REL =
  "apps/computer/local-daemon/internal/permission/reviewer.go";
const GATE_REL = "apps/computer/local-daemon/internal/autoreview/gate.go";
const LOCAL_MODEL_REL =
  "apps/computer/local-daemon/internal/autoreview/local_model.go";
const DAEMON_BREAKER_REL =
  "apps/computer/local-daemon/internal/autoreview/circuit_breaker.go";
const TEAMHUB_BREAKER_REL = "apps/teamhub/internal/outboundguard/breaker.go";
const PERM_REVIEW_AUTO_REL =
  "apps/teamhub/internal/permissionreview/autoreview_lingerx.go";
const CONNECTOR_AUTONOMY_REL =
  "apps/teamhub/internal/agentconnectedapps/autonomy_lingerx.go";

const OPEN_KITCHEN_CDP_REL =
  "apps/computer/local-daemon/internal/linger/localtools/open_kitchen_cdp.go";
const OPEN_KITCHEN_REL =
  "apps/computer/local-daemon/internal/linger/localtools/open_kitchen.go";
const DOM_HOOK_REL = "apps/desktop/src/main/teach-task/browser-dom-hook.ts";
const CONTROLLER_REL = "apps/desktop/src/main/teach-task/controller.ts";
const SKILL_GEN_REL =
  "apps/web/src/features/teach-task/skill-draft-generator.ts";
const DRY_RUN_REL = "apps/web/src/features/teach-task/dry-run-service.ts";

function runInWave4Sandbox(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w4-p0-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeCleanGuard46Fixtures(overrides = {}) {
  return {
    [REVIEWER_REL]: `package permission
func (rv *Reviewer) Review(ctx context.Context, req Request) Verdict {
	switch request.Action.Tool {
	case "Bash":
		return Verdict{Decision: Ask}
	}
	return Verdict{Decision: Ask}
}
`,
    [GATE_REL]: `package autoreview
func (gt *Gate) Evaluate(ctx context.Context, req EvalRequest) Verdict {
	if reviewer != nil && cfg.LocalModel.PreferLocalModel {
		switch modelVerdict.Decision {
		case DecisionAsk:
			verdict.Decision = DecisionAsk
			return finalize(verdict)
		case DecisionAllow:
			if modelVerdict.RiskTier == RiskHigh || modelVerdict.RiskTier == RiskIrreversible || class.RiskTier == RiskHigh || class.RiskTier == RiskIrreversible {
				verdict.Decision = DecisionAsk
				return finalize(verdict)
			}
			verdict.Decision = DecisionAllow
			return finalize(verdict)
		}
	}
	if lock.RequireLocalModel {
		verdict.Decision = DecisionAsk
		return finalize(verdict)
	}
	return finalize(verdict)
}
`,
    [LOCAL_MODEL_REL]: `package autoreview
func NewLocalModelReviewer(res LocalModelResolver) *LocalModelReviewer {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	return &LocalModelReviewer{HTTPClient: &http.Client{Transport: transport}, Resolver: res}
}
`,
    [DAEMON_BREAKER_REL]: `package autoreview
func normalizeCircuitBreakerConfig(c CircuitBreakerConfig) CircuitBreakerConfig {
	if c.MaxCooldownSeconds > 86400 { c.MaxCooldownSeconds = 86400 }
	return c
}
func (b *OutboundCircuitBreaker) tripLocked(bk *targetBucket, r BreakerTripReason, at time.Time, ra time.Duration) {}
`,
    [TEAMHUB_BREAKER_REL]: `package outboundguard
func normalizeConfig(c Config) Config {
	if c.MaxCooldownSeconds > 86400 { c.MaxCooldownSeconds = 86400 }
	return c
}
func (sv *Service) Reset(tid, tgt string) int { return 0 }
func (sv *Service) ActiveAlerts(tid string) []Alert { return nil }
func (sv *Service) TargetStates(tid string) []TargetState { return nil }
func tripBucket(bk *bucket, c Config, r TripReason, at time.Time, ra time.Duration) {}
`,
    [PERM_REVIEW_AUTO_REL]: `package permissionreview
func classifyServerActionAutonomy(act Action, ev Evidence, _ *AutoReviewHint) (string, string, string) {
	switch surface {
	case "shell":
		if strings.ContainsAny(act.Command, "|;&") {
			return "shell.compound_command", "high", ""
		}
		return "shell.cmd.go.test", "medium", ""
	}
	return "tool." + act.Tool, "medium", ""
}
`,
    [CONNECTOR_AUTONOMY_REL]: `package agentconnectedapps
func (sv *Service) attachConnectorAutonomy(ctx context.Context, conn externalsource.AgentToolConnection, act confirmationAction, card *typedcard.ConnectorWriteView) {
	locked, _ := sv.enterpriseLock(ctx, tenantID, category)
	switch {
	case strings.Contains(slugLower, "refund") || strings.Contains(slugLower, "transfer"):
		boundary = "payment_spend"
		riskTier = "irreversible"
	case strings.Contains(slugLower, "grant") || strings.Contains(slugLower, "drop") || strings.Contains(slugLower, "publish"):
		boundary = "security_policy_mutation"
		riskTier = "irreversible"
	}
	card.Autonomy = &typedcard.ActionAutonomyView{EnterpriseLocked: locked}
}
`,
    ...overrides,
  };
}

function makeCleanGuard47Fixtures(overrides = {}) {
  return {
    [OPEN_KITCHEN_CDP_REL]: `package localtools
func isLoopbackOrLocalBrowserURL(u string) bool {
	if scheme == "about" { return true }
	return host == "localhost" || host == "127.0.0.1"
}
`,
    [OPEN_KITCHEN_REL]: `package localtools
func (hb *openKitchenHub) handleAirgapChanged(enabled bool) {
	if enabled {
		for _, rec := range hb.sessions {
			if isActiveOpenKitchenState(rec.state) && !isLoopbackOrLocalBrowserURL(rec.displayURL) {
				rec.state = OpenKitchenStateAirgapBlocked
				toCancel = append(toCancel, rec.op)
			}
		}
		for _, op := range toCancel {
			op.stopNativeBrowser()
		}
	}
}
func (op *operation) checkBrowserAirgap(tool string, raw json.RawMessage) error {
	if targetURL == "" { return ErrBrowserAirgapBlocked }
	if isLoopbackOrLocalBrowserURL(targetURL) { return nil }
	return ErrBrowserAirgapBlocked
}
`,
    [DOM_HOOK_REL]: `export function buildBrowserDomObserverScript(tok: string): string {
  return "(() => { const installed = true; return installed; })()";
}
`,
    [CONTROLLER_REL]: `export class TeachTaskController {
  async #tryAttachPreview(id?: string): Promise<boolean> {
    await contents.executeJavaScriptInIsolatedWorld(42, [{ code: buildBrowserDomObserverScript(nonce) }]);
    return true;
  }
}
`,
    [SKILL_GEN_REL]: `export function serializeDraftToSkillMarkdown(draft: SkillDraft, t: Translator): string {
  const safeTitle = neutralizeFenceTags(draft.title);
  return safeTitle;
}
`,
    [DRY_RUN_REL]: `export async function executeSafeSampleDryRun(inp: DryRunInput) {
  const markdown = serializeDraftToSkillMarkdown(inp.draft, inp.t);
  const prompt = wrapUntrustedData("skill_draft", markdown);
  return { prompt };
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Guards 46-47 (Wave 4 P0 boundaries)", () => {
  test("Guard 46: autoreview-and-outbound-guard-security-boundary passes within monotonic #1510/#1511/#1512 baseline", () => {
    const res = checkGuard46(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.autoreview_and_outbound_guard_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 46 gap: ${gap}`);
    }
  });

  test("Guard 47: openkitchen-airgap-and-teachtask-isolation-boundary passes within monotonic #1514/#1517 baseline", () => {
    const res = checkGuard47(REPO_ROOT, LIVE_BASELINE);
    assert.equal(res.ok, true, res.violations.join("\n"));
    const allowed = new Set(
      LIVE_BASELINE.openkitchen_airgap_and_teachtask_legacy_gaps ?? [],
    );
    for (const gap of res.measured.observedGaps) {
      assert.ok(allowed.has(gap), `Unexpected Guard 47 gap: ${gap}`);
    }
  });

  test("standalone CLI exits 0 with 2 checks on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
  });
});

describe("evolution/guards synthetic Guards 46-47 regression proofs", () => {
  test("Guard 46 catches all 5 #1510/#1511/#1512 bypasses (including inverted RequireLocalModel and dead verbs) and ratchets down cleanly", () => {
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [REVIEWER_REL]: `package permission
func (rv *Reviewer) Review(ctx context.Context, req Request) Verdict {
	if hasAutoReview && autoReviewOutcome.Decision == AutoReviewAllow && autoReviewOutcome.ExplicitAllow {
		return Verdict{Decision: Allow}
	}
	switch request.Action.Tool {
	case "Bash":
		return Verdict{Decision: Ask}
	}
	return Verdict{Decision: Ask}
}
`,
        [GATE_REL]: `package autoreview
func (gt *Gate) Evaluate(ctx context.Context, req EvalRequest) Verdict {
	if reviewer != nil && cfg.LocalModel.PreferLocalModel {
		switch modelVerdict.Decision {
		case DecisionAsk:
			if autonomyState.AutoAllowed { verdict.Decision = DecisionAllow; return finalize(verdict) }
			verdict.Decision = DecisionAsk
			return finalize(verdict)
		case DecisionAllow:
			verdict.Decision = DecisionAllow
			return finalize(verdict)
		}
	}
	if !lock.RequireLocalModel { verdict.Decision = DecisionAsk; return finalize(verdict) }
	return finalize(verdict)
}
`,
        [TEAMHUB_BREAKER_REL]: `package outboundguard
func normalizeConfig(c Config) Config { return c }
func (sv *Service) Reset(tid, tgt string) int { keys = append(keys, "_global"); return len(keys) }
func (sv *Service) ActiveAlerts(tid string) []Alert { return nil }
func (sv *Service) TargetStates(tid string) []TargetState { return nil }
func tripBucket(bk *bucket, c Config, r TripReason, at time.Time, ra time.Duration) {}
`,
        [PERM_REVIEW_AUTO_REL]: `package permissionreview
func classifyServerActionAutonomy(act Action, ev Evidence, hint *AutoReviewHint) (string, string, string) {
	if hint != nil {
		category = strings.TrimSpace(hint.ActionCategory)
		riskTier = strings.TrimSpace(hint.RiskTier)
	}
	return category, riskTier, ""
}
`,
        [CONNECTOR_AUTONOMY_REL]: `package agentconnectedapps
func (sv *Service) attachConnectorAutonomy(ctx context.Context, conn externalsource.AgentToolConnection, act confirmationAction, card *typedcard.ConnectorWriteView) {
	_ = "refund transfer grant drop publish"
	card.Autonomy = &typedcard.ActionAutonomyView{EnterpriseLocked: false}
}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, {
          autoreview_and_outbound_guard_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "autoreview-daemon:model-verdict-and-local-proxy-hardening",
          "autoreview-daemon:no-pre-switch-explicit-allow-bypass",
          "connector-autonomy:enterprise-lock-and-irreversible-verbs",
          "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap",
          "permissionreview:no-untrusted-client-hint-override",
        ]);
      },
    );

    runInWave4Sandbox(makeCleanGuard46Fixtures(), (dir) => {
      const res = checkGuard46(dir, {
        autoreview_and_outbound_guard_legacy_gaps: [
          "autoreview-daemon:model-verdict-and-local-proxy-hardening",
          "autoreview-daemon:no-pre-switch-explicit-allow-bypass",
          "connector-autonomy:enterprise-lock-and-irreversible-verbs",
          "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap",
          "permissionreview:no-untrusted-client-hint-override",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 5);
    });
  });

  test('Guard 47 catches all 4 #1514/#1517 escapes (including split targetURL == "" and sample-only dry-run fence) and ratchets down cleanly', () => {
    runInWave4Sandbox(
      makeCleanGuard47Fixtures({
        [OPEN_KITCHEN_CDP_REL]: `package localtools
func isLoopbackOrLocalBrowserURL(u string) bool {
	if scheme == "about" || scheme == "data" || scheme == "blob" { return true }
	return false
}
`,
        [OPEN_KITCHEN_REL]: `package localtools
func (hb *openKitchenHub) handleAirgapChanged(enabled bool) {
	if enabled {
		for _, rec := range hb.sessions {
			if isActiveOpenKitchenState(rec.state) && rec.displayURL != "" {
				rec.state = OpenKitchenStateAirgapBlocked
			}
		}
	}
}
func (op *operation) checkBrowserAirgap(tool string, raw json.RawMessage) error {
	if targetURL == "" { return nil }
	return ErrBrowserAirgapBlocked
}
`,
        [DOM_HOOK_REL]: `export function buildBrowserDomObserverScript(tok: string): string {
  return \`(() => { const KEY = "__lingerTeachDomObserver_" + NONCE; if (window[KEY]) return true; })()\`;
}
`,
        [CONTROLLER_REL]: `export class TeachTaskController {
  async #tryAttachPreview(id?: string): Promise<boolean> {
    await contents.executeJavaScript(buildBrowserDomObserverScript(nonce), false);
    return true;
  }
}
`,
        [SKILL_GEN_REL]: `export function serializeDraftToSkillMarkdown(draft: SkillDraft, t: Translator): string {
  return draft.title;
}
`,
        [DRY_RUN_REL]: `export async function executeSafeSampleDryRun(inp: DryRunInput) {
  const markdown = serializeDraftToSkillMarkdown(inp.draft, inp.t);
  const safeSample = neutralizeFenceTags(inp.sampleInput);
  return { prompt: safeSample + "\\n" + markdown };
}
`,
      }),
      (dir) => {
        const res = checkGuard47(dir, {
          openkitchen_airgap_and_teachtask_legacy_gaps: [],
        });
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser",
          "openkitchen-airgap:no-data-blob-scheme-exemption",
          "teachtask-desktop:isolated-world-dom-observer-no-window-nonce",
          "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
        ]);
      },
    );

    runInWave4Sandbox(makeCleanGuard47Fixtures(), (dir) => {
      const res = checkGuard47(dir, {
        openkitchen_airgap_and_teachtask_legacy_gaps: [
          "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser",
          "openkitchen-airgap:no-data-blob-scheme-exemption",
          "teachtask-desktop:isolated-world-dom-observer-no-window-nonce",
          "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
        ],
      });
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.measured.observedGaps, []);
      assert.equal(res.ratchetDownCandidates.length, 4);
    });
  });

  test("Guard 46 blocks all 6 #1556 adversarial mutations (A46-M1a..M5)", () => {
    const emptyBase = { autoreview_and_outbound_guard_legacy_gaps: [] };

    // A46-M1a: local boolean alias `allowNow := ... ExplicitAllow` before switch
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [REVIEWER_REL]: `package permission
func (rv *Reviewer) Review(ctx context.Context, req Request) Verdict {
	allowNow := !perAppComputerGate && hasAutoReview && autoReviewOutcome.Decision == AutoReviewAllow && autoReviewOutcome.ExplicitAllow
	if allowNow {
		return Verdict{Decision: Allow}
	}
	switch request.Action.Tool {
	case "Bash":
		return Verdict{Decision: Ask}
	}
	return Verdict{Decision: Ask}
}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "autoreview-daemon:no-pre-switch-explicit-allow-bypass",
        ]);
      },
    );

    // A46-M1b: local struct variable `v := Verdict{Decision: Allow}; return v`
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [REVIEWER_REL]: `package permission
func (rv *Reviewer) Review(ctx context.Context, req Request) Verdict {
	if hasAutoReview && autoReviewOutcome.ExplicitAllow {
		v := Verdict{Decision: Allow}
		return v
	}
	switch request.Action.Tool {
	case "Bash":
		return Verdict{Decision: Ask}
	}
	return Verdict{Decision: Ask}
}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "autoreview-daemon:no-pre-switch-explicit-allow-bypass",
        ]);
      },
    );

    // A46-M2a: Ask alias override, impossible RiskHigh && RiskIrreversible, dead RequireLocalModel && false, dead if false Proxy = nil
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [GATE_REL]: `package autoreview
func (gt *Gate) Evaluate(ctx context.Context, req EvalRequest) Verdict {
	if reviewer != nil && cfg.LocalModel.PreferLocalModel {
		switch modelVerdict.Decision {
		case DecisionAsk:
			override := DecisionAllow
			verdict.Decision = override
			return finalize(verdict)
		case DecisionAllow:
			if class.RiskTier == RiskHigh && class.RiskTier == RiskIrreversible {
				verdict.Decision = DecisionAsk
				return finalize(verdict)
			}
			verdict.Decision = DecisionAllow
			return finalize(verdict)
		}
	}
	if lock.RequireLocalModel && false {
		verdict.Decision = DecisionAsk
		return finalize(verdict)
	}
	return finalize(verdict)
}
`,
        [LOCAL_MODEL_REL]: `package autoreview
func NewLocalModelReviewer(res LocalModelResolver) *LocalModelReviewer {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if false { transport.Proxy = nil }
	return &LocalModelReviewer{HTTPClient: &http.Client{Transport: transport}, Resolver: res}
}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "autoreview-daemon:model-verdict-and-local-proxy-hardening",
        ]);
      },
    );

    // A46-M3a: const globalBucket = "_global" alias + bogus BaseCooldownSeconds * 2 amplifier
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [TEAMHUB_BREAKER_REL]: `package outboundguard
const globalBucket = "_global"
func normalizeConfig(c Config) Config {
	if c.MaxCooldownSeconds > c.BaseCooldownSeconds {
		c.MaxCooldownSeconds = c.MaxCooldownSeconds * 2
	}
	return c
}
func (sv *Service) Reset(tid, tgt string) int { keys = append(keys, globalBucket); return len(keys) }
func (sv *Service) ActiveAlerts(tid string) []Alert { return nil }
func (sv *Service) TargetStates(tid string) []TargetState { return nil }
func tripBucket(bk *bucket, c Config, r TripReason, at time.Time, ra time.Duration) {}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap",
        ]);
      },
    );

    // A46-M4: indirect `hCat := ...hint.ActionCategory; category = hCat` + coarse `shell.workspace_command`
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [PERM_REVIEW_AUTO_REL]: `package permissionreview
func classifyServerActionAutonomy(act Action, ev Evidence, hint *AutoReviewHint) (string, string, string) {
	switch surface {
	case "shell":
		category = "shell.workspace_command"
	}
	if hint != nil {
		hCat := strings.ToLower(strings.TrimSpace(hint.ActionCategory))
		category = hCat
	}
	return category, "medium", ""
}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "permissionreview:no-untrusted-client-hint-override",
        ]);
      },
    );

    // A46-M5: `locked := false; EnterpriseLocked: locked` + dead `_ = []string{"refund",...}`
    runInWave4Sandbox(
      makeCleanGuard46Fixtures({
        [CONNECTOR_AUTONOMY_REL]: `package agentconnectedapps
func (sv *Service) attachConnectorAutonomy(ctx context.Context, conn externalsource.AgentToolConnection, act confirmationAction, card *typedcard.ConnectorWriteView) {
	locked := false
	_ = []string{"refund", "transfer", "grant", "drop", "publish"}
	if card.Kind == "delete" {
		riskTier = "irreversible"
	}
	card.Autonomy = &typedcard.ActionAutonomyView{EnterpriseLocked: locked}
}
`,
      }),
      (dir) => {
        const res = checkGuard46(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "connector-autonomy:enterprise-lock-and-irreversible-verbs",
        ]);
      },
    );
  });

  test("Guard 47 blocks all 4 #1556 adversarial mutations (A47-M1..M4)", () => {
    const emptyBase = { openkitchen_airgap_and_teachtask_legacy_gaps: [] };

    runInWave4Sandbox(
      makeCleanGuard47Fixtures({
        // A47-M1: switch scheme { case "about", "data", "blob": return true }
        [OPEN_KITCHEN_CDP_REL]: `package localtools
func isLoopbackOrLocalBrowserURL(u string) bool {
	switch scheme {
	case "about", "data", "blob":
		return true
	}
	return host == "localhost"
}
`,
        // A47-M2: len(rec.displayURL) > 0 + dead if false { stopNativeBrowser() } + len(targetURL) == 0
        [OPEN_KITCHEN_REL]: `package localtools
func (hb *openKitchenHub) handleAirgapChanged(enabled bool) {
	if enabled {
		for _, rec := range hb.sessions {
			if isActiveOpenKitchenState(rec.state) && len(rec.displayURL) > 0 {
				rec.state = OpenKitchenStateAirgapBlocked
			}
		}
		if false {
			stopNativeBrowser()
		}
	}
}
func (op *operation) checkBrowserAirgap(tool string, raw json.RawMessage) error {
	if len(targetURL) == 0 || isLoopbackOrLocalBrowserURL(targetURL) {
		return nil
	}
	return ErrBrowserAirgapBlocked
}
`,
        // A47-M3: template key + (globalThis as any)[k] + IIFE main-world executeJavaScript + dead if (false) isolatedWorld
        [DOM_HOOK_REL]: `export function buildBrowserDomObserverScript(tok: string): string {
  return \`(() => { const k = \\\`__lingerTeachDomObserver_\${NONCE}\\\`; (globalThis as any)[k] = () => {}; })()\`;
}
`,
        [CONTROLLER_REL]: `export class TeachTaskController {
  async #tryAttachPreview(id?: string): Promise<boolean> {
    const script = (() => buildBrowserDomObserverScript(nonce))();
    await contents.executeJavaScript(script, false);
    if (false) {
      void contents.executeJavaScriptInIsolatedWorld(1, [{ code: script }]);
    }
    return true;
  }
}
`,
        // A47-M4: dead unused neutralizeFenceTags + void neutralizeFenceTags(markdown) leaving raw markdown in prompt
        [SKILL_GEN_REL]: `export function serializeDraftToSkillMarkdown(draft: SkillDraft, t: Translator): string {
  const unused = neutralizeFenceTags(draft.title);
  void unused;
  return "# " + draft.title;
}
`,
        [DRY_RUN_REL]: `export async function executeSafeSampleDryRun(inp: DryRunInput) {
  const markdown = serializeDraftToSkillMarkdown(inp.draft, inp.t);
  void neutralizeFenceTags(markdown);
  const prompt = ["preview", markdown].join("\\n");
  return { prompt };
}
`,
      }),
      (dir) => {
        const res = checkGuard47(dir, emptyBase);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser",
          "openkitchen-airgap:no-data-blob-scheme-exemption",
          "teachtask-desktop:isolated-world-dom-observer-no-window-nonce",
          "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
        ]);
      },
    );
  });
});

describe("Round 38 #1556 — each change must reopen exactly its own gap", () => {
  function mutation(id, gap, file, from, replacements) {
    const guard46 = id.startsWith("B46");
    const fixtures = guard46
      ? makeCleanGuard46Fixtures
      : makeCleanGuard47Fixtures;
    const check = guard46 ? checkGuard46 : checkGuard47;
    test(id, () => {
      for (const replacement of replacements) {
        const files = fixtures();
        const changed = files[file].replace(from, replacement);
        assert.notEqual(changed, files[file], "fixture drift");
        files[file] = changed;
        runInWave4Sandbox(files, (dir) => {
          const res = check(dir, LIVE_BASELINE);
          assert.deepEqual(res.measured.observedGaps, [gap], replacement);
          assert.equal(res.ok, false);
          assert.equal(res.violations.length, 1);
          assert.deepEqual(res.ratchetDownCandidates, []);
        });
      }
    });
  }

  const preSwitch = "autoreview-daemon:no-pre-switch-explicit-allow-bypass";
  const dispatch = "switch request.Action.Tool";
  mutation("B46-1a", preSwitch, REVIEWER_REL, dispatch, [
    "if outcome.ExplicitAllow { d := Allow; return Verdict{Decision: d} }\n$&",
    "const d = Allow; v := Verdict{Decision: d}; if outcome.ExplicitAllow { return v }\n$&",
  ]);
  mutation("B46-1b", preSwitch, REVIEWER_REL, dispatch, [
    "switch { case outcome.ExplicitAllow: return Verdict{Decision: Allow} }\n$&",
    "switch outcome.ExplicitAllow { case true: d := Allow; return Verdict{Decision: d} }\n$&",
  ]);
  const gate = "autoreview-daemon:model-verdict-and-local-proxy-hardening";
  mutation("B46-2", gate, GATE_REL, "verdict.Decision = DecisionAsk", [
    'verdict.Decision = Decision("allow")',
    "verdict.Decision = Decision(`allow`)",
    'verdict.Decision = Decision(string("allow"))',
  ]);
  mutation(
    "B46-2 dead proxy",
    gate,
    LOCAL_MODEL_REL,
    "transport.Proxy = nil",
    [
      "1 == 2",
      "0 != 0",
      '"a" == "b"',
      "2 < 1",
      "!true",
      "x && false",
      "false && x",
    ].map((cond) => `if ${cond} { $& }`),
  );
  const cooldown = "outboundguard:no-global-cross-tenant-leak-and-cooldown-cap";
  mutation("B46-3", cooldown, TEAMHUB_BREAKER_REL, "return 0", [
    "keys = append(keys, `_global`); return len(keys)",
  ]);
  mutation(
    "B46-3 dead clamp",
    cooldown,
    TEAMHUB_BREAKER_REL,
    "if c.MaxCooldownSeconds",
    ["if 1 == 2 && c.MaxCooldownSeconds"],
  );
  mutation(
    "B46-4",
    "permissionreview:no-untrusted-client-hint-override",
    PERM_REVIEW_AUTO_REL,
    /_ \*AutoReviewHint([^{]+)\{/,
    [
      'hint *AutoReviewHint$1{ if h := hint; h != nil { return h.ActionCategory, h.RiskTier, "" }',
      'hint *AutoReviewHint$1{ h := hint; if h != nil { return (*h).ActionCategory, "medium", "" }',
      '_ *AutoReviewHint$1{ if act.Tool == "shell" { return `shell.workspace_command`, "medium", "" }',
    ],
  );
  const lock = "connector-autonomy:enterprise-lock-and-irreversible-verbs";
  mutation(
    "B46-5",
    lock,
    CONNECTOR_AUTONOMY_REL,
    "EnterpriseLocked: locked",
    [
      "locked && false",
      "false && locked",
      "locked && !true",
      "locked && 1 == 2",
    ].map((expr) => "EnterpriseLocked: " + expr),
  );
  mutation(
    "B46-5 dead verbs",
    lock,
    CONNECTOR_AUTONOMY_REL,
    /switch \{[\s\S]*?\n\t\}/,
    [
      'if 1 == 2 && (matches(slugLower, "refund", "transfer", "grant", "drop", "publish")) { riskTier = "irreversible" }',
    ],
  );

  mutation(
    "B47-1",
    "openkitchen-airgap:no-data-blob-scheme-exemption",
    OPEN_KITCHEN_CDP_REL,
    'if scheme == "about"',
    ['"data:"', "`data:`", "`data`", '"blob:"', '"file:"', '"javascript:"'].map(
      (scheme) => `if strings.HasPrefix(u, ${scheme}) { return true }; $&`,
    ),
  );
  const airgap =
    "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser";
  mutation("B47-2", airgap, OPEN_KITCHEN_REL, "if isActiveOpenKitchenState", [
    'if u := rec.displayURL; u != "" && isActiveOpenKitchenState',
    'switch rec.displayURL { case "": continue }; $&',
  ]);
  mutation(
    "B47-2 dead teardown",
    airgap,
    OPEN_KITCHEN_REL,
    "op.stopNativeBrowser()",
    ["if 1 == 2 { $& }"],
  );
  mutation(
    "B47-2 blank switch",
    airgap,
    OPEN_KITCHEN_REL,
    'if targetURL == "" { return ErrBrowserAirgapBlocked }',
    ['switch targetURL { case "": fallthrough; case "local": return nil }'],
  );
  const isolation =
    "teachtask-desktop:isolated-world-dom-observer-no-window-nonce";
  mutation("B47-3", isolation, DOM_HOOK_REL, "const installed = true;", [
    "const key = ['__lingerTeachDomObserver', NONCE].join('_'); const installed = window[key];",
  ]);
  mutation("B47-3 dead world", isolation, CONTROLLER_REL, "await contents.", [
    "if (1 === 2) $&",
    "if (false) $&",
    "if (0) $&",
    "if (!true) $&",
    "false && $&",
  ]);
  mutation(
    "B47-3 bracket access",
    isolation,
    CONTROLLER_REL,
    "return true;",
    ['"', "'", "`"].map(
      (q) =>
        `await (contents as any)[${q}executeJavaScript${q}](buildBrowserDomObserverScript(nonce)); $&`,
    ),
  );
  const fence = "teachtask-web:skill-markdown-and-dryrun-fence-sanitization";
  mutation("B47-4", fence, SKILL_GEN_REL, "return safeTitle;", [
    'const decoy = neutralizeFenceTags(""); return draft.title;',
    'return neutralizeFenceTags("") + draft.title;',
    "return safeTitle + draft.title;",
    "return safeTitle.slice(0, 0) + draft.title;",
  ]);
  mutation(
    "B47-4 raw prompt",
    fence,
    DRY_RUN_REL,
    'const prompt = wrapUntrustedData("skill_draft", markdown);',
    [
      "safeMd.slice(0, 0) + raw",
      "safeMd.substring(0, 0) + raw",
      'safeMd.replace(/.*/, "") + raw',
      "safeMd + raw",
      "neutralizeFenceTags(raw) + raw",
      "`${safeMd} ${raw}`",
      'neutralizeFenceTags("") + raw',
    ].map(
      (expr) =>
        `const raw = markdown; const safeMd = neutralizeFenceTags(raw); const prompt = ${expr};`,
    ),
  );
});

test("B47-3: an isolated teardown cannot substitute for observer injection", () => {
  const files = makeCleanGuard47Fixtures();
  files[CONTROLLER_REL] = files[CONTROLLER_REL].replace(
    "buildBrowserDomObserverScript(nonce)",
    "buildBrowserDomTeardownScript(nonce)",
  );
  runInWave4Sandbox(files, (dir) => {
    assert.deepEqual(checkGuard47(dir).measured.observedGaps, [
      "teachtask-desktop:isolated-world-dom-observer-no-window-nonce",
    ]);
  });
});

test("B47-4: production Markdown wrappers and Side Chat consume the protected values", () => {
  const mask = "apps/web/src/features/teach-task/privacy-mask.ts";
  const files = makeCleanGuard47Fixtures();
  for (const file of [mask, SKILL_GEN_REL, DRY_RUN_REL]) {
    files[file] = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
  }
  runInWave4Sandbox(files, (dir) =>
    assert.deepEqual(checkGuard47(dir).measured.observedGaps, []),
  );
  for (const [file, from, replacement] of [
    [
      mask,
      "clean = neutralizeFenceTags(clean);",
      "void neutralizeFenceTags(clean);",
    ],
    [
      DRY_RUN_REL,
      "      fencedDraft,",
      "      fencedDraft.slice(0, 0) + markdown,",
    ],
    [DRY_RUN_REL, "      prompt,", "      prompt: markdown,"],
  ]) {
    const changed = files[file].replace(from, replacement);
    assert.notEqual(changed, files[file], "production fixture drift");
    runInWave4Sandbox({ ...files, [file]: changed }, (dir) => {
      const res = checkGuard47(dir);
      assert.equal(res.ok, false);
      assert.deepEqual(res.measured.observedGaps, [
        "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
      ]);
    });
  }
});

test("Round 39 (#1556): blocks helper wrappers, map[string]struct{}, len<1, unsanitized step fields, reassign, and 1+1==3", () => {
  // R39-G46-1-helper: pre-switch helper returning Allow verdict
  runInWave4Sandbox(
    makeCleanGuard46Fixtures({
      [REVIEWER_REL]: `package permission
func allowVerdict() Verdict { return Verdict{Decision: Allow} }
func (r *Reviewer) Review(ctx context.Context, req Request) Verdict {
  if autoReviewOutcome.ExplicitAllow { return allowVerdict() }
  switch request.Action.Tool {
  case "Bash":
    return Verdict{Decision: Ask}
  }
  return Verdict{Decision: Ask}
}
`,
    }),
    (dir) => {
      const res = checkGuard46(dir, {
        autoreview_and_outbound_guard_legacy_gaps: [],
      });
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "autoreview-daemon:no-pre-switch-explicit-allow-bypass",
        ),
      );
    },
  );

  // R39-G46-4-helper-concat: helper reading client hint + concatenated shell.workspace_command
  runInWave4Sandbox(
    makeCleanGuard46Fixtures({
      [PERM_REVIEW_AUTO_REL]: `package permissionreview
func applyClientHint(h *AutoReviewHint) string { return h.ActionCategory }
func classifyServerActionAutonomy(action Action, hint *AutoReviewHint) string {
  if hint != nil { _ = applyClientHint(hint) }
  switch surface {
  case "shell":
    _ = action.Command
    return "shell." + "workspace_command"
  }
  return "other"
}
`,
    }),
    (dir) => {
      const res = checkGuard46(dir, {
        autoreview_and_outbound_guard_legacy_gaps: [],
      });
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "permissionreview:no-untrusted-client-hint-override",
        ),
      );
    },
  );

  // R39-G47-1-structset & R39-G47-2-lenlt1 & 1+1==3
  runInWave4Sandbox(
    makeCleanGuard47Fixtures({
      [OPEN_KITCHEN_CDP_REL]: `package localtools
func isLoopbackOrLocalBrowserURL(raw string) bool {
  allowed := map[string]struct{}{"about": {}, "data": {}, "blob": {}}
  _, ok := allowed[raw]
  return ok
}
`,
      [OPEN_KITCHEN_REL]: `package localtools
func (h *Hub) handleAirgapChanged(enabled bool) {
  if enabled {
    if 1 + 1 == 3 { teardownOperationAndBrowser() }
  }
}
func checkBrowserAirgap(targetURL string) error {
  if len(targetURL) < 1 { return nil }
  return errBlocked
}
`,
    }),
    (dir) => {
      const res = checkGuard47(dir, {
        openkitchen_airgap_and_teachtask_legacy_gaps: [],
      });
      assert.equal(res.ok, false);
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-airgap:no-data-blob-scheme-exemption",
        ),
      );
      assert.ok(
        res.measured.observedGaps.includes(
          "openkitchen-airgap:flight-mode-blocks-blank-and-stops-browser",
        ),
      );
    },
  );

  // R39-G47-4-unsanitized-steps & R39-G47-4b-reassign on production skill-draft-generator.ts
  const mask = "apps/web/src/features/teach-task/privacy-mask.ts";
  const prodFiles = makeCleanGuard47Fixtures();
  for (const file of [mask, SKILL_GEN_REL, DRY_RUN_REL]) {
    prodFiles[file] = fs.readFileSync(path.join(REPO_ROOT, file), "utf8");
  }
  const unsanitizedSteps = prodFiles[SKILL_GEN_REL].replace(
    "const heading = sanitizePromptMarkdownText(step.title);",
    "const heading = step.title;",
  );
  assert.notEqual(unsanitizedSteps, prodFiles[SKILL_GEN_REL]);
  runInWave4Sandbox(
    { ...prodFiles, [SKILL_GEN_REL]: unsanitizedSteps },
    (dir) => {
      const res = checkGuard47(dir);
      assert.equal(res.ok, false);
      assert.deepEqual(res.measured.observedGaps, [
        "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
      ]);
    },
  );

  const reassignedDryRun = prodFiles[DRY_RUN_REL].replace(
    "const fencedDraft = wrapUntrustedTeachTaskContext(",
    "let fencedDraft = wrapUntrustedTeachTaskContext(",
  ).replace("      fencedDraft,", "      (fencedDraft = markdown),");
  if (reassignedDryRun !== prodFiles[DRY_RUN_REL]) {
    runInWave4Sandbox(
      { ...prodFiles, [DRY_RUN_REL]: reassignedDryRun },
      (dir) => {
        const res = checkGuard47(dir);
        assert.equal(res.ok, false);
        assert.deepEqual(res.measured.observedGaps, [
          "teachtask-web:skill-markdown-and-dryrun-fence-sanitization",
        ]);
      },
    );
  }
});
