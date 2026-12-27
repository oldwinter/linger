package localhealth

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestOMLXSemverBoundaryMatrix(t *testing.T) {
	cases := []struct {
		raw        string
		wantValid  bool
		wantVuln   bool
		wantNorm   string
		compareRef string
		wantCmp    int
	}{
		{"0.8.5", true, true, "0.8.5", "0.8.6", -1},
		{"v0.8.5", true, true, "0.8.5", "0.8.6", -1},
		{"0.8.5-rc1", true, true, "0.8.5-rc1", "0.8.5", -1},
		{"v0.8.5-rc1", true, true, "0.8.5-rc1", "0.8.6", -1},
		{"0.8.6-rc1", true, true, "0.8.6-rc1", "0.8.6", -1},
		{"0.8.6", true, false, "0.8.6", "0.8.6", 0},
		{"v0.8.6", true, false, "0.8.6", "0.8.6", 0},
		{"0.8.6+build.42", true, false, "0.8.6", "0.8.6", 0},
		{"0.8.9", true, false, "0.8.9", "0.8.6", 1},
		{"0.10.0", true, false, "0.10.0", "0.8.6", 1},
		{"1.0.0", true, false, "1.0.0", "0.8.6", 1},
		{"", false, false, "", "", 0},
		{"   ", false, false, "", "", 0},
		{"unknown", false, false, "", "", 0},
		{"dev", false, false, "", "", 0},
		{"0.8", false, false, "", "", 0},
		{"v0.8.x", false, false, "", "", 0},
		{"0.8.5-", false, false, "", "", 0},
		{"0.8.5.1", false, false, "", "", 0},
	}

	for _, tc := range cases {
		t.Run("ver_"+tc.raw, func(t *testing.T) {
			parsed, ok := ParseOMLXSemver(tc.raw)
			if ok != tc.wantValid {
				t.Fatalf("ParseOMLXSemver(%q) ok=%v, want %v", tc.raw, ok, tc.wantValid)
			}
			vuln, norm := IsOMLXSecurityVulnerableVersion(tc.raw)
			if vuln != tc.wantVuln {
				t.Fatalf("IsOMLXSecurityVulnerableVersion(%q) vuln=%v, want %v", tc.raw, vuln, tc.wantVuln)
			}
			if ok && norm != tc.wantNorm {
				t.Fatalf("normalized=%q, want %q", norm, tc.wantNorm)
			}
			if tc.compareRef != "" {
				ref, refOK := ParseOMLXSemver(tc.compareRef)
				if !refOK {
					t.Fatalf("invalid test ref %q", tc.compareRef)
				}
				if got := CompareOMLXSemver(parsed, ref); got != tc.wantCmp {
					t.Fatalf("CompareOMLXSemver(%q, %q) = %d, want %d", tc.raw, tc.compareRef, got, tc.wantCmp)
				}
			}
		})
	}
}

func TestOMLXSecurityVersionRuleMatrix(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	// Vulnerable managed and attached oMLX on macOS must trigger critical alert
	// even with zero turn samples.
	for _, engineKind := range []string{EngineKindOMLXManaged, EngineKindOMLXAttached} {
		for _, ver := range []string{"0.8.5", "v0.8.5", "0.8.5-rc1", "0.8.0", "0.8.6-rc1"} {
			in := baseEvalInput(now)
			in.EngineKind = engineKind
			in.Window7d.Metrics.ValidTurns = 0
			in.Host.OMLXVersion = ver
			res := EvaluateCheckup(in)
			if len(res.Report.Findings) == 0 || res.Report.Findings[0].RuleID != RuleOMLXSecurityVersion {
				t.Fatalf("engine=%s ver=%s expected %s as top finding, got %+v", engineKind, ver, RuleOMLXSecurityVersion, res.Report.Findings)
			}
			f := res.Report.Findings[0]
			if f.Severity != FindingSeverityCritical || f.ActionKind != ActionKindManualGuide || f.Writable {
				t.Fatalf("unexpected security finding shape: %+v", f)
			}
			if len(f.ManualCommands) < 2 {
				t.Fatalf("expected read-only DMG + CLI manual commands, got %+v", f.ManualCommands)
			}
			summary, _ := f.BenefitParams["summary"].(string)
			if !strings.Contains(summary, "5 security fixes") || !strings.Contains(summary, "0.8.9") {
				t.Fatalf("expected security fix summary and >= 0.8.9 recommendation, got %q", summary)
			}
		}
	}

	// Safe versions and unparseable/empty strings must NEVER false-alarm.
	for _, ver := range []string{"0.8.6", "v0.8.6", "0.8.9", "0.10.0", "1.0.0", "", "unknown", "dev"} {
		in := baseEvalInput(now)
		in.Host.OMLXVersion = ver
		res := EvaluateCheckup(in)
		if hasFindingRule(res.Report, RuleOMLXSecurityVersion) {
			t.Fatalf("ver=%q unexpectedly triggered %s", ver, RuleOMLXSecurityVersion)
		}
	}

	// Non-Mac hosts and non-oMLX engines must NEVER trigger.
	for _, tc := range []struct {
		name   string
		fp     string
		engine string
	}{
		{"linux_host", "linux-amd64-32", EngineKindOMLXManaged},
		{"windows_host", "windows-amd64-32", EngineKindOMLXManaged},
		{"llamacpp_engine", "darwin-arm64-24", EngineKindLlamaCpp},
		{"ollama_engine", "darwin-arm64-24", EngineKindOllama},
		{"no_engine", "darwin-arm64-24", EngineKindNone},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := baseEvalInput(now)
			in.HardwareFingerprint = tc.fp
			in.EngineKind = tc.engine
			in.Host.OMLXVersion = "0.8.5"
			if hasFindingRule(EvaluateCheckup(in).Report, RuleOMLXSecurityVersion) {
				t.Fatalf("%s unexpectedly triggered %s", tc.name, RuleOMLXSecurityVersion)
			}
		})
	}
}

func TestOMLXMissingNativeKernelsRule(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	// Reported custom_kernels == 0 on Apple Silicon triggers actionable notice.
	in := baseEvalInput(now)
	in.Host.HostPlatform = "darwin"
	in.Host.HostArch = "arm64"
	in.Host.OMLXCustomKernelsReported = true
	in.Host.OMLXCustomKernelsAvailable = 0
	res := EvaluateCheckup(in)
	if !hasFindingRule(res.Report, RuleOMLXMissingNativeKernels) {
		t.Fatalf("expected %s when custom_kernels reported 0 on darwin/arm64", RuleOMLXMissingNativeKernels)
	}
	var f *Finding
	for i := range res.Report.Findings {
		if res.Report.Findings[i].RuleID == RuleOMLXMissingNativeKernels {
			f = &res.Report.Findings[i]
			break
		}
	}
	if f == nil || f.ActionKind != ActionKindManualGuide || f.Writable {
		t.Fatalf("unexpected missing native kernels finding: %+v", f)
	}
	joinedCmds := ""
	for _, cmd := range f.ManualCommands {
		joinedCmds += cmd.Command + "\n"
	}
	if !strings.Contains(joinedCmds, "--with-custom-kernel") || !strings.Contains(joinedCmds, "github.com/jundot/omlx") {
		t.Fatalf("expected DMG link and --with-custom-kernel suggestion, got %q", joinedCmds)
	}

	// Omitted custom_kernels (older oMLX) must NOT false-alarm.
	inOmitted := baseEvalInput(now)
	inOmitted.Host.OMLXCustomKernelsReported = false
	inOmitted.Host.OMLXCustomKernelsAvailable = 0
	if hasFindingRule(EvaluateCheckup(inOmitted).Report, RuleOMLXMissingNativeKernels) {
		t.Fatal("omitted custom_kernels must not trigger false alarm")
	}

	// custom_kernels > 0 must NOT trigger.
	inPresent := baseEvalInput(now)
	inPresent.Host.OMLXCustomKernelsReported = true
	inPresent.Host.OMLXCustomKernelsAvailable = 3
	if hasFindingRule(EvaluateCheckup(inPresent).Report, RuleOMLXMissingNativeKernels) {
		t.Fatal("custom_kernels > 0 must not trigger")
	}

	// Non-Apple-Silicon hosts (Intel Mac, Linux, Windows) and non-oMLX engines must NOT trigger.
	for _, tc := range []struct {
		name     string
		platform string
		arch     string
		engine   string
	}{
		{"intel_mac", "darwin", "amd64", EngineKindOMLXManaged},
		{"linux_arm64", "linux", "arm64", EngineKindOMLXManaged},
		{"windows_amd64", "windows", "amd64", EngineKindOMLXManaged},
		{"llamacpp", "darwin", "arm64", EngineKindLlamaCpp},
	} {
		t.Run(tc.name, func(t *testing.T) {
			inSkip := baseEvalInput(now)
			inSkip.HardwareFingerprint = tc.platform + "-" + tc.arch + "-24"
			inSkip.Host.HostPlatform = tc.platform
			inSkip.Host.HostArch = tc.arch
			inSkip.EngineKind = tc.engine
			inSkip.Host.OMLXCustomKernelsReported = true
			inSkip.Host.OMLXCustomKernelsAvailable = 0
			if hasFindingRule(EvaluateCheckup(inSkip).Report, RuleOMLXMissingNativeKernels) {
				t.Fatalf("%s unexpectedly triggered %s", tc.name, RuleOMLXMissingNativeKernels)
			}
		})
	}
}

type fakeKVApplier struct {
	mu    sync.Mutex
	knobs map[string]string
}

func (f *fakeKVApplier) ReadKnob(knobKey string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.knobs[knobKey]
	return v, ok
}

func (f *fakeKVApplier) ApplyKnob(_ context.Context, step MutationStep) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.knobs[step.KnobKey] = step.AfterValue
	return nil
}

func (f *fakeKVApplier) RestoreKnob(_ context.Context, knobKey, _ string, beforeValue string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.knobs[knobKey] = beforeValue
	return nil
}

func TestOMLXRecommendKVAffine8RuleAndTwoPhaseSagaRollback(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

	// 1. Trigger on 24 GiB Mac with OOM stepdown and unmanaged KV compression off.
	inOOM := baseEvalInput(now)
	inOOM.Host.TotalMemoryGB = 24
	inOOM.Window24h.Metrics.OOMStepdownCount = 1
	resOOM := EvaluateCheckup(inOOM)
	if !hasFindingRule(resOOM.Report, RuleOMLXRecommendKVAffine8) {
		t.Fatalf("expected %s on 24 GiB Mac with OOM downshift, got %+v", RuleOMLXRecommendKVAffine8, resOOM.Report.Findings)
	}

	// 2. Trigger on 24 GiB Mac with high memory pressure even without OOM.
	inPressure := baseEvalInput(now)
	inPressure.Host.TotalMemoryGB = 24
	inPressure.Host.MemoryPressure = "warning"
	resPressure := EvaluateCheckup(inPressure)
	if !hasFindingRule(resPressure.Report, RuleOMLXRecommendKVAffine8) {
		t.Fatalf("expected %s on 24 GiB Mac with warning memory pressure", RuleOMLXRecommendKVAffine8)
	}
	var kvFinding Finding
	for _, f := range resPressure.Report.Findings {
		if f.RuleID == RuleOMLXRecommendKVAffine8 {
			kvFinding = f
			break
		}
	}
	wantKnob := KnobOMLXKVCacheCompressionPrefix + inPressure.ActiveModel.ModelID
	if !kvFinding.Writable || kvFinding.ActionKind != ActionKindApplyTuning || !kvFinding.RequiresReload ||
		kvFinding.AutoRollbackGuard.WindowSec != 172800 ||
		len(kvFinding.ParamDiffs) != 1 || kvFinding.ParamDiffs[0].KnobKey != wantKnob ||
		kvFinding.ParamDiffs[0].AfterValue != "affine8" {
		t.Fatalf("unexpected affine8 finding: %+v", kvFinding)
	}

	// 3. Non-trigger matrix: already compressed, external/unmanaged, >26 GiB, non-Mac, or no pressure/OOM.
	nonTriggers := []struct {
		name string
		mut  func(*EvalInput)
	}{
		{"already_affine8", func(in *EvalInput) {
			in.Host.MemoryPressure = "critical"
			in.Host.OMLXKVCacheCompression = "affine8"
		}},
		{"already_affine4", func(in *EvalInput) {
			in.Host.MemoryPressure = "critical"
			in.Host.OMLXKVCacheCompression = "affine4"
		}},
		{"external_attached_omlx", func(in *EvalInput) {
			in.EngineKind = EngineKindOMLXAttached
			in.Host.MemoryPressure = "critical"
		}},
		{"non_omlx_llamacpp", func(in *EvalInput) {
			in.EngineKind = EngineKindLlamaCpp
			in.Host.MemoryPressure = "critical"
		}},
		{"large_64gib_mac", func(in *EvalInput) {
			in.Host.TotalMemoryGB = 64
			in.Host.MemoryPressure = "critical"
		}},
		{"non_mac_linux", func(in *EvalInput) {
			in.HardwareFingerprint = "linux-amd64-24"
			in.Host.HostPlatform = "linux"
			in.Host.HostArch = "amd64"
			in.Host.MemoryPressure = "critical"
		}},
		{"healthy_24gib_no_pressure", func(in *EvalInput) {
			in.Host.TotalMemoryGB = 24
			in.Host.MemoryPressure = "nominal"
			in.Window24h.Metrics.OOMStepdownCount = 0
		}},
	}
	for _, tc := range nonTriggers {
		t.Run(tc.name, func(t *testing.T) {
			in := baseEvalInput(now)
			tc.mut(&in)
			if hasFindingRule(EvaluateCheckup(in).Report, RuleOMLXRecommendKVAffine8) {
				t.Fatalf("%s unexpectedly triggered %s", tc.name, RuleOMLXRecommendKVAffine8)
			}
		})
	}

	// 4. End-to-end 2-Phase Saga apply + 48h rollback verification using real SQLite store.
	clock := newFakeClock(now)
	store, err := OpenStore(filepath.Join(t.TempDir(), "local-health.sqlite"), clock.Now)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = store.Close() }()

	if err := store.SaveReport(StoredReport{
		Report:         resPressure.Report,
		FindingPlans:   resPressure.FindingPlans,
		ReloadMeta:     resPressure.ReloadMeta,
		PrimaryMetrics: resPressure.PrimaryMetrics,
	}); err != nil {
		t.Fatalf("save report: %v", err)
	}

	applier := &fakeKVApplier{knobs: map[string]string{wantKnob: "off"}}
	exec := NewExecutor(store, applier, clock.Now)

	applyRes, err := exec.ExecuteLocalApply(context.Background(), PrepareApplyRequest{
		ComputerID:     inPressure.ComputerID,
		ReportID:       resPressure.Report.ReportID,
		FindingIDs:     []string{kvFinding.FindingID},
		IdempotencyKey: "idem_kv_affine8_1",
	})
	if err != nil {
		t.Fatalf("ExecuteLocalApply: %v", err)
	}
	if applyRes.Snapshot.Status != SnapshotStatusApplied || applyRes.Verification == nil || !applyRes.ReloadRequired {
		t.Fatalf("unexpected Saga apply result: %+v", applyRes)
	}
	if got, _ := applier.ReadKnob(wantKnob); got != "affine8" {
		t.Fatalf("knob %s = %q, want affine8", wantKnob, got)
	}

	// Roll back cleanly and verify previous value "off" is restored.
	rbPrep, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID:     inPressure.ComputerID,
		SnapshotID:     applyRes.Snapshot.SnapshotID,
		IdempotencyKey: "rb_kv_affine8_1",
		Phase:          "prepare_and_apply_daemon",
		Reason:         "user_manual",
	})
	if err != nil {
		t.Fatalf("RollbackDaemon prepare: %v", err)
	}
	if !slices.Contains(rbPrep.RestoredDaemonKeys, wantKnob) {
		t.Fatalf("expected %s in RestoredDaemonKeys, got %v", wantKnob, rbPrep.RestoredDaemonKeys)
	}
	if got, _ := applier.ReadKnob(wantKnob); got != "off" {
		t.Fatalf("knob %s after rollback = %q, want off", wantKnob, got)
	}
	rbFin, err := exec.RollbackDaemon(context.Background(), RollbackDaemonRequest{
		ComputerID:     inPressure.ComputerID,
		SnapshotID:     applyRes.Snapshot.SnapshotID,
		IdempotencyKey: "rb_kv_affine8_1",
		Phase:          "finalize",
		Reason:         "user_manual",
	})
	if err != nil || rbFin.Snapshot.Status != SnapshotStatusRolledBack {
		t.Fatalf("RollbackDaemon finalize: status=%s err=%v", rbFin.Snapshot.Status, err)
	}
}
