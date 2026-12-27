package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

var daemonTestCleanups []func()

func TestMain(m *testing.M) {
	if os.Getenv("LINGER_DAEMON_RESET_FAKE_LOCALMODELS") == "1" {
		os.Exit(runResetFakeLocalModelsTool(os.Args[1:]))
	}
	code := m.Run()
	for _, fn := range daemonTestCleanups {
		fn()
	}
	os.Exit(code)
}

func runResetFakeLocalModelsTool(args []string) int {
	stateDir := os.Getenv("LOCALMODELS_STATE")
	if len(args) < 6 || strings.Join(args[:5], " ") != "-P -s -m localmodels library" {
		_, _ = fmt.Fprintln(os.Stderr, "unexpected reset fake tool args:", args)
		return 3
	}
	verb := args[5]
	switch verb {
	case "status":
		raw, err := os.ReadFile(filepath.Join(stateDir, "status.json"))
		if err != nil {
			return 1
		}
		_, _ = os.Stdout.Write(raw)
		return 0
	case "load":
		modelID := ""
		if len(args) >= 7 {
			modelID = args[6]
		}
		_ = os.WriteFile(filepath.Join(stateDir, "load-started"), []byte(modelID), 0o600)
		// Emit progress immediately so Library.Act answers accepted while the
		// cached snapshot still carries the pre-reload "loaded" state.
		_, _ = fmt.Fprintf(os.Stdout, `{"schema":"localmodels.library-event/v1","event":"progress","model":%q,"phase":"load","done":0,"total":2,"bytes_per_second":1048576}`+"\n", modelID)
		_ = os.Stdout.Sync()

		gate := filepath.Join(stateDir, "load-gate")
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(gate); os.IsNotExist(err) {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}

		if nextRaw, err := os.ReadFile(filepath.Join(stateDir, "status-after.json")); err == nil {
			_ = os.WriteFile(filepath.Join(stateDir, "status.json"), nextRaw, 0o600)
		}
		switch os.Getenv("LINGER_DAEMON_RESET_FAKE_LOAD_OUTCOME") {
		case "loaded":
			_, _ = fmt.Fprintf(os.Stdout, `{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":%q}}`+"\n", modelID)
			return 0
		case "failed_exit_no_event_unchanged_loaded":
			return 1
		case "result_ok_false_unchanged_loaded":
			_, _ = fmt.Fprintf(os.Stdout, `{"schema":"localmodels.library-event/v1","event":"result","ok":false,"code":"ENGINE_START_FAILED","model":{"id":%q}}`+"\n", modelID)
			return 0
		case "result_wrong_model_unchanged_loaded":
			_, _ = fmt.Fprintf(os.Stdout, `{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":"another-model"}}`+"\n")
			return 0
		default:
			_, _ = fmt.Fprintf(os.Stdout, `{"schema":"localmodels.library-event/v1","event":"error","ok":false,"code":"ENGINE_START_FAILED","detail":"async reload crashed","model":%q}`+"\n", modelID)
			return 1
		}
	default:
		_, _ = fmt.Fprintln(os.Stderr, "unsupported reset fake tool verb:", verb)
		return 2
	}
}

type unansweredActTunableLibrary struct {
	fakeTunableLibrary
	answered bool
	refusal  *wire.LocalModelActionRefusal
	mu       sync.Mutex
	snap     *wire.LocalModelsSnapshot
	onAct    func()
}

func (u *unansweredActTunableLibrary) Snapshot() *wire.LocalModelsSnapshot {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.snap == nil {
		return nil
	}
	copied := *u.snap
	copied.Models = append([]wire.LocalModel(nil), u.snap.Models...)
	return &copied
}

func (u *unansweredActTunableLibrary) setSnapshot(snap *wire.LocalModelsSnapshot) {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.snap = snap
}

func (u *unansweredActTunableLibrary) Act(_ context.Context, _ localmodels.Action, _ time.Time) (*wire.LocalModelActionRefusal, bool) {
	if u.onAct != nil {
		u.onAct()
	}
	return u.refusal, u.answered
}

func TestDaemonResetLocalModelDefaultsRestoresRealTTLAndReportsNoop(t *testing.T) {
	lib := &fakeTunableLibrary{
		ttl:     30 * time.Minute,
		standby: lh.StandbyPolicySkipWhenStandby,
	}
	d := &Daemon{
		computerID:           "comp-mac-24g",
		localModels:          lib,
		defaultIdleUnloadTTL: 10 * time.Minute,
	}

	dbPath := filepath.Join(t.TempDir(), "lh.sqlite")
	svc, err := lh.NewService(lh.ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    d.computerID,
		KnobApplier:   &daemonHealthAdapter{daemon: d},
		DisableTicker: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer func() { _ = svc.Close() }()
	d.healthService = svc

	if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-1", true); err != nil {
		t.Fatalf("SetOverride: %v", err)
	}

	// First reset restores 30m -> real startup default 10m (NOT 0!).
	res, err := d.ResetLocalModelDefaults(context.Background(), "")
	if err != nil {
		t.Fatalf("ResetLocalModelDefaults: %v", err)
	}
	if res.Noop {
		t.Fatalf("expected non-noop on drifted TTL, got %+v", res)
	}
	if lib.IdleUnloadTTL() != 10*time.Minute {
		t.Fatalf("IdleUnloadTTL = %v, want 10m (real default, not 0)", lib.IdleUnloadTTL())
	}

	// Second reset with everything already at factory defaults must report Noop=true.
	noopRes, err := d.ResetLocalModelDefaults(context.Background(), "")
	if err != nil {
		t.Fatalf("second ResetLocalModelDefaults: %v", err)
	}
	if !noopRes.Noop || len(noopRes.RestoredKeys) != 0 || noopRes.RestartedOMLX {
		t.Fatalf("expected explicit noop, got %+v", noopRes)
	}
}

func TestDaemonResetLocalModelDefaultsFailsClosedOnInFlightUnavailableBackendOrUnansweredReload(t *testing.T) {
	t.Run("in-flight snapshot prevents live knob mutation", func(t *testing.T) {
		lib := &fakeTunableLibrary{
			ttl:     30 * time.Minute,
			standby: lh.StandbyPolicyWakeOnDemand,
		}
		d := &Daemon{
			computerID:           "comp-conflict",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh-conflict.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
			Snapshot: lh.TuningSnapshot{
				SnapshotID:     "snap-applying",
				IdempotencyKey: "idem-applying",
				ReportID:       "rep-1",
				FindingIDs:     []string{"f-1"},
				ComputerID:     d.computerID,
				ExecutionMode:  lh.ExecutionModeUserConfirmed,
				Status:         lh.SnapshotStatusApplying,
				CreatedAtMs:    time.Now().UnixMilli(),
			},
			UpdatedAtMs: time.Now().UnixMilli(),
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}

		_, err = d.ResetLocalModelDefaults(context.Background(), "")
		var conflict *lh.ConflictError
		if !errors.As(err, &conflict) {
			t.Fatalf("expected ConflictError, got %v", err)
		}
		if lib.IdleUnloadTTL() != 30*time.Minute {
			t.Fatalf("live TTL was mutated despite in-flight conflict: got %v, want 30m", lib.IdleUnloadTTL())
		}
		if lib.StandbyPolicy() != lh.StandbyPolicyWakeOnDemand {
			t.Fatalf("live standby policy was mutated despite in-flight conflict: got %q", lib.StandbyPolicy())
		}
	})

	t.Run("unavailable oMLX backend preserves restart-bound overrides", func(t *testing.T) {
		lib := &fakeTunableLibrary{
			ttl:     10 * time.Minute,
			standby: lh.StandbyPolicySkipWhenStandby,
		}
		d := &Daemon{
			computerID:           "comp-no-omlx",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh-no-omlx.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		if _, err := svc.Store().SetOverride(lh.KnobOMLXMemoryGuardGB, "12", "snap-omlx", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if _, err := d.ResetLocalModelDefaults(context.Background(), ""); err == nil {
			t.Fatal("expected error when managed oMLX backend is unavailable for restart-bound override")
		}
		overrides, _ := svc.Store().ListOverrides()
		if _, exists := overrides[lh.KnobOMLXMemoryGuardGB]; !exists {
			t.Fatal("restart-bound override was deleted despite unavailable oMLX backend")
		}
	})

	for _, tc := range []struct {
		name     string
		answered bool
		refusal  *wire.LocalModelActionRefusal
	}{
		{
			name:     "unanswered target model reload fails without deleting overrides or marking rolled_back",
			answered: false,
		},
		{
			name:     "LOAD_NO_ROOM refusal fails without deleting overrides or marking rolled_back",
			answered: true,
			refusal: &wire.LocalModelActionRefusal{
				Code:   "LOAD_NO_ROOM",
				Detail: "not enough free memory",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lib := &unansweredActTunableLibrary{
				fakeTunableLibrary: fakeTunableLibrary{
					ttl:     30 * time.Minute,
					standby: lh.StandbyPolicySkipWhenStandby,
				},
				answered: tc.answered,
				refusal:  tc.refusal,
			}
			d := &Daemon{
				computerID:           "comp-reload-fail",
				localModels:          lib,
				defaultIdleUnloadTTL: 10 * time.Minute,
			}
			svc, err := lh.NewService(lh.ServiceOptions{
				DBPath:        filepath.Join(t.TempDir(), "lh-reload-fail.sqlite"),
				ComputerID:    d.computerID,
				KnobApplier:   &daemonHealthAdapter{daemon: d},
				DisableTicker: true,
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer func() { _ = svc.Close() }()
			d.healthService = svc

			nowMs := time.Now().UnixMilli()
			if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-reload", true); err != nil {
				t.Fatalf("SetOverride: %v", err)
			}
			if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
				Snapshot: lh.TuningSnapshot{
					SnapshotID:     "snap-reload",
					IdempotencyKey: "idem-reload",
					ReportID:       "rep-reload",
					FindingIDs:     []string{"f-reload"},
					ComputerID:     d.computerID,
					ExecutionMode:  lh.ExecutionModeUserConfirmed,
					Status:         lh.SnapshotStatusApplied,
					CanRollback:    true,
					CreatedAtMs:    nowMs,
				},
				DiffSteps: []lh.MutationStep{
					{KnobKey: lh.KnobIdleUnloadTTLSec, Layer: lh.LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
				},
				UpdatedAtMs: nowMs,
			}); err != nil {
				t.Fatalf("CreateSnapshot: %v", err)
			}
			if err := svc.Store().UpsertVerification(lh.VerificationRecord{
				Verification: lh.Verification{
					VerificationID:  "ver-reload",
					SnapshotID:      "snap-reload",
					ReportID:        "rep-reload",
					ComputerID:      d.computerID,
					EvalTargetEndMs: nowMs + int64(time.Hour/time.Millisecond),
					Verdict:         lh.VerdictCollecting,
				},
			}); err != nil {
				t.Fatalf("UpsertVerification: %v", err)
			}

			if _, err := d.ResetLocalModelDefaults(context.Background(), "qwen3-14b:4bit"); err == nil {
				t.Fatal("expected error when target reload does not succeed")
			}
			overrides, err := svc.Store().ListOverrides()
			if err != nil {
				t.Fatalf("ListOverrides: %v", err)
			}
			if len(overrides) != 1 || overrides[lh.KnobIdleUnloadTTLSec].SnapshotID != "snap-reload" {
				t.Fatalf("overrides were deleted on reload failure: %+v", overrides)
			}
			ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-reload")
			if err != nil || !ok || ver.Verification.Verdict != lh.VerdictCollecting {
				t.Fatalf("verification verdict mutated on reload failure: %+v (err=%v)", ver, err)
			}
		})
	}
}

func TestDaemonResetLocalModelDefaultsWaitsForTerminalLoadedAndPreservesOverridesOnDelayedFailure(t *testing.T) {
	origTimeout := resetDefaultsReloadWaitTimeout
	origPoll := resetDefaultsReloadPollInterval
	resetDefaultsReloadWaitTimeout = 250 * time.Millisecond
	resetDefaultsReloadPollInterval = 10 * time.Millisecond
	t.Cleanup(func() {
		resetDefaultsReloadWaitTimeout = origTimeout
		resetDefaultsReloadPollInterval = origPoll
	})

	const modelID = "qwen3-14b:4bit"

	seedDaemon := func(t *testing.T, lib *unansweredActTunableLibrary) (*Daemon, *lh.Service) {
		t.Helper()
		d := &Daemon{
			computerID:           "comp-delayed-reload",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh-delayed.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close() })
		d.healthService = svc

		nowMs := time.Now().UnixMilli()
		if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-delayed", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
			Snapshot: lh.TuningSnapshot{
				SnapshotID:     "snap-delayed",
				IdempotencyKey: "idem-delayed",
				ReportID:       "rep-delayed",
				FindingIDs:     []string{"f-delayed"},
				ComputerID:     d.computerID,
				ExecutionMode:  lh.ExecutionModeUserConfirmed,
				Status:         lh.SnapshotStatusApplied,
				CanRollback:    true,
				CreatedAtMs:    nowMs,
			},
			DiffSteps: []lh.MutationStep{
				{KnobKey: lh.KnobIdleUnloadTTLSec, Layer: lh.LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
			},
			UpdatedAtMs: nowMs,
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}
		if err := svc.Store().UpsertVerification(lh.VerificationRecord{
			Verification: lh.Verification{
				VerificationID:  "ver-delayed",
				SnapshotID:      "snap-delayed",
				ReportID:        "rep-delayed",
				ComputerID:      d.computerID,
				EvalTargetEndMs: nowMs + int64(time.Hour/time.Millisecond),
				Verdict:         lh.VerdictCollecting,
			},
		}); err != nil {
			t.Fatalf("UpsertVerification: %v", err)
		}
		return d, svc
	}

	t.Run("accepted Act transitioning loading -> failed does NOT delete overrides or mark rolled_back", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     30 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: true,
			snap: &wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:00Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "failed"}},
			},
		}
		lib.onAct = func() {
			lib.setSnapshot(&wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:01Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "loading"}},
			})
			go func() {
				time.Sleep(30 * time.Millisecond)
				lib.setSnapshot(&wire.LocalModelsSnapshot{
					Available:  true,
					ObservedAt: "2026-12-22T02:00:02Z",
					Models: []wire.LocalModel{{
						ID:    modelID,
						State: "failed",
						Error: &wire.LocalModelError{Code: "ENGINE_START_FAILED", Detail: "engine exited"},
					}},
				})
			}()
		}

		d, svc := seedDaemon(t, lib)
		_, err := d.ResetLocalModelDefaults(context.Background(), modelID)
		if err == nil || !strings.Contains(err.Error(), "ENGINE_START_FAILED") {
			t.Fatalf("expected ENGINE_START_FAILED error, got %v", err)
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 1 || overrides[lh.KnobIdleUnloadTTLSec].SnapshotID != "snap-delayed" {
			t.Fatalf("override was deleted despite delayed load failure: %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-delayed")
		if err != nil || !ok || ver.Verification.Verdict != lh.VerdictCollecting {
			t.Fatalf("verification mutated despite delayed load failure: %+v (err=%v)", ver, err)
		}
	})

	t.Run("accepted Act stuck in loading times out without deleting overrides or marking rolled_back", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     30 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: true,
			snap: &wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:00Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "loading"}},
			},
		}
		d, svc := seedDaemon(t, lib)
		_, err := d.ResetLocalModelDefaults(context.Background(), modelID)
		if err == nil || !strings.Contains(err.Error(), "timed out") {
			t.Fatalf("expected timeout error, got %v", err)
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 1 {
			t.Fatalf("override was deleted despite reload timeout: %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-delayed")
		if err != nil || !ok || ver.Verification.Verdict != lh.VerdictCollecting {
			t.Fatalf("verification mutated despite reload timeout: %+v (err=%v)", ver, err)
		}
	})

	t.Run("accepted Act transitioning failed -> loading -> loaded commits atomically", func(t *testing.T) {
		lib := &unansweredActTunableLibrary{
			fakeTunableLibrary: fakeTunableLibrary{
				ttl:     30 * time.Minute,
				standby: lh.StandbyPolicySkipWhenStandby,
			},
			answered: true,
			snap: &wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:00Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "failed"}},
			},
		}
		lib.onAct = func() {
			lib.setSnapshot(&wire.LocalModelsSnapshot{
				Available:  true,
				ObservedAt: "2026-12-22T02:00:01Z",
				Models:     []wire.LocalModel{{ID: modelID, State: "loading"}},
			})
			go func() {
				time.Sleep(30 * time.Millisecond)
				lib.setSnapshot(&wire.LocalModelsSnapshot{
					Available:  true,
					ObservedAt: "2026-12-22T02:00:02Z",
					Models:     []wire.LocalModel{{ID: modelID, State: "loaded"}},
				})
			}()
		}

		d, svc := seedDaemon(t, lib)
		res, err := d.ResetLocalModelDefaults(context.Background(), modelID)
		if err != nil {
			t.Fatalf("ResetLocalModelDefaults: %v", err)
		}
		if res.ReloadedModelID != modelID {
			t.Fatalf("ReloadedModelID = %q, want %q", res.ReloadedModelID, modelID)
		}
		overrides, _ := svc.Store().ListOverrides()
		if len(overrides) != 0 {
			t.Fatalf("expected overrides cleared after terminal loaded, got %+v", overrides)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-delayed")
		if err != nil || !ok || ver.Verification.Verdict != lh.VerdictRolledBack {
			t.Fatalf("expected rolled_back after terminal loaded, got %+v (err=%v)", ver, err)
		}
	})
}

func makeFakeLibraryStatusJSON(modelID, state string, loadErr map[string]any) []byte {
	row := map[string]any{
		"id":             modelID,
		"name":           "Qwen3 4B",
		"description":    "Test local model",
		"quant":          "Q4_K_M",
		"context_tokens": 32768,
		"vision":         false,
		"download_bytes": 3 << 30,
		"memory_bytes":   4 << 30,
		"fit":            "gpu",
		"recommended":    true,
		"availability":   map[string]any{"downloadable": true},
		"pool":           "gpu:0",
		"state":          state,
	}
	if state == "loaded" {
		row["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18199/v1",
			"gateway_model": "localmodels-library/" + modelID,
		}
	}
	if loadErr != nil {
		row["error"] = loadErr
	}
	doc := map[string]any{
		"schema":       "localmodels.library-status/v1",
		"tool_version": "0.9.0",
		"observed_at":  "2026-12-22T05:00:00Z",
		"host": map[string]any{
			"platform":        "linux",
			"arch":            "x86_64",
			"os_label":        "Ubuntu 24.04",
			"engine_label":    "llama.cpp",
			"ram_total_bytes": 64 << 30,
			"disk_free_bytes": 500 << 30,
			"gpus":            []any{map[string]any{"index": 0, "uuid": "GPU-1", "name": "RTX 4090", "total_bytes": 24 << 30, "free_bytes": 20 << 30}},
		},
		"pools": []any{
			map[string]any{"id": "gpu:0", "total_bytes": 24 << 30, "used_bytes": 4 << 30, "holders": []any{}},
		},
		"models": []any{row},
	}
	raw, _ := json.Marshal(doc)
	return raw
}

func TestDaemonResetLocalModelDefaultsWithRealLibraryNeverAcceptsStalePreReloadLoaded(t *testing.T) {
	// On Unix use a lightweight POSIX shell fixture instead of re-executing the
	// -race-instrumented Go test binary (~1.5s/exec across 6 subtests).
	toolExe := ""
	if runtime.GOOS != "windows" {
		scriptPath := filepath.Join(t.TempDir(), "fake-localmodels.sh")
		script := `#!/bin/sh
state="$LOCALMODELS_STATE"
verb="$6"
case "$verb" in
  status)
    [ -f "$state/status.json" ] || exit 1
    cat "$state/status.json"
    exit 0
    ;;
  load)
    model="$7"
    printf '%s' "$model" > "$state/load-started"
    printf '{"schema":"localmodels.library-event/v1","event":"progress","model":"%s","phase":"load","done":0,"total":2,"bytes_per_second":1048576}\n' "$model"
    i=0
    while [ -f "$state/load-gate" ] && [ "$i" -lt 1500 ]; do
      sleep 0.01
      i=$((i + 1))
    done
    if [ -f "$state/status-after.json" ]; then
      cp "$state/status-after.json" "$state/status.json"
    fi
    case "$LINGER_DAEMON_RESET_FAKE_LOAD_OUTCOME" in
      loaded)
        printf '{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":"%s"}}\n' "$model"
        exit 0 ;;
      failed_exit_no_event_unchanged_loaded)
        exit 1 ;;
      result_ok_false_unchanged_loaded)
        printf '{"schema":"localmodels.library-event/v1","event":"result","ok":false,"code":"ENGINE_START_FAILED","model":{"id":"%s"}}\n' "$model"
        exit 0 ;;
      result_wrong_model_unchanged_loaded)
        printf '{"schema":"localmodels.library-event/v1","event":"result","ok":true,"model":{"id":"another-model"}}\n'
        exit 0 ;;
      *)
        printf '{"schema":"localmodels.library-event/v1","event":"error","ok":false,"code":"ENGINE_START_FAILED","detail":"async reload crashed","model":"%s"}\n' "$model"
        exit 1 ;;
    esac
    ;;
  *)
    exit 2 ;;
esac
`
		if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		toolExe = scriptPath
	} else {
		var err error
		toolExe, err = os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
	}
	const modelID = "qwen3-4b:Q4_K_M"

	runCase := func(t *testing.T, outcome string) {
		t.Helper()
		root := t.TempDir()
		stateDir := filepath.Join(root, "state")
		baseDir := filepath.Join(root, "models")
		modDir := filepath.Join(root, "site")
		for _, dir := range []string{stateDir, baseDir, modDir} {
			if err := os.MkdirAll(dir, 0o700); err != nil {
				t.Fatal(err)
			}
		}

		// Model starts in "loaded" state BEFORE ResetLocalModelDefaults runs.
		if err := os.WriteFile(filepath.Join(stateDir, "status.json"), makeFakeLibraryStatusJSON(modelID, "loaded", nil), 0o600); err != nil {
			t.Fatal(err)
		}
		var afterRaw []byte
		switch outcome {
		case "loaded", "failed_unchanged_loaded", "failed_exit_no_event_unchanged_loaded", "result_ok_false_unchanged_loaded", "result_wrong_model_unchanged_loaded":
			// Deliberately keep status.json in "loaded" state after reload exits
			// to verify ResetToDefaults fails closed on reload job error/exit.
			afterRaw = makeFakeLibraryStatusJSON(modelID, "loaded", nil)
		default:
			afterRaw = makeFakeLibraryStatusJSON(modelID, "failed", map[string]any{
				"code":   "ENGINE_START_FAILED",
				"detail": "async reload crashed",
			})
		}
		if err := os.WriteFile(filepath.Join(stateDir, "status-after.json"), afterRaw, 0o600); err != nil {
			t.Fatal(err)
		}
		gatePath := filepath.Join(stateDir, "load-gate")
		if err := os.WriteFile(gatePath, []byte("hold"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(gatePath) })

		lib := localmodels.New(localmodels.Options{
			Tool: &localmodels.Tool{
				Python:          toolExe,
				ModuleDirectory: modDir,
				StateDirectory:  stateDir,
				BaseDirectory:   baseDir,
			},
			Environment: map[string]string{
				"LINGER_DAEMON_RESET_FAKE_LOCALMODELS":  "1",
				"LINGER_DAEMON_RESET_FAKE_LOAD_OUTCOME": outcome,
				"LOCALMODELS_STATE":                     stateDir,
				"PATH":                                  os.Getenv("PATH"),
			},
			JobDirectory:      filepath.Join(root, "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			EnsureLoadTimeout: 10 * time.Second,
		})
		t.Cleanup(lib.Close)

		snap := lib.Refresh(context.Background())
		if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
			t.Fatalf("expected initial real Library snapshot loaded, got %+v", snap)
		}
		lib.SetIdleUnloadTTL(30 * time.Minute)

		d := &Daemon{
			computerID:           "comp-real-lib-reset",
			localModels:          lib,
			defaultIdleUnloadTTL: 10 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(root, "lh-real-lib.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		t.Cleanup(func() { _ = svc.Close() })
		d.healthService = svc

		nowMs := time.Now().UnixMilli()
		if _, err := svc.Store().SetOverride(lh.KnobIdleUnloadTTLSec, "1800", "snap-real", true); err != nil {
			t.Fatalf("SetOverride: %v", err)
		}
		if err := svc.Store().CreateSnapshot(lh.SnapshotRecord{
			Snapshot: lh.TuningSnapshot{
				SnapshotID:     "snap-real",
				IdempotencyKey: "idem-real",
				ReportID:       "rep-real",
				FindingIDs:     []string{"f-real"},
				ComputerID:     d.computerID,
				ExecutionMode:  lh.ExecutionModeUserConfirmed,
				Status:         lh.SnapshotStatusApplied,
				CanRollback:    true,
				CreatedAtMs:    nowMs,
			},
			DiffSteps: []lh.MutationStep{
				{KnobKey: lh.KnobIdleUnloadTTLSec, Layer: lh.LayerDaemon, BeforeValue: "600", AfterValue: "1800"},
			},
			UpdatedAtMs: nowMs,
		}); err != nil {
			t.Fatalf("CreateSnapshot: %v", err)
		}
		if err := svc.Store().UpsertVerification(lh.VerificationRecord{
			Verification: lh.Verification{
				VerificationID:  "ver-real",
				SnapshotID:      "snap-real",
				ReportID:        "rep-real",
				ComputerID:      d.computerID,
				EvalTargetEndMs: nowMs + int64(time.Hour/time.Millisecond),
				Verdict:         lh.VerdictCollecting,
			},
		}); err != nil {
			t.Fatalf("UpsertVerification: %v", err)
		}

		type resetOutcome struct {
			res localmodels.ResetDefaultsResponse
			err error
		}
		done := make(chan resetOutcome, 1)
		go func() {
			res, rerr := d.ResetLocalModelDefaults(context.Background(), modelID)
			done <- resetOutcome{res: res, err: rerr}
		}()

		// Wait until the real Library launched the reload subprocess.
		startedPath := filepath.Join(stateDir, "load-started")
		startDeadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(startDeadline) {
			if _, err := os.Stat(startedPath); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if _, err := os.Stat(startedPath); err != nil {
			t.Fatalf("real Library never started reload subprocess: %v", err)
		}

		// While the reload job is still running, ResetLocalModelDefaults MUST
		// NOT commit early on the stale pre-reload "loaded" snapshot.
		select {
		case got := <-done:
			t.Fatalf("ResetLocalModelDefaults returned early (%+v) on stale pre-reload loaded state", got)
		case <-time.After(60 * time.Millisecond):
		}

		// Release gate so the reload subprocess finishes asynchronously.
		if err := os.Remove(gatePath); err != nil {
			t.Fatalf("remove gate: %v", err)
		}

		got := <-done
		overrides, err := svc.Store().ListOverrides()
		if err != nil {
			t.Fatalf("ListOverrides: %v", err)
		}
		ver, ok, err := svc.Store().GetVerificationBySnapshot("snap-real")
		if err != nil || !ok {
			t.Fatalf("GetVerificationBySnapshot: ok=%v err=%v", ok, err)
		}

		if outcome != "loaded" {
			if got.err == nil {
				t.Fatalf("expected reload failure error for outcome=%q, got %+v", outcome, got)
			}
			if outcome != "failed_exit_no_event_unchanged_loaded" && outcome != "result_wrong_model_unchanged_loaded" && !strings.Contains(got.err.Error(), "ENGINE_START_FAILED") {
				t.Fatalf("expected ENGINE_START_FAILED error, got %+v", got)
			}
			if len(overrides) != 1 || overrides[lh.KnobIdleUnloadTTLSec].SnapshotID != "snap-real" {
				t.Fatalf("override was deleted despite async reload failure (%s): %+v", outcome, overrides)
			}
			if ver.Verification.Verdict != lh.VerdictCollecting {
				t.Fatalf("verification verdict = %q, want %q (must NOT mark rolled_back)", ver.Verification.Verdict, lh.VerdictCollecting)
			}
			return
		}

		if got.err != nil {
			t.Fatalf("ResetLocalModelDefaults failed after real post-reload loaded: %v", got.err)
		}
		if got.res.ReloadedModelID != modelID {
			t.Fatalf("ReloadedModelID = %q, want %q", got.res.ReloadedModelID, modelID)
		}
		if len(overrides) != 0 {
			t.Fatalf("expected overrides deleted after confirmed post-reload loaded, got %+v", overrides)
		}
		if ver.Verification.Verdict != lh.VerdictRolledBack {
			t.Fatalf("verification verdict = %q, want %q", ver.Verification.Verdict, lh.VerdictRolledBack)
		}
	}

	t.Run("starts loaded then async reload fails -> returns error, keeps override 1->1, does NOT mark rolled_back", func(t *testing.T) {
		t.Parallel()
		runCase(t, "failed")
	})

	t.Run("starts loaded then progress -> ENGINE_START_FAILED (exit 1) with unchanged loaded status -> fails closed, keeps override 1->1, does NOT mark rolled_back", func(t *testing.T) {
		t.Parallel()
		runCase(t, "failed_unchanged_loaded")
	})

	t.Run("starts loaded then progress -> non-zero exit without error event and unchanged loaded status -> fails closed, keeps override 1->1", func(t *testing.T) {
		t.Parallel()
		runCase(t, "failed_exit_no_event_unchanged_loaded")
	})

	t.Run("starts loaded then progress -> result ok:false ENGINE_START_FAILED (exit 0) with unchanged loaded status -> fails closed, keeps override 1->1, does NOT mark rolled_back", func(t *testing.T) {
		t.Parallel()
		runCase(t, "result_ok_false_unchanged_loaded")
	})

	t.Run("starts loaded then progress -> result ok:true for another model (exit 0) with unchanged loaded status -> fails closed, keeps override 1->1, does NOT mark rolled_back", func(t *testing.T) {
		t.Parallel()
		runCase(t, "result_wrong_model_unchanged_loaded")
	})

	t.Run("starts loaded then async reload succeeds -> waits for job settle and commits atomically", func(t *testing.T) {
		t.Parallel()
		runCase(t, "loaded")
	})
}
