package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestLocalAiControlCuaBlockedAppsRPC(t *testing.T) {
	stateDir := filepath.Join(t.TempDir(), "state")
	ctrl := NewLocalAiController("comp-blocked-apps")
	ctrl.SetStateDir(stateDir)
	ctrl.SetRunningCuaAppsLister(func(context.Context) ([]permission.RunningCuaApp, error) {
		return []permission.RunningCuaApp{
			{Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password"},
		}, nil
	})

	// 1. Get initial state: 4 system entries, 0 user entries, fail_closed=false.
	initial, err := ctrl.ExecuteContext(context.Background(), actionCuaBlockedAppsGet, nil)
	if err != nil {
		t.Fatalf("cua_blocked_apps_get: %v", err)
	}
	if initial["fail_closed"] != false {
		t.Fatalf("expected fail_closed=false, got %#v", initial["fail_closed"])
	}
	sysEntries, ok := initial["system_entries"].([]any)
	if !ok || len(sysEntries) != 4 {
		t.Fatalf("expected 4 system_entries, got %#v", initial["system_entries"])
	}

	// 2. Set valid blocked entries and verify atomic persistence + hot store update.
	setPayload := json.RawMessage(`{"entries":[{"id":"preset-1password","label":"1Password","match_kind":"bundle_id","pattern":"Com.1Password.1Password","source":"preset"}]}`)
	updated, err := ctrl.ExecuteContext(context.Background(), actionCuaBlockedAppsSet, setPayload)
	if err != nil {
		t.Fatalf("cua_blocked_apps_set: %v", err)
	}
	entries, ok := updated["entries"].([]any)
	if !ok || len(entries) != 1 {
		t.Fatalf("expected 1 persisted entry, got %#v", updated["entries"])
	}
	if matched, label, _, _ := ctrl.CuaBlockedAppsStore().MatchIdentity(permission.CuaAppIdentity{BundleID: "com.1password.1password"}); !matched || label != "1Password" {
		t.Fatalf("hot store mismatch: matched=%v label=%q", matched, label)
	}

	// 3. Invalid payload returns structured INVALID_REQUEST wire code.
	if _, err := ctrl.ExecuteContext(context.Background(), actionCuaBlockedAppsSet, json.RawMessage(`{"entries":[{"match_kind":"process_name","pattern":"*"}]}`)); err == nil {
		t.Fatal("expected error for wildcard pattern")
	} else if code, _, _ := classifyLocalAiControlErrorWithEnterprise(err); code != "INVALID_REQUEST" {
		t.Fatalf("wire code = %q, want INVALID_REQUEST (%v)", code, err)
	}

	// 4. Running apps picker returns only app identity metadata (no window titles).
	running, err := ctrl.ExecuteContext(context.Background(), actionCuaBlockedAppsListRunning, nil)
	if err != nil {
		t.Fatalf("cua_blocked_apps_list_running: %v", err)
	}
	apps, ok := running["apps"].([]any)
	if !ok || len(apps) != 1 {
		t.Fatalf("expected 1 running app, got %#v", running["apps"])
	}
	appMap, _ := apps[0].(map[string]any)
	if _, hasTitle := appMap["title"]; hasTitle {
		t.Fatalf("running app picker must NEVER expose window title: %#v", appMap)
	}

	// 5. Corrupted persisted file reports fail_closed=true on reload.
	if err := os.WriteFile(filepath.Join(stateDir, permission.CuaBlockedAppsFileName), []byte(`{corrupted`), 0o600); err != nil {
		t.Fatal(err)
	}
	ctrlCorrupt := NewLocalAiController("comp-blocked-apps")
	ctrlCorrupt.SetStateDir(stateDir)
	corruptRes, err := ctrlCorrupt.ExecuteContext(context.Background(), actionCuaBlockedAppsGet, nil)
	if err != nil {
		t.Fatalf("cua_blocked_apps_get on corrupt store: %v", err)
	}
	if corruptRes["fail_closed"] != true {
		t.Fatalf("expected fail_closed=true on corrupt file, got %#v", corruptRes)
	}
}
