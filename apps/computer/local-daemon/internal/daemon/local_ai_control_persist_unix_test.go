//go:build !windows

package daemon

import (
	"context"
	"errors"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
)

func hostUsesUPG() bool {
	uid := os.Getuid()
	gid := os.Getgid()
	u, uErr := user.LookupId(strconv.Itoa(uid))
	g, gErr := user.LookupGroupId(strconv.Itoa(gid))
	if uErr == nil && gErr == nil {
		return u.Username != "" && g.Name == u.Username
	}
	return gid == uid
}

func TestLocalAiControlPersistsAirlockAndOrgPolicyAcrossRestartUnderUmask0002(t *testing.T) {
	if !hostUsesUPG() {
		t.Skip("host primary group is not a User Private Group")
	}
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	stateDir := filepath.Join(t.TempDir(), "airlock-state")
	if err := os.MkdirAll(stateDir, 0o777); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0o775 {
		t.Fatalf("precondition stateDir perm = %v (err=%v), want 0775", info, err)
	}

	ctrl := NewLocalAiController("comp-umask0002-restart")
	ctrl.SetStateDir(stateDir)
	defer ctrl.CloseEnterpriseAudit()

	if _, err := ctrl.Execute("update_policy", mustJSON(map[string]any{
		"mode":             "strict",
		"block_categories": []string{"PRIVATE_KEY", "CONTRACT", "CONTRACT_ID"},
		"regex_rules": []map[string]any{
			{"id": "personal-ref", "name": "Ref", "pattern": `\bREF-\d{4}\b`, "category": "PROJECT_CODE"},
		},
	})); err != nil {
		t.Fatalf("update_policy under umask 0002: %v", err)
	}
	if _, err := ctrl.Execute("update_glossary", mustJSON(map[string]any{
		"entries": []map[string]any{{"term": "Project Aurora", "category": "CUSTOM_TERM"}},
	})); err != nil {
		t.Fatalf("update_glossary under umask 0002: %v", err)
	}
	if _, err := ctrl.Execute("set_game_mode", mustJSON(map[string]any{"enabled": false})); err != nil {
		t.Fatalf("set_game_mode under umask 0002: %v", err)
	}
	if _, err := ctrl.Execute("update_org_policy", mustJSON(map[string]any{
		"version":                   "org-umask-v1",
		"locked":                    true,
		"min_mode":                  "standard",
		"required_block_categories": []string{"PRIVATE_KEY", "CONTRACT_ID"},
		"org_glossary": []map[string]any{
			{"term": "OrgSecretCodename", "category": "CUSTOM_TERM"},
		},
		"disallow_cloud_override": true,
	})); err != nil {
		t.Fatalf("update_org_policy under umask 0002: %v", err)
	}

	// Verify directory tightened to 0700 and both files are 0600.
	if info, err := os.Stat(stateDir); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("stateDir perm = %04o (err=%v), want 0700", info.Mode().Perm(), err)
	}
	for _, name := range []string{airlockConfigFileName, orgPolicyFileName} {
		info, err := os.Stat(filepath.Join(stateDir, name))
		if err != nil {
			t.Fatalf("expected persisted file %s: %v", name, err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("%s perm = %04o, want 0600", name, info.Mode().Perm())
		}
	}

	// Clean restart preserves both privacy-airlock.json and org-policy.json.
	restarted := NewLocalAiController("comp-umask0002-restart")
	restarted.SetStateDir(stateDir)
	defer restarted.CloseEnterpriseAudit()

	status := restarted.airlockStatus(context.Background())
	pol := status["policy"].(LocalAiPolicyState)
	if pol.Mode != "strict" {
		t.Fatalf("restarted policy mode = %q, want strict", pol.Mode)
	}
	if restarted.GameModeController().Status().Enabled {
		t.Fatal("restarted game_mode should remain disabled")
	}
	orgStatus := restarted.orgPolicyStatus()
	if orgStatus["org_policy_locked"] != true || orgStatus["version"] != "org-umask-v1" {
		t.Fatalf("restarted org policy lost: %+v", orgStatus)
	}
	if _, err := restarted.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); !errors.Is(err, privacy.ErrOrgPolicyLocked) {
		t.Fatalf("restarted controller must reject downgrade below org floor, got %v", err)
	}

	// Tamper personal privacy-airlock.json to off and confirm org floor still wins on restart.
	tampered := []byte(`{"schema":"linger.privacy-airlock/v1","policy":{"mode":"off","block_categories":[]},"glossary":[]}`)
	if err := os.WriteFile(filepath.Join(stateDir, airlockConfigFileName), tampered, 0o600); err != nil {
		t.Fatal(err)
	}
	restartedTampered := NewLocalAiController("comp-umask0002-restart")
	restartedTampered.SetStateDir(stateDir)
	defer restartedTampered.CloseEnterpriseAudit()
	if !restartedTampered.AirlockActive() {
		t.Fatal("restarted controller must enforce persisted org policy floor even if personal config says off")
	}
}

func TestLocalAiControlFailClosedOnWorldWritableAndSymlinkStateDir(t *testing.T) {
	t.Parallel()

	base := t.TempDir()

	// 1. World-writable 0777 stateDir must fail closed without mutating policy or dir mode.
	wwDir := filepath.Join(base, "ww-state")
	if err := os.Mkdir(wwDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(wwDir, 0o777); err != nil {
		t.Fatal(err)
	}
	ctrlWW := NewLocalAiController("comp-ww-failclosed")
	ctrlWW.SetStateDir(wwDir)
	defer ctrlWW.CloseEnterpriseAudit()

	var persistErr *AirlockPersistError
	if _, err := ctrlWW.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError for 0777 stateDir update_policy, got %v", err)
	}
	if !ctrlWW.AirlockActive() {
		t.Fatal("failed update_policy(off) in 0777 stateDir mutated in-memory policy")
	}
	if _, err := ctrlWW.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-ww",
		"locked":   true,
		"min_mode": "strict",
	})); !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError for 0777 stateDir update_org_policy, got %v", err)
	}
	if ctrlWW.policyEngine.HasOrgPolicy() {
		t.Fatal("failed update_org_policy in 0777 stateDir mutated in-memory org policy")
	}
	if info, err := os.Stat(wwDir); err != nil || info.Mode().Perm() != 0o777 {
		t.Fatalf("0777 stateDir mode was mutated: got %04o (err=%v)", info.Mode().Perm(), err)
	}

	// 2. Symlink stateDir must fail closed without mutating policy or target.
	realDir := filepath.Join(base, "real-state")
	if err := os.Mkdir(realDir, 0o700); err != nil {
		t.Fatal(err)
	}
	symDir := filepath.Join(base, "sym-state")
	if err := os.Symlink(realDir, symDir); err != nil {
		t.Fatal(err)
	}
	ctrlSym := NewLocalAiController("comp-sym-failclosed")
	ctrlSym.SetStateDir(symDir)
	defer ctrlSym.CloseEnterpriseAudit()

	if _, err := ctrlSym.Execute("update_policy", mustJSON(map[string]any{"mode": "off"})); !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError for symlink stateDir update_policy, got %v", err)
	}
	if !ctrlSym.AirlockActive() {
		t.Fatal("failed update_policy(off) in symlink stateDir mutated in-memory policy")
	}
	if _, err := ctrlSym.Execute("update_org_policy", mustJSON(map[string]any{
		"version":  "org-sym",
		"locked":   true,
		"min_mode": "strict",
	})); !errors.As(err, &persistErr) {
		t.Fatalf("expected AirlockPersistError for symlink stateDir update_org_policy, got %v", err)
	}
	if ctrlSym.policyEngine.HasOrgPolicy() {
		t.Fatal("failed update_org_policy in symlink stateDir mutated in-memory org policy")
	}
}
