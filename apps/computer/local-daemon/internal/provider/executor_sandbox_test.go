package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestBuildOperationSandboxPolicyIsolatesDesktopBridge(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	bridgeSock := filepath.Join(root, "lx-db-501-0123456789abcdef", "desktop-bridge.sock")

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "claude",
		WorkingDirectory: workDir,
	}

	policy, opts := buildOperationSandboxPolicy(
		spec,
		false,
		hostHome,
		runtimeHome,
		opTemp,
		"",
		stateDir,
		bridgeSock,
		nil,
	)
	if policy == nil {
		t.Fatal("expected non-nil sandbox policy for run.start")
	}
	if opts.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatal("sandbox enforcement requirement did not match the active platform")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("policy.Validate: %v", err)
	}
	for _, wantDenied := range []string{
		bridgeSock,
		filepath.Join(filepath.Dir(bridgeSock), "desktop-bridge.token"),
		filepath.Dir(bridgeSock),
		filepath.Join(stateDir, "desktop-bridge.sock"),
		filepath.Join(stateDir, "desktop-bridge.token"),
	} {
		if !slices.Contains(policy.DeniedPaths, wantDenied) {
			t.Fatalf("policy.DeniedPaths missing %q: %v", wantDenied, policy.DeniedPaths)
		}
	}
	for _, wantSock := range []string{
		bridgeSock,
		filepath.Join(stateDir, "desktop-bridge.sock"),
	} {
		if !slices.Contains(policy.DeniedUnixSockets, wantSock) {
			t.Fatalf("policy.DeniedUnixSockets missing %q: %v", wantSock, policy.DeniedUnixSockets)
		}
	}
}

func TestBuildOperationSandboxPolicyGatewayIsolatesGitConfigAndLease(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	xdg := filepath.Join(root, "xdg")
	leaseConfig := filepath.Join(root, "lease", "gitconfig", "config")
	authHeader := filepath.Join(root, "lease", "auth-header")
	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workDir,
		Environment:      map[string]string{"XDG_CONFIG_HOME": xdg},
		GitGateway: &GitGatewayBinding{
			GlobalConfigPath: leaseConfig,
			AuthHeaderPath:   authHeader,
		},
	}
	gatewayDeniedPaths := []string{
		filepath.Join(hostHome, ".gitconfig"),
		filepath.Join(hostHome, ".config", "git", "config"),
		filepath.Join(xdg, "git", "config"),
	}
	if runtime.GOOS != "windows" {
		gatewayDeniedPaths = append(gatewayDeniedPaths, "/etc/gitconfig")
	}
	if runtime.GOOS == "darwin" {
		gatewayDeniedPaths = append(gatewayDeniedPaths,
			"/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig",
			"/usr/local/etc/gitconfig",
			"/opt/homebrew/etc/gitconfig",
		)
	}
	normal, _ := buildOperationSandboxPolicy(OperationSpec{OperationKind: "run.start", Provider: "codex"}, false, hostHome, runtimeHome, opTemp, "", "", "", nil)
	for _, path := range gatewayDeniedPaths {
		if slices.Contains(normal.DeniedPaths, path) {
			t.Fatalf("non-gateway policy denies gateway-only git config %q: %v", path, normal.DeniedPaths)
		}
	}
	policy, _ := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", "", "", nil)
	if policy == nil {
		t.Fatal("expected gateway sandbox policy")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("gateway policy.Validate: %v", err)
	}
	for _, path := range gatewayDeniedPaths {
		if !slices.Contains(policy.DeniedPaths, path) {
			t.Fatalf("gateway policy missing denied git config %q: %v", path, policy.DeniedPaths)
		}
	}
	if !slices.Contains(policy.WritablePaths, filepath.Dir(leaseConfig)) {
		t.Fatalf("gateway policy missing writable lease config dir %q: %v", filepath.Dir(leaseConfig), policy.WritablePaths)
	}
	if !slices.Contains(policy.ReadOnlyPaths, authHeader) {
		t.Fatalf("gateway policy missing readable auth header %q: %v", authHeader, policy.ReadOnlyPaths)
	}
}

func TestBuildOperationSandboxPolicyAntigravityReadOnlySweep(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		WorkingDirectory: workDir,
	}

	policy, opts := buildOperationSandboxPolicy(
		spec,
		true,
		hostHome,
		runtimeHome,
		opTemp,
		"",
		stateDir,
		"",
		nil,
	)
	if policy == nil || !policy.ReadOnlySweep {
		t.Fatalf("expected ReadOnlySweep policy, got %+v", policy)
	}
	if opts.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatal("sandbox enforcement requirement did not match the active platform")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("policy.Validate: %v", err)
	}
	for _, wantRO := range []string{workDir, runtimeHome} {
		if !slices.Contains(policy.ReadOnlyPaths, wantRO) {
			t.Fatalf("policy.ReadOnlyPaths missing %q: %v", wantRO, policy.ReadOnlyPaths)
		}
	}
	if !slices.Equal(policy.WritablePaths, []string{opTemp}) {
		t.Fatalf("policy.WritablePaths = %v, want [%s]", policy.WritablePaths, opTemp)
	}
}

func TestClassifyAntigravityEarlyExitAsExecutionFailed(t *testing.T) {
	exitCode := 1
	diag := native.RuntimeFailureDiagnostics{ExitCode: &exitCode}
	classified := ClassifyExecutionFailure("antigravity", "1.5.30", "failed", "", diag)
	if classified.Code != "execution_failed" || classified.RuntimeType != "antigravity" || classified.RuntimeVersion != "1.5.30" {
		t.Fatalf("classified = %+v, want code=execution_failed runtime_type=antigravity runtime_version=1.5.30", classified)
	}
	detail := FormatFailureDetail("Antigravity exited before ACP handshake completed", diag)
	if detail != "Antigravity exited before ACP handshake completed (exit code 1)" {
		t.Fatalf("FormatFailureDetail = %q", detail)
	}
}

func TestAppendCodexManagedReadOnlyPathsCrossOSMatrix(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	rulesDir := filepath.Join(runtimeHome, "rules")
	assetsDir := filepath.Join(runtimeHome, ".linger-config")
	for _, dir := range []string{hostHome, workDir, opTemp, rulesDir, assetsDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	configToml := filepath.Join(runtimeHome, "config.toml")
	hooksJSON := filepath.Join(runtimeHome, "hooks.json")
	for _, file := range []string{configToml, hooksJSON} {
		if err := os.WriteFile(file, []byte("# fixture\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	expected := []string{configToml, hooksJSON, rulesDir, assetsDir}
	externalRO := filepath.Join(root, "external-ro")
	if err := os.MkdirAll(externalRO, 0o700); err != nil {
		t.Fatal(err)
	}

	for _, goos := range []string{"darwin", "windows"} {
		t.Run(goos+"_seals_existing_codex_assets", func(t *testing.T) {
			got := appendCodexManagedReadOnlyPaths([]string{externalRO}, goos, runtimeHome)
			for _, want := range append([]string{externalRO}, expected...) {
				if !slices.Contains(got, want) {
					t.Fatalf("goos=%s ReadOnlyPaths missing %q: %v", goos, want, got)
				}
			}
			if slices.Contains(got, runtimeHome) {
				t.Fatalf("goos=%s must not seal writable runtimeHome %q: %v", goos, runtimeHome, got)
			}
			// Deduplicate when called again with already-present paths.
			dedup := appendCodexManagedReadOnlyPaths(got, goos, runtimeHome)
			if !slices.Equal(dedup, got) {
				t.Fatalf("goos=%s duplicated entries: got %v, want %v", goos, dedup, got)
			}
		})
	}

	t.Run("linux_skips_per_file_codex_assets_under_writable_home", func(t *testing.T) {
		base := []string{externalRO}
		got := appendCodexManagedReadOnlyPaths(base, "linux", runtimeHome)
		if !slices.Equal(got, base) {
			t.Fatalf("goos=linux modified ReadOnlyPaths: got %v, want %v", got, base)
		}
		for _, unexpected := range expected {
			if slices.Contains(got, unexpected) {
				t.Fatalf("goos=linux must not add child path %q to ReadOnlyPaths: %v", unexpected, got)
			}
		}
	})

	t.Run("invalid_or_empty_runtime_home_is_noop", func(t *testing.T) {
		base := []string{externalRO}
		for _, bad := range []string{"", "   ", "relative/codex", string(os.PathSeparator)} {
			got := appendCodexManagedReadOnlyPaths(base, "darwin", bad)
			if !slices.Equal(got, base) {
				t.Fatalf("runtimeHome=%q modified ReadOnlyPaths: got %v, want %v", bad, got, base)
			}
		}
	})

	t.Run("read_only_sweep_and_host_codex_denial_hold_on_host_os", func(t *testing.T) {
		spec := OperationSpec{
			OperationKind:    "run.start",
			Provider:         "codex",
			WorkingDirectory: workDir,
		}
		hostCodex := filepath.Join(hostHome, ".codex")
		normalPolicy, _ := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", "", "", nil)
		if !slices.Contains(normalPolicy.DeniedPaths, hostCodex) {
			t.Fatalf("normal policy DeniedPaths missing host %q: %v", hostCodex, normalPolicy.DeniedPaths)
		}
		sweepPolicy, _ := buildOperationSandboxPolicy(spec, true, hostHome, runtimeHome, opTemp, "", "", "", nil)
		if !slices.Contains(sweepPolicy.ReadOnlyPaths, runtimeHome) {
			t.Fatalf("readOnlySweep policy ReadOnlyPaths missing runtimeHome %q: %v", runtimeHome, sweepPolicy.ReadOnlyPaths)
		}
		if !slices.Contains(sweepPolicy.DeniedPaths, hostCodex) {
			t.Fatalf("readOnlySweep policy DeniedPaths missing host %q: %v", hostCodex, sweepPolicy.DeniedPaths)
		}
	})
}

func TestBuildOperationSandboxPolicyCodexProjectedAssetsAndSharedTask(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	assetsDir := filepath.Join(runtimeHome, ".linger-config")
	opTemp := filepath.Join(root, "op-temp")
	sharedWritable := filepath.Join(root, "shared-tasks", "task-1")
	sharedReadable := filepath.Join(root, "shared-tasks")
	for _, dir := range []string{hostHome, workDir, assetsDir, opTemp, sharedWritable} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	configToml := filepath.Join(runtimeHome, "config.toml")
	if err := os.WriteFile(configToml, []byte("model = \"gpt-5.4\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workDir,
		SharedTask: SharedTaskAccess{
			WritableTaskRoot:  sharedWritable,
			ReadableTasksRoot: sharedReadable,
		},
	}

	policy, _ := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", "", "", nil)
	if policy == nil {
		t.Fatal("expected non-nil sandbox policy")
	}
	if runtime.GOOS == "linux" {
		if slices.Contains(policy.ReadOnlyPaths, assetsDir) || slices.Contains(policy.ReadOnlyPaths, configToml) {
			t.Fatalf("linux policy.ReadOnlyPaths must not include per-file Codex assets inside writable CODEX_HOME: %v", policy.ReadOnlyPaths)
		}
	} else {
		if !slices.Contains(policy.ReadOnlyPaths, assetsDir) || !slices.Contains(policy.ReadOnlyPaths, configToml) {
			t.Fatalf("policy.ReadOnlyPaths missing Codex projected assets: %v", policy.ReadOnlyPaths)
		}
	}
	if !slices.Contains(policy.DeniedPaths, filepath.Join(hostHome, ".codex")) {
		t.Fatalf("policy.DeniedPaths missing host .codex: %v", policy.DeniedPaths)
	}
	if !slices.Contains(policy.WritablePaths, sharedWritable) {
		t.Fatalf("policy.WritablePaths missing SharedTask.WritableTaskRoot %q: %v", sharedWritable, policy.WritablePaths)
	}
	if !slices.Contains(policy.ReadablePaths, sharedReadable) {
		t.Fatalf("policy.ReadablePaths missing SharedTask.ReadableTasksRoot %q: %v", sharedReadable, policy.ReadablePaths)
	}

	sweepPolicy, _ := buildOperationSandboxPolicy(spec, true, hostHome, runtimeHome, opTemp, "", "", "", nil)
	if !slices.Contains(sweepPolicy.ReadOnlyPaths, runtimeHome) {
		t.Fatalf("readOnlySweep must seal entire Codex runtimeHome %q: %v", runtimeHome, sweepPolicy.ReadOnlyPaths)
	}
	if slices.Contains(sweepPolicy.WritablePaths, sharedWritable) {
		t.Fatalf("readOnlySweep must not grant writable SharedTask.WritableTaskRoot: %v", sweepPolicy.WritablePaths)
	}
}

func TestBuildOperationSandboxPolicySealsManagedRuntimeToolsReadOnly(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	teamhubBin := filepath.Join(root, "store", "teamhub-cli")
	nodeBin := filepath.Join(root, "desktop", "node", "bin", "node")
	toolsNodeBin := filepath.Join(root, "LingerX.app", "Contents", "MacOS", "LingerX")
	codexWrapper := filepath.Join(root, "bin", "codex")
	webAccessConfig := filepath.Join(stateDir, "runtime", "web-access.json")

	for _, dir := range []string{
		hostHome,
		workDir,
		runtimeHome,
		opTemp,
		teamhubBin,
		filepath.Dir(nodeBin),
		filepath.Dir(toolsNodeBin),
		filepath.Dir(codexWrapper),
		filepath.Dir(webAccessConfig),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []string{nodeBin, toolsNodeBin, codexWrapper, webAccessConfig} {
		if err := os.WriteFile(file, []byte("fixture"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		ExecutablePath:   codexWrapper,
		WorkingDirectory: workDir,
		TeamHubCLIBin:    teamhubBin,
		Environment: map[string]string{
			"LINGER_CLI_NODE_PATH":     nodeBin,
			"LINGER_TOOLS_NODE_PATH":   toolsNodeBin,
			"LINGER_WEB_ACCESS_CONFIG": webAccessConfig,
		},
	}

	policy, opts := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", stateDir, "", nil)
	if policy == nil {
		t.Fatal("expected non-nil sandbox policy for codex run.start")
	}
	if opts.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatal("sandbox enforcement requirement did not match active platform")
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("policy.Validate: %v", err)
	}
	for _, wantRO := range []string{
		codexWrapper,
		teamhubBin,
		nodeBin,
		toolsNodeBin,
		filepath.Join(root, "LingerX.app", "Contents"),
		webAccessConfig,
	} {
		if !slices.Contains(policy.ReadOnlyPaths, wantRO) {
			t.Fatalf("policy.ReadOnlyPaths missing %q: %v", wantRO, policy.ReadOnlyPaths)
		}
	}
	if !slices.Contains(policy.DeniedPaths, filepath.Join(hostHome, ".codex")) {
		t.Fatalf("policy.DeniedPaths must keep denying host ~/.codex: %v", policy.DeniedPaths)
	}
}

func TestBuildOperationSandboxPolicyPrepareMatchesRunStart(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	bridgeSock := filepath.Join(stateDir, "desktop-bridge.sock")
	for _, dir := range []string{hostHome, workDir, runtimeHome, opTemp, stateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	for _, prov := range []string{"antigravity", "codex", "claude", "pi"} {
		t.Run(prov, func(t *testing.T) {
			runSpec := OperationSpec{
				OperationKind:    "run.start",
				Provider:         prov,
				WorkingDirectory: workDir,
			}
			runPolicy, runOpts := buildOperationSandboxPolicy(runSpec, false, hostHome, runtimeHome, opTemp, "", stateDir, bridgeSock, nil)
			if runPolicy == nil {
				t.Fatalf("%s run.start returned nil policy", prov)
			}

			for _, prepareKind := range []string{operationProviderPrepareKind, operationMCPPrepareKind} {
				prepSpec := runSpec
				prepSpec.OperationKind = prepareKind
				prepPolicy, prepOpts := buildOperationSandboxPolicy(prepSpec, false, hostHome, runtimeHome, opTemp, "", stateDir, bridgeSock, nil)
				if prepPolicy == nil {
					t.Fatalf("%s %s returned nil sandbox policy (would mask Seatbelt regressions)", prov, prepareKind)
				}
				if prepPolicy.ReadOnlySweep != runPolicy.ReadOnlySweep ||
					prepPolicy.AllowNetworkOutbound != runPolicy.AllowNetworkOutbound ||
					!slices.Equal(prepPolicy.ReadOnlyPaths, runPolicy.ReadOnlyPaths) ||
					!slices.Equal(prepPolicy.ReadablePaths, runPolicy.ReadablePaths) ||
					!slices.Equal(prepPolicy.WritablePaths, runPolicy.WritablePaths) ||
					!slices.Equal(prepPolicy.DeniedPaths, runPolicy.DeniedPaths) ||
					!slices.Equal(prepPolicy.DeniedUnixSockets, runPolicy.DeniedUnixSockets) {
					t.Fatalf("%s %s policy mismatch:\ngot:  %+v\nwant: %+v", prov, prepareKind, prepPolicy, runPolicy)
				}
				if prepOpts.RequireEnforcement != runOpts.RequireEnforcement ||
					prepOpts.HelperExecutable != runOpts.HelperExecutable ||
					!slices.Equal(prepOpts.HelperLeadingArgs, runOpts.HelperLeadingArgs) {
					t.Fatalf("%s %s opts mismatch:\ngot:  %+v\nwant: %+v", prov, prepareKind, prepOpts, runOpts)
				}
			}
		})
	}

	compactPolicy, compactOpts := buildOperationSandboxPolicy(OperationSpec{
		OperationKind:    "session.compact",
		Provider:         "antigravity",
		WorkingDirectory: workDir,
	}, false, hostHome, runtimeHome, opTemp, "", stateDir, bridgeSock, nil)
	if compactPolicy != nil || compactOpts.RequireEnforcement {
		t.Fatalf("session.compact should not receive a run sandbox policy: policy=%+v opts=%+v", compactPolicy, compactOpts)
	}
}

func TestExecutorPrepareProviderPassesSandboxPolicyToBackend(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	stateDir := filepath.Join(root, "state")
	bridgeSock := filepath.Join(stateDir, "desktop-bridge.sock")
	for _, dir := range []string{hostHome, workDir, stateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	var captured native.Profile
	var specs []native.RunSpec
	executor := Executor{
		TempBase:            filepath.Join(root, "temp-base"),
		StateDirectory:      stateDir,
		DesktopBridgeSocket: bridgeSock,
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			captured = profile
			return sequenceBackend{specs: &specs, runs: []*native.Run{
				finishedRun(native.Outcome{Status: "completed", Parked: true}),
			}}, nil
		},
	}

	res, err := executor.PrepareProvider(t.Context(), OperationSpec{
		Provider:         "antigravity",
		ExecutablePath:   "/bin/agy",
		WorkingDirectory: workDir,
		Environment:      map[string]string{"HOME": hostHome},
	})
	if err != nil || !res.PreparedParked {
		t.Fatalf("PrepareProvider = %+v, err=%v; want parked completion", res, err)
	}
	if len(specs) != 1 || !specs[0].PrepareOnly || specs[0].WarmMCP {
		t.Fatalf("PrepareProvider specs = %+v, want single provider prepare", specs)
	}
	if captured.SandboxPolicy == nil {
		t.Fatal("PrepareProvider did not pass SandboxPolicy to backend")
	}
	if captured.SandboxApplyOptions.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatalf("PrepareProvider RequireEnforcement = %v, want %v", captured.SandboxApplyOptions.RequireEnforcement, runtime.GOOS == "darwin")
	}
	if !slices.Contains(captured.SandboxPolicy.WritablePaths, workDir) {
		t.Fatalf("PrepareProvider WritablePaths missing workspace %q: %v", workDir, captured.SandboxPolicy.WritablePaths)
	}
	if !slices.Contains(captured.SandboxPolicy.DeniedPaths, filepath.Join(hostHome, ".ssh")) {
		t.Fatalf("PrepareProvider DeniedPaths missing ~/.ssh: %v", captured.SandboxPolicy.DeniedPaths)
	}
	if !slices.Contains(captured.SandboxPolicy.DeniedUnixSockets, bridgeSock) {
		t.Fatalf("PrepareProvider DeniedUnixSockets missing bridgeSock %q: %v", bridgeSock, captured.SandboxPolicy.DeniedUnixSockets)
	}

	// Verify PrepareMCP also passes the identical SandboxPolicy contract.
	captured = native.Profile{}
	specs = nil
	if _, err := executor.PrepareMCP(t.Context(), OperationSpec{
		Provider:         "codex",
		ExecutablePath:   "/bin/codex",
		WorkingDirectory: workDir,
		Environment:      map[string]string{"HOME": hostHome},
	}); err != nil {
		t.Fatalf("PrepareMCP: %v", err)
	}
	if captured.SandboxPolicy == nil {
		t.Fatal("PrepareMCP did not pass SandboxPolicy to backend")
	}
	if captured.SandboxApplyOptions.RequireEnforcement != (runtime.GOOS == "darwin") {
		t.Fatalf("PrepareMCP RequireEnforcement = %v, want %v", captured.SandboxApplyOptions.RequireEnforcement, runtime.GOOS == "darwin")
	}
	if !slices.Contains(captured.SandboxPolicy.DeniedPaths, filepath.Join(hostHome, ".codex")) {
		t.Fatalf("PrepareMCP DeniedPaths missing ~/.codex: %v", captured.SandboxPolicy.DeniedPaths)
	}
}

func TestAppendBYORManagedReadOnlyPathsCrossOSMatrix(t *testing.T) {
	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "workspace")
	runtimeHome := filepath.Join(root, "runtime-home")
	opTemp := filepath.Join(root, "op-temp")
	externalRO := filepath.Join(root, "external-ro")
	for _, dir := range []string{hostHome, workDir, runtimeHome, opTemp, externalRO} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	byorProviders := []string{"gemini", "cursor", "opencode", "hermes", "dsh"}
	for _, prov := range byorProviders {
		expected := localworkspace.BYORManagedReadOnlyPaths(prov, runtimeHome)
		if len(expected) == 0 {
			t.Fatalf("BYORManagedReadOnlyPaths(%q) unexpectedly empty", prov)
		}

		for _, goos := range []string{"darwin", "windows"} {
			t.Run(prov+"_"+goos+"_seals_managed_configs", func(t *testing.T) {
				got := appendBYORManagedReadOnlyPaths([]string{externalRO}, goos, prov, runtimeHome)
				for _, want := range append([]string{externalRO}, expected...) {
					if !slices.Contains(got, want) {
						t.Fatalf("provider=%s goos=%s ReadOnlyPaths missing %q: %v", prov, goos, want, got)
					}
				}
				if slices.Contains(got, runtimeHome) {
					t.Fatalf("provider=%s goos=%s must not seal writable runtimeHome %q: %v", prov, goos, runtimeHome, got)
				}
				dedup := appendBYORManagedReadOnlyPaths(got, goos, prov, runtimeHome)
				if !slices.Equal(dedup, got) {
					t.Fatalf("provider=%s goos=%s duplicated entries: got %v, want %v", prov, goos, dedup, got)
				}
			})
		}

		t.Run(prov+"_linux_skips_per_file_configs_under_writable_home", func(t *testing.T) {
			base := []string{externalRO}
			got := appendBYORManagedReadOnlyPaths(base, "linux", prov, runtimeHome)
			if !slices.Equal(got, base) {
				t.Fatalf("provider=%s goos=linux modified ReadOnlyPaths: got %v, want %v", prov, got, base)
			}
			for _, unexpected := range expected {
				if slices.Contains(got, unexpected) {
					t.Fatalf("provider=%s goos=linux must not add child path %q to ReadOnlyPaths: %v", prov, unexpected, got)
				}
			}
		})

		t.Run(prov+"_read_only_sweep_seals_entire_runtime_home", func(t *testing.T) {
			spec := OperationSpec{
				OperationKind:    "run.start",
				Provider:         prov,
				WorkingDirectory: workDir,
			}
			sweepPolicy, _ := buildOperationSandboxPolicy(spec, true, hostHome, runtimeHome, opTemp, "", "", "", nil)
			if sweepPolicy == nil {
				t.Fatalf("provider=%s sweep returned nil policy", prov)
			}
			if !slices.Contains(sweepPolicy.ReadOnlyPaths, runtimeHome) {
				t.Fatalf("provider=%s readOnlySweep ReadOnlyPaths missing runtimeHome %q: %v", prov, runtimeHome, sweepPolicy.ReadOnlyPaths)
			}
			if slices.Contains(sweepPolicy.WritablePaths, runtimeHome) {
				t.Fatalf("provider=%s readOnlySweep must not place runtimeHome %q in WritablePaths: %v", prov, runtimeHome, sweepPolicy.WritablePaths)
			}
			if !slices.Contains(sweepPolicy.DeniedPaths, filepath.Join(hostHome, ".ssh")) {
				t.Fatalf("provider=%s readOnlySweep DeniedPaths missing ~/.ssh: %v", prov, sweepPolicy.DeniedPaths)
			}
		})
	}

	t.Run("invalid_or_empty_runtime_home_is_noop", func(t *testing.T) {
		base := []string{externalRO}
		for _, bad := range []string{"", "   ", "relative/byor", string(os.PathSeparator)} {
			got := appendBYORManagedReadOnlyPaths(base, "darwin", "gemini", bad)
			if !slices.Equal(got, base) {
				t.Fatalf("runtimeHome=%q modified ReadOnlyPaths: got %v, want %v", bad, got, base)
			}
		}
	})
}

func TestDSHReadOnlyStageOutsideOperationTempAndCleanup(t *testing.T) {
	isSameOrWithin := func(candidate, parent string) bool {
		cleanCand := filepath.Clean(candidate)
		cleanParent := filepath.Clean(parent)
		if cleanCand == cleanParent {
			return true
		}
		return strings.HasPrefix(cleanCand, cleanParent+string(os.PathSeparator))
	}

	for _, readOnlySweep := range []bool{false, true} {
		mode := "normal"
		if readOnlySweep {
			mode = "read_only_sweep"
		}
		t.Run(mode+"_stages_sibling_ro_dir_and_cleans_up", func(t *testing.T) {
			root := t.TempDir()
			hostHome := filepath.Join(root, "home")
			workDir := filepath.Join(root, "workspace")
			tempBase := filepath.Join(root, "temp-base")
			runtimeHomes := filepath.Join(root, "runtime-homes")
			stateDir := filepath.Join(root, "state")
			for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes, stateDir} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			fakeDSH := filepath.Join(root, "fake-dsh")
			if err := os.WriteFile(fakeDSH, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			if readOnlySweep {
				localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
					BinaryPath:           fakeDSH,
					BridgeVersion:        localworkspace.DSHBridgeVersion,
					ProtocolVersion:      localworkspace.DSHBridgeProtocolVersion,
					ReadOnlySweep:        true,
					PreExecuteRegistered: true,
					Verified:             true,
				})
				t.Cleanup(localworkspace.ResetDSHBridgeVerificationForTest)
			}

			var captured native.Profile
			var stageDirAtStart string
			var patchPathAtStart string
			var bridgePathAtStart string
			var opTempAtStart string
			execInst := Executor{
				TempBase:        tempBase,
				RuntimeHomeRoot: runtimeHomes,
				StateDirectory:  stateDir,
				NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
					captured = profile
					patchPathAtStart = profile.Env[localworkspace.DSHOverlayPatchEnvKey]
					bridgePathAtStart = profile.Env[localworkspace.DSHBridgeModuleEnvKey]
					opTempAtStart = profile.Env["TMPDIR"]
					stageDirAtStart = filepath.Dir(patchPathAtStart)
					if runtime.GOOS != "windows" {
						dirInfo, statErr := os.Stat(stageDirAtStart)
						if statErr != nil {
							return nil, statErr
						}
						if dirInfo.Mode().Perm() != 0o700 {
							t.Errorf("dsh stage dir perm = %o, want 0700", dirInfo.Mode().Perm())
						}
						for _, p := range []string{patchPathAtStart, bridgePathAtStart} {
							info, pErr := os.Stat(p)
							if pErr != nil {
								return nil, pErr
							}
							if info.Mode().Perm() != 0o400 {
								t.Errorf("dsh staged file %q perm = %o, want 0400", p, info.Mode().Perm())
							}
						}
					}
					events := make(chan native.Event)
					close(events)
					outcomes := make(chan native.Outcome, 1)
					outcomes <- native.Outcome{Status: "completed", Output: "ok"}
					close(outcomes)
					return fakeBackend{session: &native.Run{Events: events, Outcome: outcomes}}, nil
				},
			}

			env := map[string]string{
				"HOME":             hostHome,
				"USERPROFILE":      hostHome,
				"DEEPSEEK_API_KEY": "sk-test-only",
			}
			if readOnlySweep {
				env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
			}
			execution, err := execInst.Start(context.Background(), OperationSpec{
				OperationKind:    "run.start",
				Provider:         "dsh",
				ExecutablePath:   fakeDSH,
				WorkingDirectory: workDir,
				Prompt:           "hi",
				TenantID:         "t-dsh-stage",
				OwnerActorID:     "u-dsh-stage",
				AgentID:          "a-dsh-stage",
				ScopeID:          "s-dsh-stage-" + mode,
				Environment:      env,
			}, func(context.Context, protocol.Event) error { return nil })
			if err != nil {
				t.Fatalf("Executor.Start(dsh, %s): %v", mode, err)
			}
			res := <-execution.Result
			if res.Status != "completed" {
				t.Fatalf("unexpected result: %+v", res)
			}

			if patchPathAtStart == "" || bridgePathAtStart == "" || opTempAtStart == "" {
				t.Fatalf("expected non-empty patch=%q bridge=%q opTemp=%q", patchPathAtStart, bridgePathAtStart, opTempAtStart)
			}
			if filepath.Dir(bridgePathAtStart) != stageDirAtStart {
				t.Fatalf("bridge dir %q != patch dir %q", filepath.Dir(bridgePathAtStart), stageDirAtStart)
			}
			if isSameOrWithin(stageDirAtStart, opTempAtStart) {
				t.Fatalf("dsh read-only stage dir %q must be strictly outside $TMPDIR %q", stageDirAtStart, opTempAtStart)
			}
			if isSameOrWithin(opTempAtStart, stageDirAtStart) {
				t.Fatalf("$TMPDIR %q must not be inside dsh read-only stage dir %q", opTempAtStart, stageDirAtStart)
			}
			if dshHome := captured.Env["DSH_HOME"]; dshHome != "" && isSameOrWithin(stageDirAtStart, filepath.Dir(dshHome)) {
				t.Fatalf("dsh read-only stage dir %q must be strictly outside RuntimeHome %q", stageDirAtStart, filepath.Dir(dshHome))
			}
			if captured.SandboxPolicy == nil {
				t.Fatal("expected non-nil SandboxPolicy")
			}
			for _, wantRO := range []string{stageDirAtStart, patchPathAtStart, bridgePathAtStart} {
				if !slices.Contains(captured.SandboxPolicy.ReadOnlyPaths, wantRO) {
					t.Fatalf("SandboxPolicy.ReadOnlyPaths missing %q: %v", wantRO, captured.SandboxPolicy.ReadOnlyPaths)
				}
			}
			if !slices.Contains(captured.SandboxPolicy.WritablePaths, opTempAtStart) {
				t.Fatalf("SandboxPolicy.WritablePaths missing $TMPDIR %q: %v", opTempAtStart, captured.SandboxPolicy.WritablePaths)
			}
			for _, ro := range captured.SandboxPolicy.ReadOnlyPaths {
				if isSameOrWithin(ro, opTempAtStart) {
					t.Fatalf("SandboxPolicy.ReadOnlyPaths entry %q must not be inside writable $TMPDIR %q", ro, opTempAtStart)
				}
			}
			// Both the staging dir and OperationTemp must be removed after completion.
			for _, gone := range []string{stageDirAtStart, patchPathAtStart, bridgePathAtStart, opTempAtStart} {
				if _, statErr := os.Lstat(gone); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("expected %q to be cleaned up after completion, lstat err = %v", gone, statErr)
				}
			}
		})
	}

	t.Run("error_and_cancel_paths_clean_up_dsh_ro_stage", func(t *testing.T) {
		root := t.TempDir()
		hostHome := filepath.Join(root, "home")
		workDir := filepath.Join(root, "workspace")
		tempBase := filepath.Join(root, "temp-base")
		runtimeHomes := filepath.Join(root, "runtime-homes")
		for _, dir := range []string{hostHome, workDir, tempBase, runtimeHomes} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}

		// 1. Error path (NewBackend returns error).
		var errStageDir, errOpTemp string
		errExec := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				errStageDir = filepath.Dir(profile.Env[localworkspace.DSHOverlayPatchEnvKey])
				errOpTemp = profile.Env["TMPDIR"]
				if _, statErr := os.Stat(errStageDir); statErr != nil {
					t.Errorf("expected stage dir %q to exist inside NewBackend: %v", errStageDir, statErr)
				}
				return nil, errors.New("backend create failed")
			},
		}
		_, err := errExec.Start(context.Background(), OperationSpec{
			OperationKind:    "run.start",
			Provider:         "dsh",
			ExecutablePath:   "/bin/dsh",
			WorkingDirectory: workDir,
			Prompt:           "hi",
			TenantID:         "t-err",
			OwnerActorID:     "u-err",
			AgentID:          "a-err",
			ScopeID:          "s-err",
			Environment:      map[string]string{"HOME": hostHome, "DEEPSEEK_API_KEY": "sk-test"},
		}, func(context.Context, protocol.Event) error { return nil })
		if err == nil || !strings.Contains(err.Error(), "backend create failed") {
			t.Fatalf("expected backend create error, got %v", err)
		}
		for _, gone := range []string{errStageDir, errOpTemp} {
			if gone == "" {
				t.Fatal("expected captured stage dir and opTemp on error path")
			}
			if _, statErr := os.Lstat(gone); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("expected %q cleaned up after NewBackend error, lstat err = %v", gone, statErr)
			}
		}

		// 2. Cancel path (context cancelled while run is active).
		started := make(chan struct{})
		var cancelStageDir, cancelOpTemp string
		cancelCtx, cancel := context.WithCancel(context.Background())
		defer cancel()
		cancelExec := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				cancelStageDir = filepath.Dir(profile.Env[localworkspace.DSHOverlayPatchEnvKey])
				cancelOpTemp = profile.Env["TMPDIR"]
				return contractCancelBackend{started: started, profile: profile}, nil
			},
		}
		execHandle, err := cancelExec.Start(cancelCtx, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "dsh",
			ExecutablePath:   "/bin/dsh",
			WorkingDirectory: workDir,
			Prompt:           "hi",
			Timeout:          5 * time.Second,
			TenantID:         "t-cancel",
			OwnerActorID:     "u-cancel",
			AgentID:          "a-cancel",
			ScopeID:          "s-cancel",
			Environment:      map[string]string{"HOME": hostHome, "DEEPSEEK_API_KEY": "sk-test"},
		}, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Executor.Start(dsh, cancel): %v", err)
		}
		<-started
		cancel()
		select {
		case res := <-execHandle.Result:
			if res.Status != "aborted" {
				t.Fatalf("cancel result = %+v, want aborted", res)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("cancelled dsh run timed out")
		}
		for _, gone := range []string{cancelStageDir, cancelOpTemp} {
			if gone == "" {
				t.Fatal("expected captured stage dir and opTemp on cancel path")
			}
			if _, statErr := os.Lstat(gone); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("expected %q cleaned up after cancellation, lstat err = %v", gone, statErr)
			}
		}
	})

	t.Run("retain_process_temp_keeps_both_op_temp_and_dsh_stage_until_released", func(t *testing.T) {
		tempBase := filepath.Join(t.TempDir(), "temp-base")
		opTemp, err := localworkspace.PrepareOperationTemp(tempBase)
		if err != nil {
			t.Fatal(err)
		}
		stage, err := prepareDSHReadOnlyStage(opTemp.Path, tempBase, "")
		if err != nil {
			_ = opTemp.Close()
			t.Fatal(err)
		}
		if isSameOrWithin(stage.Path(), opTemp.Path) || isSameOrWithin(opTemp.Path, stage.Path()) {
			t.Fatalf("stage %q and opTemp %q must be disjoint siblings", stage.Path(), opTemp.Path)
		}
		retain := combineRetainProcessTemps(opTemp, stage)
		release, err := retain()
		if err != nil {
			t.Fatal(err)
		}
		if err := opTemp.Close(); err != nil {
			t.Fatal(err)
		}
		if err := stage.Close(); err != nil {
			t.Fatal(err)
		}
		// Both directories must stay alive while retained.
		for _, alive := range []string{opTemp.Path, stage.Path()} {
			if _, statErr := os.Stat(alive); statErr != nil {
				t.Fatalf("retained dir %q was deleted prematurely: %v", alive, statErr)
			}
		}
		if err := release(); err != nil {
			t.Fatal(err)
		}
		// Second release call must be idempotent.
		if err := release(); err != nil {
			t.Fatal(err)
		}
		for _, gone := range []string{opTemp.Path, stage.Path()} {
			if _, statErr := os.Lstat(gone); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("expected %q removed after final release, err = %v", gone, statErr)
			}
		}
	})
}

func TestAppendContextWorkspaceReadOnlyPathsCrossOSMatrix(t *testing.T) {
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	cliWorkDir := filepath.Join(root, "context-workspace")
	externalRO := filepath.Join(root, "external-ro")
	for _, dir := range []string{
		filepath.Join(workDir, ".teamhub", "cli"),
		filepath.Join(cliWorkDir, ".teamhub", "cli"),
		externalRO,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	layouts := []struct {
		name           string
		spec           OperationSpec
		wantContextDir string
		wantCLIDir     string
	}{
		{
			name: "standard_workspace",
			spec: OperationSpec{
				OperationKind:    "run.start",
				Provider:         "codex",
				WorkingDirectory: workDir,
			},
			wantContextDir: workDir,
			wantCLIDir:     filepath.Join(workDir, ".teamhub", "cli"),
		},
		{
			name: "split_worktree_context_workspace",
			spec: OperationSpec{
				OperationKind:         "run.start",
				Provider:              "codex",
				WorkingDirectory:      workDir,
				CLIWorkspaceDirectory: cliWorkDir,
			},
			wantContextDir: cliWorkDir,
			wantCLIDir:     filepath.Join(cliWorkDir, ".teamhub", "cli"),
		},
	}

	for _, layout := range layouts {
		t.Run(layout.name, func(t *testing.T) {
			for _, goos := range []string{"darwin", "windows", "linux"} {
				t.Run(goos+"_normal_mode", func(t *testing.T) {
					base := []string{externalRO}
					got := appendContextWorkspaceReadOnlyPathsForOS(base, goos, layout.spec, false)
					if !slices.Contains(got, externalRO) {
						t.Fatalf("goos=%s dropped base ReadOnlyPaths entry %q: %v", goos, externalRO, got)
					}
					if slices.Contains(got, workDir) || slices.Contains(got, layout.wantContextDir) {
						t.Fatalf("goos=%s normal mode must not seal workspace root: %v", goos, got)
					}
					wantCLISealed := goos != "linux"
					if slices.Contains(got, layout.wantCLIDir) != wantCLISealed {
						t.Fatalf("goos=%s normal mode .teamhub/cli sealed = %v, want %v (paths=%v)", goos, slices.Contains(got, layout.wantCLIDir), wantCLISealed, got)
					}
					if goos == "linux" && !slices.Equal(got, base) {
						t.Fatalf("goos=linux normal mode unexpectedly modified ReadOnlyPaths: got %v, want %v", got, base)
					}
				})

				t.Run(goos+"_read_only_sweep", func(t *testing.T) {
					got := appendContextWorkspaceReadOnlyPathsForOS([]string{externalRO}, goos, layout.spec, true)
					for _, want := range []string{externalRO, workDir, layout.wantContextDir, layout.wantCLIDir} {
						if !slices.Contains(got, want) {
							t.Fatalf("goos=%s read_only_sweep ReadOnlyPaths missing %q: %v", goos, want, got)
						}
					}
				})
			}
		})
	}

	t.Run("missing_teamhub_cli_is_not_added", func(t *testing.T) {
		cleanWork := filepath.Join(root, "clean-workspace")
		if err := os.MkdirAll(cleanWork, 0o700); err != nil {
			t.Fatal(err)
		}
		spec := OperationSpec{OperationKind: "run.start", Provider: "codex", WorkingDirectory: cleanWork}
		for _, goos := range []string{"darwin", "windows", "linux"} {
			got := appendContextWorkspaceReadOnlyPathsForOS(nil, goos, spec, false)
			if len(got) != 0 {
				t.Fatalf("goos=%s normal mode without .teamhub/cli returned %v, want empty", goos, got)
			}
		}
	})
}
