package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControlFailClosedOnAirlockAndOrgPolicyPersistenceFailure(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	if err := privatefs.EnsureDir(stateDir); err != nil {
		t.Fatal(err)
	}
	ctrl := NewLocalAiController("comp-persist-failclosed")
	ctrl.SetStateDir(stateDir)
	defer ctrl.CloseEnterpriseAudit()

	// Seed valid persisted baseline state.
	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":             "standard",
		"block_categories": []string{"PRIVATE_KEY", "CONTRACT"},
	})); err != nil {
		t.Fatalf("seed update_policy: %v", err)
	}
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{{"term": "InitialTerm", "category": "CUSTOM_TERM"}},
	})); err != nil {
		t.Fatalf("seed update_glossary: %v", err)
	}
	if _, err := ctrl.Execute("set_game_mode", mustJSON(map[string]any{"enabled": true})); err != nil {
		t.Fatalf("seed set_game_mode: %v", err)
	}

	var policyChangeCalls atomic.Int32
	ctrl.SetOnAirlockPolicyChange(func() { policyChangeCalls.Add(1) })

	// Replace privacy-airlock.json with a directory so privatefs.WriteFile fails
	// deterministically on all operating systems (Linux, macOS, and Windows).
	airlockPath := filepath.Join(stateDir, airlockConfigFileName)
	if err := os.Remove(airlockPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(airlockPath, 0o700); err != nil {
		t.Fatal(err)
	}

	// 1. update_policy must fail closed without mutating in-memory policy or firing callbacks.
	_, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":             "off",
		"block_categories": []string{},
	}))
	var persistErr *AirlockPersistError
	if !errors.As(err, &persistErr) || persistErr.Code != errorCodeAirlockPersistFailed {
		t.Fatalf("update_policy expected AirlockPersistError, got %v", err)
	}
	if !ctrl.AirlockActive() {
		t.Fatal("failed update_policy(off) must not disable in-memory Airlock")
	}
	status := ctrl.airlockStatus(context.Background())
	pol := status["policy"].(LocalAiPolicyState)
	if pol.Mode != "standard" || len(pol.BlockCategories) != 2 {
		t.Fatalf("in-memory policy mutated after persist failure: %+v", pol)
	}
	if policyChangeCalls.Load() != 0 {
		t.Fatalf("onAirlockPolicyChange fired %d times after failed persist", policyChangeCalls.Load())
	}

	// 2. update_glossary must fail closed without mutating in-memory glossary.
	_, err = ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{{"term": "UnpersistedTerm", "category": "CUSTOM_TERM"}},
	}))
	if !errors.As(err, &persistErr) {
		t.Fatalf("update_glossary expected AirlockPersistError, got %v", err)
	}
	status = ctrl.airlockStatus(context.Background())
	glossary := status["glossary"].([]LocalAiGlossaryEntry)
	if len(glossary) != 1 || glossary[0].Term != "InitialTerm" {
		t.Fatalf("in-memory glossary mutated after persist failure: %+v", glossary)
	}

	// 3. set_game_mode must fail closed without mutating in-memory game mode.
	_, err = ctrl.Execute("set_game_mode", mustJSON(map[string]any{"enabled": false}))
	if !errors.As(err, &persistErr) {
		t.Fatalf("set_game_mode expected AirlockPersistError, got %v", err)
	}
	if !ctrl.GameModeController().Status().Enabled {
		t.Fatal("in-memory game mode mutated after persist failure")
	}

	// 4. update_org_policy must fail closed AND roll back org-policy.json when
	// paired privacy-airlock.json persistence fails.
	_, err = ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":                 "org-rollback-1",
		"locked":                  true,
		"min_mode":                "strict",
		"disallow_cloud_override": true,
	}))
	if !errors.As(err, &persistErr) {
		t.Fatalf("update_org_policy expected AirlockPersistError, got %v", err)
	}
	if ctrl.policyEngine.HasOrgPolicy() {
		t.Fatal("in-memory PolicyEngine org policy mutated after persist failure")
	}
	if st := ctrl.orgPolicyStatus(); st["org_policy_locked"] != false {
		t.Fatalf("org_policy_status mutated after persist failure: %+v", st)
	}
	if _, statErr := os.Lstat(filepath.Join(stateDir, orgPolicyFileName)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("org-policy.json must be rolled back when paired airlock persist fails, stat err=%v", statErr)
	}
	if policyChangeCalls.Load() != 0 {
		t.Fatalf("onAirlockPolicyChange fired %d times after failed org policy persist", policyChangeCalls.Load())
	}

	// 5. Wire handler emits AIRLOCK_PERSIST_FAILED (retryable=true) instead of succeeding.
	d := &Daemon{
		computerID:     "comp-persist-failclosed",
		owners:         []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		localAiControl: ctrl,
		controlPlane:   transport.GatewayControlPlane{URL: "ws://127.0.0.1:18080/v0/runner-gateway", BearerToken: "tok"},
	}
	stream := &telemetryTestStream{}
	frame := wire.CapabilityLocalAiControl{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-persist-fail",
		RunnerID:        "comp-persist-failclosed",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindLocalAiControl,
		Action:          "update_policy",
		Payload:         mustJSON(map[string]any{"mode": "strict"}),
	}
	encoded, _ := json.Marshal(frame)
	if err := d.handleLocalAiControlCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilityLocalAiControl,
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       frame.CommandID,
		RunnerID:        frame.RunnerID,
		ConnectionEpoch: 1,
		Payload:         encoded,
	}); err != nil {
		t.Fatalf("handleLocalAiControlCommand: %v", err)
	}
	ev := stream.events[len(stream.events)-1]
	if ev.Type != protocol.EventCapabilityLocalAiControlFailed {
		t.Fatalf("expected failed event on persist failure, got %s", ev.Type)
	}
	var failed wire.CapabilityLocalAiControlFailed
	if err := json.Unmarshal(ev.Payload, &failed); err != nil {
		t.Fatalf("unmarshal failed event: %v", err)
	}
	if failed.Error.Code != errorCodeAirlockPersistFailed || !failed.Error.Retryable {
		t.Fatalf("unexpected wire error: %+v", failed.Error)
	}
	// P2-1: External wire error and AirlockPersistError.Error() must never leak host paths.
	for _, leaked := range []string{stateDir, filepath.Base(stateDir), airlockPath, orgPolicyFileName} {
		if leaked != "" && (strings.Contains(failed.Error.Message, leaked) || strings.Contains(persistErr.Error(), leaked)) {
			t.Fatalf("external error leaked host path token %q: wire=%q err=%q", leaked, failed.Error.Message, persistErr.Error())
		}
	}
	if len(failed.Error.Message) > maxAirlockPersistMessageLen {
		t.Fatalf("wire error message exceeded %d bytes: len=%d", maxAirlockPersistMessageLen, len(failed.Error.Message))
	}
}

func TestAirlockPersistErrorRedactsHostPathsAndBoundsLength(t *testing.T) {
	t.Parallel()

	stateDir := filepath.Join(t.TempDir(), "Application Support", "Linger State")
	orgPath := filepath.Join(stateDir, orgPolicyFileName)
	pathErr := &os.PathError{Op: "open", Path: orgPath, Err: os.ErrPermission}
	persistErr := newAirlockPersistError("Failed to persist organization security policy", pathErr)
	msg := persistErr.Error()
	for _, forbidden := range []string{stateDir, "Application Support", "Linger State", orgPolicyFileName, "/home/", "/Users/"} {
		if strings.Contains(msg, forbidden) {
			t.Fatalf("AirlockPersistError leaked %q in %q", forbidden, msg)
		}
	}
	if !strings.Contains(msg, "permission denied") {
		t.Fatalf("expected sanitized cause retained in %q", msg)
	}

	rawStringErr := errors.New("open /home/alice/secret-workspace/org-policy.json: " + strings.Repeat("x", 400))
	bounded := newAirlockPersistError("Failed to persist Privacy Airlock configuration", rawStringErr)
	if len(bounded.Error()) > maxAirlockPersistMessageLen {
		t.Fatalf("message exceeded max length %d: got %d", maxAirlockPersistMessageLen, len(bounded.Error()))
	}
	for _, forbidden := range []string{"/home/alice", "secret-workspace", orgPolicyFileName} {
		if strings.Contains(bounded.Error(), forbidden) {
			t.Fatalf("bounded error leaked %q in %q", forbidden, bounded.Error())
		}
	}
}

func TestPersistOrgPolicyAndAirlockConfigBackupFailClosedAndAtomicRollback(t *testing.T) {
	t.Parallel()

	// (a) Pre-existing oversized (>256 KiB) org-policy.json must fail closed on backup read
	// without deleting or overwriting the prior file.
	stateDirOversized := t.TempDir()
	if err := privatefs.EnsureDir(stateDirOversized); err != nil {
		t.Fatal(err)
	}
	orgPathOversized := filepath.Join(stateDirOversized, orgPolicyFileName)
	oversizedPayload := bytes.Repeat([]byte("a"), maxAirlockConfigBytes+64)
	if err := privatefs.WriteFile(orgPathOversized, oversizedPayload, false); err != nil {
		t.Fatal(err)
	}
	ctrlOversized := NewLocalAiController("comp-oversized-org")
	ctrlOversized.SetStateDir(stateDirOversized)
	defer ctrlOversized.CloseEnterpriseAudit()

	_, err := ctrlOversized.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-new",
		"locked":   true,
		"min_mode": "strict",
	}))
	var persistErr *AirlockPersistError
	if !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError for oversized pre-existing org-policy.json, got %v", err)
	}
	afterRaw, readErr := os.ReadFile(orgPathOversized)
	if readErr != nil || !bytes.Equal(afterRaw, oversizedPayload) {
		t.Fatalf("oversized prior org-policy.json was altered or deleted: len=%d err=%v", len(afterRaw), readErr)
	}

	// (b) Pre-stage failure on privacy-airlock.json leaves prior org-policy.json untouched
	// and leaves zero stray .tmp files on disk.
	stateDirStage := t.TempDir()
	if err := privatefs.EnsureDir(stateDirStage); err != nil {
		t.Fatal(err)
	}
	ctrlStage := NewLocalAiController("comp-stage-fail")
	ctrlStage.SetStateDir(stateDirStage)
	defer ctrlStage.CloseEnterpriseAudit()

	if _, err := ctrlStage.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-v1",
		"locked":   true,
		"min_mode": "standard",
	})); err != nil {
		t.Fatalf("seed org-v1: %v", err)
	}
	orgPathStage := filepath.Join(stateDirStage, orgPolicyFileName)
	beforeOrgBytes, err := os.ReadFile(orgPathStage)
	if err != nil {
		t.Fatal(err)
	}
	airlockPathStage := filepath.Join(stateDirStage, airlockConfigFileName)
	if err := os.Remove(airlockPathStage); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(airlockPathStage, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := ctrlStage.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-v2",
		"locked":   true,
		"min_mode": "strict",
	})); !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError when airlock stage fails, got %v", err)
	}
	afterOrgBytes, err := os.ReadFile(orgPathStage)
	if err != nil || !bytes.Equal(afterOrgBytes, beforeOrgBytes) {
		t.Fatalf("prior org-policy.json changed on airlock stage failure")
	}
	if entries, err := os.ReadDir(stateDirStage); err == nil {
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".tmp") {
				t.Fatalf("stray temp file left after stage failure: %s", entry.Name())
			}
		}
	}

	// (c) Post-first-publish failure restores prior org-policy.json AND double-failure
	// surfaces both publish and rollback errors.
	stateDirHook := t.TempDir()
	if err := privatefs.EnsureDir(stateDirHook); err != nil {
		t.Fatal(err)
	}
	ctrlHook := NewLocalAiController("comp-hook-rollback")
	ctrlHook.SetStateDir(stateDirHook)
	defer ctrlHook.CloseEnterpriseAudit()

	v1 := privacy.OrgPolicy{Version: "org-v1", Locked: true, MinMode: privacy.PolicyModeStandard}
	v2 := privacy.OrgPolicy{Version: "org-v2", Locked: true, MinMode: privacy.PolicyModeStrict}
	snap := buildAirlockConfigSnapshot(LocalAiPolicyState{Mode: "standard"}, nil, nil, true)
	if err := ctrlHook.persistOrgPolicyAndAirlockConfig(stateDirHook, v1, snap); err != nil {
		t.Fatalf("seed v1: %v", err)
	}
	orgPathHook := filepath.Join(stateDirHook, orgPolicyFileName)
	v1Raw, err := os.ReadFile(orgPathHook)
	if err != nil {
		t.Fatal(err)
	}

	injectedErr := errors.New("simulated second rename failure")
	err = ctrlHook.persistOrgPolicyAndAirlockConfigWithHook(stateDirHook, v2, snap, func() error {
		return injectedErr
	})
	if !errors.As(err, &persistErr) || !errors.Is(err, injectedErr) {
		t.Fatalf("expected wrapped injectedErr on second publish failure, got %v", err)
	}
	restoredRaw, err := os.ReadFile(orgPathHook)
	if err != nil || !bytes.Equal(restoredRaw, v1Raw) {
		t.Fatalf("org-policy.json was not rolled back to v1 after second publish failure")
	}

	// Simulate rollback failure too by replacing org-policy.json with a directory before returning the publish error.
	err = ctrlHook.persistOrgPolicyAndAirlockConfigWithHook(stateDirHook, v2, snap, func() error {
		_ = os.Remove(orgPathHook)
		_ = os.Mkdir(orgPathHook, 0o700)
		return injectedErr
	})
	if !errors.As(err, &persistErr) || !errors.Is(err, injectedErr) || !strings.Contains(err.Error(), "rollback failed") {
		t.Fatalf("expected combined publish+rollback error, got %v", err)
	}
}

func TestLocalAiControlOrgPolicyPersistFailurePreservesPreviousFloor(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	if err := privatefs.EnsureDir(stateDir); err != nil {
		t.Fatal(err)
	}
	ctrl := NewLocalAiController("comp-org-rollback")
	ctrl.SetStateDir(stateDir)
	defer ctrl.CloseEnterpriseAudit()

	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-v1",
		"locked":   true,
		"min_mode": "standard",
	})); err != nil {
		t.Fatalf("seed org-v1: %v", err)
	}

	// Block privacy-airlock.json with a directory while org-policy.json is writable.
	airlockPath := filepath.Join(stateDir, airlockConfigFileName)
	if err := os.Remove(airlockPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(airlockPath, 0o700); err != nil {
		t.Fatal(err)
	}

	_, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-v2",
		"locked":   true,
		"min_mode": "strict",
	}))
	var persistErr *AirlockPersistError
	if !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError for org-v2, got %v", err)
	}
	if st := ctrl.orgPolicyStatus(); st["version"] != "org-v1" || st["min_mode"] != "standard" {
		t.Fatalf("live org policy mutated after failed update: %+v", st)
	}
	// Verify disk org-policy.json was rolled back to org-v1.
	restarted := NewLocalAiController("comp-org-rollback")
	restarted.SetStateDir(stateDir)
	defer restarted.CloseEnterpriseAudit()
	if st := restarted.orgPolicyStatus(); st["version"] != "org-v1" || st["min_mode"] != "standard" {
		t.Fatalf("restarted controller did not observe rolled-back org-v1: %+v", st)
	}

	// On Unix non-root, verify clearOrgPolicy fails closed if org-policy.json cannot be removed.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		if err := os.Remove(airlockPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(stateDir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(stateDir, 0o700) }()

		_, err = ctrl.Execute("update_org_policy", mustJSON(map[string]any{"clear": true}))
		if !errors.As(err, &persistErr) {
			t.Fatalf("expected AirlockPersistError when clearOrgPolicy remove fails, got %v", err)
		}
		if st := ctrl.orgPolicyStatus(); st["org_policy_locked"] != true || st["version"] != "org-v1" {
			t.Fatalf("failed clearOrgPolicy must preserve live org policy lock: %+v", st)
		}
		if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); !errors.Is(err, privacy.ErrOrgPolicyLocked) {
			t.Fatalf("expected POLICY_LOCKED still enforced after failed clear, got %v", err)
		}
	}
}
