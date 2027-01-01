package provider

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"pgregory.net/rapid"
)

func propProviderRandomCase(rt *rapid.T, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if rapid.Bool().Draw(rt, "upper") {
			b.WriteString(strings.ToUpper(string(r)))
		} else {
			b.WriteString(strings.ToLower(string(r)))
		}
	}
	return b.String()
}

// Regression property test for commit e769aeea6 (operation-sandbox-policy-construction).
func TestPropertyOperationSandboxPolicyConstruction_e769aeea6(t *testing.T) {
	baseDir := t.TempDir()

	rapid.Check(t, func(rt *rapid.T) {
		iterDir, err := os.MkdirTemp(baseDir, "sbx-*")
		if err != nil {
			rt.Fatalf("mkdir iter: %v", err)
		}
		defer os.RemoveAll(iterDir)

		opKind := rapid.SampledFrom([]string{
			"run.start",
			"run.start",
			"run.start",
			operationMCPPrepareKind,
			operationProviderPrepareKind,
			"session.compact",
			"",
		}).Draw(rt, "op_kind")
		prov := rapid.SampledFrom([]string{
			"codex", "claude", "pi", "antigravity",
			"gemini", "cursor", "opencode", "hermes", "dsh", "unknown",
		}).Draw(rt, "provider")
		readOnlySweep := rapid.Bool().Draw(rt, "read_only_sweep")

		// Generate realistic absolute/relative/empty paths.
		workMode := rapid.IntRange(0, 3).Draw(rt, "work_mode")
		var workDir string
		hasTeamHubCLI := false
		switch workMode {
		case 0:
			workDir = ""
		case 1:
			workDir = rapid.SampledFrom([]string{"   ", "relative/workspace", "."}).Draw(rt, "rel_work")
		case 2:
			workDir = filepath.Join(iterDir, "workspace")
			if err := os.MkdirAll(workDir, 0o700); err != nil {
				rt.Fatalf("mkdir workDir: %v", err)
			}
			hasTeamHubCLI = rapid.Bool().Draw(rt, "has_teamhub_cli")
			if hasTeamHubCLI {
				if err := os.MkdirAll(filepath.Join(workDir, ".teamhub", "cli"), 0o700); err != nil {
					rt.Fatalf("mkdir .teamhub/cli: %v", err)
				}
			}
		case 3:
			workDir = filepath.Join(iterDir, "nonexistent-workspace")
		}

		homeMode := rapid.IntRange(0, 3).Draw(rt, "runtime_home_mode")
		var runtimeHome string
		existingCodexFiles := map[string]bool{}
		hasClaudeSettings := false
		switch homeMode {
		case 0:
			runtimeHome = ""
		case 1:
			runtimeHome = rapid.SampledFrom([]string{"  ", "rel/home"}).Draw(rt, "rel_home")
		case 2:
			runtimeHome = filepath.Join(iterDir, "runtime-home")
			if err := os.MkdirAll(runtimeHome, 0o700); err != nil {
				rt.Fatalf("mkdir runtimeHome: %v", err)
			}
			for _, rel := range []string{"config.toml", "hooks.json"} {
				if rapid.Bool().Draw(rt, "codex_"+rel) {
					if err := os.WriteFile(filepath.Join(runtimeHome, rel), []byte("x"), 0o600); err != nil {
						rt.Fatalf("write %s: %v", rel, err)
					}
					existingCodexFiles[rel] = true
				}
			}
			if rapid.Bool().Draw(rt, "codex_rules") {
				if err := os.MkdirAll(filepath.Join(runtimeHome, "rules"), 0o700); err != nil {
					rt.Fatalf("mkdir rules: %v", err)
				}
				existingCodexFiles["rules"] = true
			}
			if rapid.Bool().Draw(rt, "claude_settings") {
				if err := os.MkdirAll(filepath.Join(runtimeHome, ".claude"), 0o700); err != nil {
					rt.Fatalf("mkdir .claude: %v", err)
				}
				if err := os.WriteFile(filepath.Join(runtimeHome, ".claude", "settings.json"), []byte("{}"), 0o600); err != nil {
					rt.Fatalf("write .claude/settings.json: %v", err)
				}
				if err := os.WriteFile(filepath.Join(runtimeHome, "settings.json"), []byte("{}"), 0o600); err != nil {
					rt.Fatalf("write settings.json: %v", err)
				}
				hasClaudeSettings = true
			}
		case 3:
			runtimeHome = filepath.Join(iterDir, "nonexistent-runtime-home")
		}

		opTemp := rapid.SampledFrom([]string{
			"",
			"   ",
			"relative/tmp",
			filepath.Join(iterDir, "op-temp"),
		}).Draw(rt, "op_temp")
		hostHome := rapid.SampledFrom([]string{
			"",
			"relative/host",
			filepath.Join(iterDir, "host-home"),
		}).Draw(rt, "host_home")
		sandboxHelper := rapid.SampledFrom([]string{
			"",
			"/usr/local/bin/linger-computer-daemon",
			filepath.Join(iterDir, "daemon-bin"),
		}).Draw(rt, "sandbox_helper")

		spec := OperationSpec{
			OperationKind:    opKind,
			Provider:         prov,
			WorkingDirectory: workDir,
		}
		policy, opts := buildOperationSandboxPolicy(spec, readOnlySweep, hostHome, runtimeHome, opTemp, sandboxHelper, "", "", nil)

		if !operationUsesRunSandbox(opKind) {
			if policy != nil {
				rt.Fatalf("non-run.start (%q) returned non-nil policy: %+v", opKind, policy)
			}
			if opts.HelperExecutable != "" || len(opts.HelperLeadingArgs) != 0 {
				rt.Fatalf("non-run.start (%q) returned non-empty ApplyOptions: %+v", opKind, opts)
			}
			return
		}

		if opKind == operationProviderPrepareKind || opKind == operationMCPPrepareKind {
			runSpec := spec
			runSpec.OperationKind = "run.start"
			wantPolicy, wantOpts := buildOperationSandboxPolicy(runSpec, readOnlySweep, hostHome, runtimeHome, opTemp, sandboxHelper, "", "", nil)
			if policy == nil || wantPolicy == nil ||
				policy.ReadOnlySweep != wantPolicy.ReadOnlySweep ||
				policy.AllowNetworkOutbound != wantPolicy.AllowNetworkOutbound ||
				!slices.Equal(policy.ReadOnlyPaths, wantPolicy.ReadOnlyPaths) ||
				!slices.Equal(policy.ReadablePaths, wantPolicy.ReadablePaths) ||
				!slices.Equal(policy.WritablePaths, wantPolicy.WritablePaths) ||
				!slices.Equal(policy.DeniedPaths, wantPolicy.DeniedPaths) ||
				!slices.Equal(policy.DeniedUnixSockets, wantPolicy.DeniedUnixSockets) ||
				opts.HelperExecutable != wantOpts.HelperExecutable ||
				!slices.Equal(opts.HelperLeadingArgs, wantOpts.HelperLeadingArgs) ||
				opts.RequireEnforcement != wantOpts.RequireEnforcement {
				rt.Fatalf("%s sandbox policy drifted from run.start:\ngot:  policy=%+v opts=%+v\nwant: policy=%+v opts=%+v", opKind, policy, opts, wantPolicy, wantOpts)
			}
		}

		if policy == nil {
			rt.Fatalf("run.start returned nil policy")
			return
		}
		if err := policy.Validate(); err != nil {
			rt.Fatalf("returned Policy failed Validate(): %v (policy=%+v)", err, policy)
		}
		if policy.ReadOnlySweep != readOnlySweep {
			rt.Fatalf("policy.ReadOnlySweep = %v, want %v", policy.ReadOnlySweep, readOnlySweep)
		}
		if !slices.Equal(policy.DeniedPaths, sandbox.DefaultSensitivePaths(hostHome)) {
			rt.Fatalf("DeniedPaths = %v, want %v", policy.DeniedPaths, sandbox.DefaultSensitivePaths(hostHome))
		}
		if sandboxHelper != "" {
			if opts.HelperExecutable != sandboxHelper || !slices.Equal(opts.HelperLeadingArgs, []string{"sandbox-exec"}) {
				rt.Fatalf("opts = %+v, want HelperExecutable=%q HelperLeadingArgs=[sandbox-exec]", opts, sandboxHelper)
			}
		} else if len(opts.HelperLeadingArgs) != 0 || opts.HelperExecutable != "" {
			rt.Fatalf("empty sandboxHelper produced opts = %+v", opts)
		}

		workIsAbs := workDir != "" && filepath.IsAbs(workDir)
		homeIsAbs := runtimeHome != "" && filepath.IsAbs(runtimeHome)
		tempIsAbs := opTemp != "" && filepath.IsAbs(opTemp)

		if readOnlySweep {
			// WritablePaths must be restricted solely to an absolute operationTempPath.
			var wantWritable []string
			if tempIsAbs {
				wantWritable = []string{opTemp}
			}
			if !slices.Equal(policy.WritablePaths, wantWritable) {
				rt.Fatalf("readOnlySweep WritablePaths = %v, want %v", policy.WritablePaths, wantWritable)
			}
			if workIsAbs {
				if !slices.Contains(policy.ReadOnlyPaths, workDir) {
					rt.Fatalf("readOnlySweep missing absolute WorkingDirectory %q in ReadOnlyPaths %v", workDir, policy.ReadOnlyPaths)
				}
				if slices.Contains(policy.WritablePaths, workDir) {
					rt.Fatalf("readOnlySweep placed WorkingDirectory %q in WritablePaths %v", workDir, policy.WritablePaths)
				}
			}
			if homeIsAbs && (prov == "codex" || prov == "claude") {
				if !slices.Contains(policy.ReadOnlyPaths, runtimeHome) {
					rt.Fatalf("readOnlySweep missing runtimeHome %q in ReadOnlyPaths for %s", runtimeHome, prov)
				}
			}
		} else {
			if workIsAbs && !slices.Contains(policy.WritablePaths, workDir) {
				rt.Fatalf("default mode missing WorkingDirectory %q in WritablePaths %v", workDir, policy.WritablePaths)
			}
			if homeIsAbs && !slices.Contains(policy.WritablePaths, runtimeHome) {
				rt.Fatalf("default mode missing runtimeHome %q in WritablePaths %v", runtimeHome, policy.WritablePaths)
			}
			if tempIsAbs && !slices.Contains(policy.WritablePaths, opTemp) {
				rt.Fatalf("default mode missing operationTemp %q in WritablePaths %v", opTemp, policy.WritablePaths)
			}
			if homeIsAbs && prov == "codex" {
				for _, rel := range []string{"config.toml", "hooks.json", "rules"} {
					candidate := filepath.Join(runtimeHome, rel)
					wantSealed := runtime.GOOS != "linux" && existingCodexFiles[rel]
					if slices.Contains(policy.ReadOnlyPaths, candidate) != wantSealed {
						rt.Fatalf("codex managed file %q in ReadOnlyPaths = %v, want %v (goos=%s)", candidate, slices.Contains(policy.ReadOnlyPaths, candidate), wantSealed, runtime.GOOS)
					}
				}
			}
			if homeIsAbs && prov == "claude" {
				_ = hasClaudeSettings
				claudeSealed := []string{
					filepath.Join(runtimeHome, ".claude", "settings.json"),
					filepath.Join(runtimeHome, ".claude", "settings.local.json"),
					filepath.Join(runtimeHome, "settings.json"),
				}
				switch runtime.GOOS {
				case "darwin", "windows":
					for _, wantSealed := range claudeSealed {
						if !slices.Contains(policy.ReadOnlyPaths, wantSealed) {
							rt.Fatalf("claude settings path %q missing from ReadOnlyPaths %v", wantSealed, policy.ReadOnlyPaths)
						}
					}
				default:
					for _, unexpected := range claudeSealed {
						if slices.Contains(policy.ReadOnlyPaths, unexpected) {
							rt.Fatalf("%s must not add child claude settings path %q to ReadOnlyPaths %v", runtime.GOOS, unexpected, policy.ReadOnlyPaths)
						}
					}
				}
			}
		}

		if workIsAbs {
			cliDir := filepath.Join(workDir, ".teamhub", "cli")
			wantCLISealed := hasTeamHubCLI && (readOnlySweep || runtime.GOOS != "linux")
			if slices.Contains(policy.ReadOnlyPaths, cliDir) != wantCLISealed {
				rt.Fatalf(".teamhub/cli in ReadOnlyPaths = %v, want %v (goos=%s readOnlySweep=%v hasTeamHubCLI=%v)", slices.Contains(policy.ReadOnlyPaths, cliDir), wantCLISealed, runtime.GOOS, readOnlySweep, hasTeamHubCLI)
			}
			for _, goos := range []string{"darwin", "windows", "linux"} {
				gotRO := appendContextWorkspaceReadOnlyPathsForOS(nil, goos, spec, readOnlySweep)
				wantOSCLISealed := hasTeamHubCLI && (readOnlySweep || goos != "linux")
				if slices.Contains(gotRO, cliDir) != wantOSCLISealed {
					rt.Fatalf("appendContextWorkspaceReadOnlyPathsForOS(%s, readOnlySweep=%v) .teamhub/cli = %v, want %v", goos, readOnlySweep, slices.Contains(gotRO, cliDir), wantOSCLISealed)
				}
			}
		}
		if homeIsAbs && native.IsBYORACPRuntime(prov) {
			if readOnlySweep {
				if !slices.Contains(policy.ReadOnlyPaths, runtimeHome) {
					rt.Fatalf("readOnlySweep missing BYOR runtimeHome %q in ReadOnlyPaths for %s: %v", runtimeHome, prov, policy.ReadOnlyPaths)
				}
			} else {
				wantSealed := runtime.GOOS != "linux"
				for _, managed := range localworkspace.BYORManagedReadOnlyPaths(prov, runtimeHome) {
					if slices.Contains(policy.ReadOnlyPaths, managed) != wantSealed {
						rt.Fatalf("BYOR %s managed path %q in ReadOnlyPaths = %v, want %v (goos=%s)", prov, managed, slices.Contains(policy.ReadOnlyPaths, managed), wantSealed, runtime.GOOS)
					}
				}
			}
		}
	})
}

// Regression property test for commit bdee29b37 (daemon-read-only-sweep-runtime-capability-gate).
func TestPropertyReadOnlySweepRuntimeCapabilityGate_bdee29b37(t *testing.T) {
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           "/bin/dsh",
		BridgeVersion:        "1.0.0",
		ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
		ReadOnlySweep:        true,
		PreExecuteRegistered: true,
		Verified:             true,
	})
	t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)

	canonicalHardEnforced := map[string]bool{
		"codex":       true,
		"claude":      true,
		"pi":          true,
		"antigravity": true,
		"dsh":         true,
	}
	canonicalBYOR := map[string]bool{
		"gemini":   true,
		"cursor":   true,
		"opencode": true,
		"hermes":   true,
	}

	rapid.Check(t, func(rt *rapid.T) {
		// AllRuntimeSecurityCapabilities must return a defensively copied 9-runtime table.
		all := AllRuntimeSecurityCapabilities()
		if len(all) != 9 {
			rt.Fatalf("AllRuntimeSecurityCapabilities() len = %d, want 9", len(all))
		}
		mutateIdx := rapid.IntRange(0, len(all)-1).Draw(rt, "mutate_idx")
		origType := all[mutateIdx].RuntimeType
		origEnforced := all[mutateIdx].ReadOnlySweepHardEnforced
		all[mutateIdx].RuntimeType = "mutated-runtime"
		all[mutateIdx].ReadOnlySweepHardEnforced = !origEnforced

		fresh := AllRuntimeSecurityCapabilities()
		if fresh[mutateIdx].RuntimeType != origType || fresh[mutateIdx].ReadOnlySweepHardEnforced != origEnforced {
			rt.Fatalf("AllRuntimeSecurityCapabilities() did not return a defensive copy")
		}

		runtimeType := rapid.OneOf(
			rapid.Map(rapid.SampledFrom([]string{
				"codex", "claude", "pi", "antigravity",
				"gemini", "cursor", "opencode", "hermes", "dsh",
			}), func(base string) string {
				padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(rt, "pad_l")
				padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(rt, "pad_r")
				return padL + propProviderRandomCase(rt, base) + padR
			}),
			rapid.SampledFrom([]string{"", "   ", "\t", "unknown", "agent", "local", "ollama"}),
			rapid.StringMatching(`[a-zA-Z0-9 _.-]{0,16}`),
		).Draw(rt, "runtime_type")

		norm := strings.ToLower(strings.TrimSpace(runtimeType))
		wantKnown := canonicalHardEnforced[norm] || canonicalBYOR[norm]
		wantAllowed := canonicalHardEnforced[norm]

		caps, ok := LookupRuntimeSecurityCapabilities(runtimeType)
		if ok != wantKnown {
			rt.Fatalf("LookupRuntimeSecurityCapabilities(%q) ok = %v, want %v", runtimeType, ok, wantKnown)
		}
		if (ok && caps.ReadOnlySweepHardEnforced) != wantAllowed {
			rt.Fatalf("LookupRuntimeSecurityCapabilities(%q) hardEnforced = %v (ok=%v), want %v", runtimeType, caps.ReadOnlySweepHardEnforced, ok, wantAllowed)
		}

		err := ValidateReadOnlySweepRuntime(runtimeType)
		if wantAllowed {
			if err != nil {
				rt.Fatalf("ValidateReadOnlySweepRuntime(%q) = %v, want nil", runtimeType, err)
			}
		} else {
			if err == nil {
				rt.Fatalf("ValidateReadOnlySweepRuntime(%q) = nil, want error", runtimeType)
			}
			if !errors.Is(err, ErrReadOnlySweepRuntimeUnsupported) {
				rt.Fatalf("ValidateReadOnlySweepRuntime(%q) err=%v does not wrap ErrReadOnlySweepRuntimeUnsupported", runtimeType, err)
			}
			if !strings.Contains(err.Error(), ErrCodeReadOnlySweepRuntimeUnsupported) {
				rt.Fatalf("ValidateReadOnlySweepRuntime(%q) err=%q missing code %q", runtimeType, err.Error(), ErrCodeReadOnlySweepRuntimeUnsupported)
			}
		}
	})
}

// Regression property test for commit bdee29b37 (byor-unrelated-secret-scrubbing).
func TestPropertyBYORUnrelatedSecretScrubbing_bdee29b37(t *testing.T) {
	byorKinds := []string{"gemini", "cursor", "opencode", "hermes", "dsh"}
	alwaysScrubbedList := make([]string, 0, len(byorAlwaysScrubbedSecretKeys))
	for k := range byorAlwaysScrubbedSecretKeys {
		alwaysScrubbedList = append(alwaysScrubbedList, k)
	}
	slices.Sort(alwaysScrubbedList)

	rapid.Check(t, func(rt *rapid.T) {
		providerType := rapid.SampledFrom(byorKinds).Draw(rt, "provider_type")
		ownUpper := map[string]bool{}
		otherBYORUpper := map[string]bool{}
		for _, spec := range native.BYORSpecs {
			for _, k := range spec.APIKeyEnv {
				u := strings.ToUpper(k)
				if spec.Kind == providerType {
					ownUpper[u] = true
				} else {
					otherBYORUpper[u] = true
				}
			}
		}

		vars := map[string]string{}
		// Include subset of own API keys with arbitrary casing.
		for k := range ownUpper {
			if rapid.Bool().Draw(rt, "include_own_"+k) {
				vars[propProviderRandomCase(rt, k)] = "own-secret-" + k
			}
		}
		// Include subset of other BYOR API keys with arbitrary casing.
		for k := range otherBYORUpper {
			if rapid.Bool().Draw(rt, "include_other_"+k) {
				vars[propProviderRandomCase(rt, k)] = "other-secret-" + k
			}
		}
		// Include subset of always-scrubbed keys with arbitrary casing.
		scrubSampleCount := rapid.IntRange(0, 6).Draw(rt, "scrub_count")
		for range scrubSampleCount {
			k := rapid.SampledFrom(alwaysScrubbedList).Draw(rt, "scrub_key")
			vars[propProviderRandomCase(rt, k)] = "blocked-secret"
		}
		// Include arbitrary AWS_* keys with arbitrary casing.
		awsCount := rapid.IntRange(0, 4).Draw(rt, "aws_count")
		for i := range awsCount {
			suffix := rapid.StringMatching(`[A-Z0-9_]{1,10}`).Draw(rt, fmt.Sprintf("aws_suf_%d", i))
			vars[propProviderRandomCase(rt, "AWS_"+suffix)] = "aws-secret"
		}
		// Include unrelated non-secret keys.
		safeCount := rapid.IntRange(0, 6).Draw(rt, "safe_count")
		safeKeys := make(map[string]string, safeCount)
		for i := range safeCount {
			k := propProviderRandomCase(rt, fmt.Sprintf("APP_SAFE_VAR_%d", i))
			v := rapid.StringMatching(`[a-zA-Z0-9:/._-]{0,16}`).Draw(rt, "safe_val")
			vars[k] = v
			safeKeys[k] = v
		}

		snapshot := maps.Clone(vars)
		got := scrubBYORUnrelatedSecrets(providerType, vars)

		if !maps.Equal(vars, snapshot) {
			rt.Fatalf("scrubBYORUnrelatedSecrets mutated caller vars map")
		}

		for k, v := range snapshot {
			upper := strings.ToUpper(k)
			gotVal, kept := got[k]
			switch {
			case ownUpper[upper]:
				if !kept || gotVal != v {
					rt.Fatalf("%s own API key %q dropped or altered: got=%v", providerType, k, got)
				}
			case otherBYORUpper[upper]:
				if kept {
					rt.Fatalf("%s leaked sibling BYOR API key %q", providerType, k)
				}
			case strings.HasPrefix(upper, "AWS_"):
				if kept {
					rt.Fatalf("%s leaked AWS_* key %q", providerType, k)
				}
			default:
				if _, always := byorAlwaysScrubbedSecretKeys[upper]; always {
					if kept {
						rt.Fatalf("%s leaked always-scrubbed key %q", providerType, k)
					}
				} else if !kept || gotVal != v {
					rt.Fatalf("%s dropped unrelated non-secret key %q=%q", providerType, k, v)
				}
			}
		}
		for k, v := range safeKeys {
			if got[k] != v {
				rt.Fatalf("safe key %q=%q missing from scrubbed map", k, v)
			}
		}
	})
}

// Regression property test for commit 6487a2883 (daemon-gateway-diagnostics-byor-not-installed-filter).
func TestPropertyGatewayDiagnosticsBYORNotInstalledFilter_6487a2883(t *testing.T) {
	allTypes := []string{
		"codex", "claude", "pi", "antigravity",
		"gemini", "cursor", "opencode", "hermes", "dsh",
		"custom-runtime",
	}
	allStatuses := []string{
		"ready", "not_installed", "auth_required", "error", "outdated", "",
	}

	rapid.Check(t, func(rt *rapid.T) {
		count := rapid.IntRange(0, 16).Draw(rt, "diag_count")
		obs := make([]RuntimeDiagnostic, count)
		for i := range count {
			obs[i] = RuntimeDiagnostic{
				Type:           rapid.SampledFrom(allTypes).Draw(rt, "rt_type"),
				Status:         rapid.SampledFrom(allStatuses).Draw(rt, "rt_status"),
				Version:        fmt.Sprintf("v1.0.%d", i),
				ExecutablePath: fmt.Sprintf("/bin/rt-%d", i),
			}
		}
		before := slices.Clone(obs)
		got := GatewayDiagnostics(obs)

		// Must not mutate input slice.
		if len(obs) != len(before) {
			rt.Fatalf("input slice length mutated")
		}
		for i := range before {
			if obs[i].Type != before[i].Type || obs[i].Status != before[i].Status || obs[i].Version != before[i].Version {
				rt.Fatalf("input slice mutated at index %d: before=%+v after=%+v", i, before[i], obs[i])
			}
		}

		if len(before) == 0 {
			if len(got) != 0 {
				rt.Fatalf("GatewayDiagnostics(empty) = %+v, want empty", got)
			}
			return
		}

		if len(got) == 0 {
			rt.Fatalf("GatewayDiagnostics returned empty slice for non-empty input %+v", before)
		}

		var wantFiltered []RuntimeDiagnostic
		for _, d := range before {
			drop := d.Status == "not_installed" && (d.Type == "antigravity" || native.IsBYORACPRuntime(d.Type))
			if !drop {
				wantFiltered = append(wantFiltered, d)
			}
		}
		want := wantFiltered
		if len(want) == 0 {
			want = before
		}
		if len(got) != len(want) {
			rt.Fatalf("GatewayDiagnostics len = %d, want %d\ninput=%+v\ngot=%+v", len(got), len(want), before, got)
		}
		for i := range want {
			if got[i].Type != want[i].Type || got[i].Status != want[i].Status || got[i].Version != want[i].Version {
				rt.Fatalf("GatewayDiagnostics[%d] = %+v, want %+v", i, got[i], want[i])
			}
		}
	})
}
