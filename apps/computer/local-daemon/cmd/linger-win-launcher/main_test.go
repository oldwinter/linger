package main

import (
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/winupdate"
)

func setupFakeVersionedInstall(t *testing.T, versions []string, activeVersion string) (string, string) {
	t.Helper()
	installDir := t.TempDir()
	launcherExe := filepath.Join(installDir, "LingerX.exe")
	if err := os.WriteFile(launcherExe, []byte("MZ"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, ver := range versions {
		vDir := filepath.Join(installDir, "app-"+ver)
		scriptDir := filepath.Join(vDir, "resources", "app", "dist", "installer")
		daemonDir := filepath.Join(vDir, "resources", "computer")
		if err := os.MkdirAll(scriptDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(daemonDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(vDir, "LingerX.exe"), []byte("MZ-electron"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(scriptDir, "installer.js"), []byte("// installer"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(daemonDir, "linger-computer-daemon.exe"), []byte("MZ-daemon"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if activeVersion != "" {
		ptr, err := winupdate.MarshalCurrentPointer(activeVersion, "app-"+activeVersion)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(installDir, winupdate.CurrentPointerFileName), ptr, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return installDir, launcherExe
}

func makeMapEnv(m map[string]string) ([]string, envLookup) {
	var list []string
	for k, v := range m {
		list = append(list, k+"="+v)
	}
	return list, func(key string) (string, bool) {
		v, ok := m[key]
		return v, ok
	}
}

func TestBuildLaunchPlanNormalGUIDetached(t *testing.T) {
	installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.8", "0.2.9"}, "0.2.9")
	appData := t.TempDir()
	lingerData := filepath.Join(appData, "LingerX")
	if err := os.MkdirAll(lingerData, 0o755); err != nil {
		t.Fatal(err)
	}
	environ, getenv := makeMapEnv(map[string]string{"APPDATA": appData})

	plan, err := buildLaunchPlan(
		launcherExe,
		[]string{"--background"},
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("buildLaunchPlan failed: %v", err)
	}
	wantExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")
	if plan.program != wantExe {
		t.Fatalf("program = %q, want %q", plan.program, wantExe)
	}
	if plan.mode != modeDetachedGUI {
		t.Fatalf("mode = %v, want modeDetachedGUI", plan.mode)
	}
	if !slices.Equal(plan.args, []string{"--background"}) {
		t.Fatalf("args = %v, want [--background]", plan.args)
	}
	if plan.workDir != lingerData {
		t.Fatalf("workDir = %q, want %q (outside installDir)", plan.workDir, lingerData)
	}
}

func TestBuildLaunchPlanSyncForQuitAndRunAsNode(t *testing.T) {
	installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.9"}, "0.2.9")
	wantExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")

	// --quit must run synchronously.
	environ, getenv := makeMapEnv(map[string]string{})
	plan, err := buildLaunchPlan(
		launcherExe,
		[]string{"--quit", "--keep-services"},
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("--quit plan failed: %v", err)
	}
	if plan.mode != modeSyncPassthrough || plan.program != wantExe {
		t.Fatalf("--quit plan mismatch: %+v", plan)
	}

	// ELECTRON_RUN_AS_NODE=1 running smoke script must run synchronously against versioned LingerX.exe.
	smokeEnv, smokeGet := makeMapEnv(map[string]string{"ELECTRON_RUN_AS_NODE": "1"})
	plan, err = buildLaunchPlan(
		launcherExe,
		[]string{filepath.Join(t.TempDir(), "windows-pi-smoke.mjs")},
		smokeEnv,
		smokeGet,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("smoke plan failed: %v", err)
	}
	if plan.mode != modeSyncPassthrough || plan.program != wantExe {
		t.Fatalf("smoke plan mismatch: %+v", plan)
	}
}

func TestBuildLaunchPlanRedirectsLegacyRootInstallerScriptToSharedNode(t *testing.T) {
	installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.9"}, "0.2.9")
	lingerHome := t.TempDir()
	sharedNodeV22 := filepath.Join(lingerHome, "desktop", "node", "v22.12.0", "node.exe")
	sharedNodeV26 := filepath.Join(lingerHome, "desktop", "node", "v26.6.0", "node.exe")
	for _, p := range []string{sharedNodeV22, sharedNodeV26} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("MZ-node"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	legacyScript := filepath.Join(installDir, "resources", "app", "dist", "installer", "installer.js")
	environ, getenv := makeMapEnv(map[string]string{
		"ELECTRON_RUN_AS_NODE": "1",
		"LINGER_HOME":          lingerHome,
	})
	plan, err := buildLaunchPlan(
		launcherExe,
		[]string{legacyScript, "--instance", "desktop", "--stop"},
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("legacy redirect plan failed: %v", err)
	}
	if plan.mode != modeSyncPassthrough {
		t.Fatalf("expected sync mode, got %v", plan.mode)
	}
	if plan.program != sharedNodeV26 {
		t.Fatalf("program = %q, want highest shared node %q", plan.program, sharedNodeV26)
	}
	wantScript := filepath.Join(installDir, "app-0.2.9", "resources", "app", "dist", "installer", "installer.js")
	if len(plan.args) != 4 || plan.args[0] != wantScript {
		t.Fatalf("args = %v, want redirected script %q", plan.args, wantScript)
	}
	wantDaemon := filepath.Join(installDir, "app-0.2.9", "resources", "computer", "linger-computer-daemon.exe")
	if !slices.Contains(plan.env, "LINGER_COMPUTER_DAEMON="+wantDaemon) {
		t.Fatalf("expected LINGER_COMPUTER_DAEMON=%q injected for shared node redirect, got env=%v", wantDaemon, plan.env)
	}
	for _, entry := range plan.env {
		if entry == "ELECTRON_RUN_AS_NODE=1" {
			t.Fatalf("expected ELECTRON_RUN_AS_NODE stripped when launching shared node.exe")
		}
	}

	// Explicit caller-supplied LINGER_COMPUTER_DAEMON must be preserved.
	customDaemon := filepath.Join(t.TempDir(), "custom-daemon.exe")
	customEnviron, customGetenv := makeMapEnv(map[string]string{
		"ELECTRON_RUN_AS_NODE":   "1",
		"LINGER_HOME":            lingerHome,
		"LINGER_COMPUTER_DAEMON": customDaemon,
	})
	customPlan, err := buildLaunchPlan(
		launcherExe,
		[]string{legacyScript, "--instance", "desktop", "--stop"},
		customEnviron,
		customGetenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("custom daemon redirect plan failed: %v", err)
	}
	if !slices.Contains(customPlan.env, "LINGER_COMPUTER_DAEMON="+customDaemon) {
		t.Fatalf("expected caller LINGER_COMPUTER_DAEMON=%q preserved, got env=%v", customDaemon, customPlan.env)
	}
	if slices.Contains(customPlan.env, "LINGER_COMPUTER_DAEMON="+wantDaemon) {
		t.Fatalf("unexpected bundled daemon override when caller set LINGER_COMPUTER_DAEMON: %v", customPlan.env)
	}

	// When bundled daemon is absent, do not inject a dangling LINGER_COMPUTER_DAEMON.
	if err := os.Remove(wantDaemon); err != nil {
		t.Fatal(err)
	}
	noDaemonPlan, err := buildLaunchPlan(
		launcherExe,
		[]string{legacyScript, "--instance", "desktop", "--stop"},
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("missing bundled daemon redirect plan failed: %v", err)
	}
	for _, entry := range noDaemonPlan.env {
		if entry == "LINGER_COMPUTER_DAEMON="+wantDaemon {
			t.Fatalf("unexpected dangling LINGER_COMPUTER_DAEMON when daemon binary is absent: %v", noDaemonPlan.env)
		}
	}
}

func TestBuildLaunchPlanRedirectsLegacyRootInstallerScriptToElectronWhenSharedNodeMissing(t *testing.T) {
	installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.9"}, "0.2.9")
	emptyHome := t.TempDir()
	legacyScript := filepath.Join(installDir, "resources", "app", "dist", "installer", "installer.js")
	environ, getenv := makeMapEnv(map[string]string{
		"ELECTRON_RUN_AS_NODE": "1",
		"LINGER_HOME":          emptyHome,
		"USERPROFILE":          emptyHome,
	})
	plan, err := buildLaunchPlan(
		launcherExe,
		[]string{legacyScript, "--instance", "desktop", "--stop"},
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("electron fallback redirect plan failed: %v", err)
	}
	wantExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")
	if plan.mode != modeSyncPassthrough || plan.program != wantExe {
		t.Fatalf("expected sync Electron fallback %q, got %+v", wantExe, plan)
	}
	wantScript := filepath.Join(installDir, "app-0.2.9", "resources", "app", "dist", "installer", "installer.js")
	if len(plan.args) != 4 || plan.args[0] != wantScript {
		t.Fatalf("args = %v, want rewritten versioned script %q (not root stub)", plan.args, wantScript)
	}
	if !slices.Contains(plan.env, "ELECTRON_RUN_AS_NODE=1") {
		t.Fatalf("expected ELECTRON_RUN_AS_NODE=1 preserved for Electron fallback")
	}
}

func TestBuildLaunchPlanFailsWhenLegacyRootRedirectTargetMissing(t *testing.T) {
	installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.9"}, "0.2.9")
	versionedScript := filepath.Join(installDir, "app-0.2.9", "resources", "app", "dist", "installer", "installer.js")
	if err := os.Remove(versionedScript); err != nil {
		t.Fatal(err)
	}
	legacyScript := filepath.Join(installDir, "resources", "app", "dist", "installer", "installer.js")
	environ, getenv := makeMapEnv(map[string]string{
		"ELECTRON_RUN_AS_NODE": "1",
		"LINGER_HOME":          t.TempDir(),
		"USERPROFILE":          t.TempDir(),
	})
	if _, err := buildLaunchPlan(
		launcherExe,
		[]string{legacyScript, "--instance", "desktop", "--stop"},
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	); err == nil {
		t.Fatalf("expected error when versioned installer.js is missing rather than executing root stub")
	}
}

func TestBuildLaunchPlanFallsBackToHighestSemverWhenPointerMissing(t *testing.T) {
	installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.8", "0.2.9-canary.12", "0.2.9"}, "")
	environ, getenv := makeMapEnv(map[string]string{})
	plan, err := buildLaunchPlan(
		launcherExe,
		nil,
		environ,
		getenv,
		readPointerNoReparse,
		validateVersionedTargetNoReparse,
		isRegularFileNoReparse,
		isDirectoryNoReparse,
	)
	if err != nil {
		t.Fatalf("fallback plan failed: %v", err)
	}
	wantExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")
	if plan.program != wantExe {
		t.Fatalf("fallback program = %q, want %q", plan.program, wantExe)
	}
}

func TestRunLauncherFallsBackToPriorHealthyVersionOrDisplacedFlatExeOnLaunchFailure(t *testing.T) {
	t.Run("falls back to preserved prior app-* when primary version fails to launch", func(t *testing.T) {
		installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.8", "0.2.9"}, "0.2.9")
		environ, getenv := makeMapEnv(map[string]string{})
		primaryExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")
		priorExe := filepath.Join(installDir, "app-0.2.8", "LingerX.exe")

		var attempted []string
		err := runLauncherWithExec(
			launcherExe,
			[]string{"--background"},
			environ,
			getenv,
			readPointerNoReparse,
			validateVersionedTargetNoReparse,
			isRegularFileNoReparse,
			isDirectoryNoReparse,
			func(plan launchPlan, _ io.Reader, _, _ io.Writer) error {
				attempted = append(attempted, plan.program)
				if plan.program == primaryExe {
					return errors.New("bad executable format")
				}
				return nil
			},
			nil,
			io.Discard,
			io.Discard,
		)
		if err != nil {
			t.Fatalf("expected fallback to prior healthy version, got error: %v", err)
		}
		if !slices.Equal(attempted, []string{primaryExe, priorExe}) {
			t.Fatalf("attempted = %v, want [%s, %s]", attempted, primaryExe, priorExe)
		}
	})

	t.Run("first-hop falls back to displaced flat LingerX.exe when new version fails to launch", func(t *testing.T) {
		installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.9"}, "0.2.9")
		displacedFlat := filepath.Join(installDir, ".LingerX-legacy-exe-1700000000123")
		if err := os.WriteFile(displacedFlat, []byte("MZ-flat-0.2.8"), 0o755); err != nil {
			t.Fatal(err)
		}
		environ, getenv := makeMapEnv(map[string]string{})
		primaryExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")

		var attempted []string
		err := runLauncherWithExec(
			launcherExe,
			nil,
			environ,
			getenv,
			readPointerNoReparse,
			validateVersionedTargetNoReparse,
			isRegularFileNoReparse,
			isDirectoryNoReparse,
			func(plan launchPlan, _ io.Reader, _, _ io.Writer) error {
				attempted = append(attempted, plan.program)
				if plan.program == primaryExe {
					return errors.New("failed to start new version")
				}
				return nil
			},
			nil,
			io.Discard,
			io.Discard,
		)
		if err != nil {
			t.Fatalf("expected fallback to displaced flat exe, got error: %v", err)
		}
		if !slices.Equal(attempted, []string{primaryExe, displacedFlat}) {
			t.Fatalf("attempted = %v, want [%s, %s]", attempted, primaryExe, displacedFlat)
		}
	})

	t.Run("does not fall back on non-zero exit code from a started sync --quit target", func(t *testing.T) {
		installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.8", "0.2.9"}, "0.2.9")
		environ, getenv := makeMapEnv(map[string]string{})
		primaryExe := filepath.Join(installDir, "app-0.2.9", "LingerX.exe")

		var attempted []string
		syncExitErr := &exec.ExitError{}
		err := runLauncherWithExec(
			launcherExe,
			[]string{"--quit"},
			environ,
			getenv,
			readPointerNoReparse,
			validateVersionedTargetNoReparse,
			isRegularFileNoReparse,
			isDirectoryNoReparse,
			func(plan launchPlan, _ io.Reader, _, _ io.Writer) error {
				attempted = append(attempted, plan.program)
				return syncExitErr
			},
			nil,
			io.Discard,
			io.Discard,
		)
		if !errors.Is(err, syncExitErr) {
			t.Fatalf("expected sync ExitError propagated, got %v", err)
		}
		if !slices.Equal(attempted, []string{primaryExe}) {
			t.Fatalf("must not fall back after started sync command exits non-zero; attempted=%v", attempted)
		}
	})

	t.Run("never selects .LingerX-old-launcher-*, thin-launcher copy by SHA-256, or self-loops past recursion depth", func(t *testing.T) {
		installDir, launcherExe := setupFakeVersionedInstall(t, []string{"0.2.9"}, "0.2.9")
		thinBytes := []byte("MZ-thin-launcher-bytes-v0.2.9")
		if err := os.WriteFile(launcherExe, thinBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		bundledLauncher := filepath.Join(installDir, "app-0.2.9", "resources", "launcher", "LingerX.exe")
		if err := os.MkdirAll(filepath.Dir(bundledLauncher), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(bundledLauncher, thinBytes, 0o755); err != nil {
			t.Fatal(err)
		}
		oldLauncher := filepath.Join(installDir, ".LingerX-old-launcher-nsis.exe")
		if err := os.WriteFile(oldLauncher, []byte("MZ-previous-thin-launcher"), 0o755); err != nil {
			t.Fatal(err)
		}
		copiedThin := filepath.Join(installDir, ".LingerX-legacy-exe-copied-thin.exe")
		if err := os.WriteFile(copiedThin, thinBytes, 0o755); err != nil {
			t.Fatal(err)
		}

		environ, getenv := makeMapEnv(map[string]string{})
		plans, err := buildLaunchPlans(
			launcherExe,
			nil,
			environ,
			getenv,
			readPointerNoReparse,
			validateVersionedTargetNoReparse,
			isRegularFileNoReparse,
			isDirectoryNoReparse,
		)
		if err != nil {
			t.Fatalf("buildLaunchPlans failed: %v", err)
		}
		if len(plans) != 1 || plans[0].program != filepath.Join(installDir, "app-0.2.9", "LingerX.exe") {
			t.Fatalf("expected only versioned app plan with zero launcher self-loop fallbacks, got %+v", plans)
		}

		realFlat := filepath.Join(installDir, ".LingerX-legacy-exe-nsis.exe")
		if err := os.WriteFile(realFlat, []byte("MZ-genuine-flat-electron-app"), 0o755); err != nil {
			t.Fatal(err)
		}
		plansWithFlat, err := buildLaunchPlans(
			launcherExe,
			nil,
			environ,
			getenv,
			readPointerNoReparse,
			validateVersionedTargetNoReparse,
			isRegularFileNoReparse,
			isDirectoryNoReparse,
		)
		if err != nil {
			t.Fatalf("buildLaunchPlans with genuine flat failed: %v", err)
		}
		if len(plansWithFlat) != 2 || plansWithFlat[1].program != realFlat {
			t.Fatalf("expected genuine flat fallback %s, got %+v", realFlat, plansWithFlat)
		}
		if !slices.Contains(plansWithFlat[1].env, "LINGERX_WIN_LAUNCHER_DEPTH=1") {
			t.Fatalf("expected LINGERX_WIN_LAUNCHER_DEPTH=1 on flat fallback env, got %v", plansWithFlat[1].env)
		}

		nestedEnv, nestedGetenv := makeMapEnv(map[string]string{"LINGERX_WIN_LAUNCHER_DEPTH": "1"})
		nestedPlans, err := buildLaunchPlans(
			launcherExe,
			nil,
			nestedEnv,
			nestedGetenv,
			readPointerNoReparse,
			validateVersionedTargetNoReparse,
			isRegularFileNoReparse,
			isDirectoryNoReparse,
		)
		if err != nil {
			t.Fatalf("buildLaunchPlans at depth 1 failed: %v", err)
		}
		if len(nestedPlans) != 1 {
			t.Fatalf("expected recursion guard to omit flat fallback at depth 1, got %+v", nestedPlans)
		}
	})
}
