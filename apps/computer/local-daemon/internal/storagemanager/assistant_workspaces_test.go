package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

func TestValidateAssistantWorkspacePathBlacklistAndCrossPlatform(t *testing.T) {
	homePosix := "/Users/alice"
	statePosix := "/Users/alice/Library/Application Support/LingerX/computer/state"
	userDataPosix := "/Users/alice/Library/Application Support/LingerX"

	posixOpts := WorkspacePathValidationOptions{
		Platform:             "darwin",
		HomeDir:              homePosix,
		ProtectedPaths:       []string{statePosix, userDataPosix},
		SkipFilesystemChecks: true,
	}

	rejectedPosix := []string{
		"",
		"relative/path",
		"/",
		"/Users",
		"/Users/alice",
		"/System",
		"/System/Library",
		"/Library",
		"/Library/Preferences",
		"/usr",
		"/usr/local",
		"/etc",
		"/private/etc",
		"/bin",
		"/sbin",
		"/Applications",
		"/Users/alice/.ssh",
		"/Users/alice/.ssh/keys",
		"/Users/alice/.aws",
		"/Users/alice/.gnupg",
		"/Users/alice/.lingerx",
		"/Users/alice/.lingerx/data",
		"/Users/alice/Library",
		"/Users/alice/Library/Application Support",
		"/Users/alice/Library/Application Support/LingerX",
		"/Users/alice/Library/Application Support/LingerX/computer/state",
		"/Users/alice/Library/Keychains",
		"/Users/alice/bad\x00path",
	}
	for _, cand := range rejectedPosix {
		if err := ValidateAssistantWorkspacePath(cand, posixOpts); !errors.Is(err, ErrUnsafeWorkspacePath) {
			t.Errorf("expected POSIX path %q to be rejected with ErrUnsafeWorkspacePath, got %v", cand, err)
		}
	}

	allowedPosix := []string{
		"/Users/alice/LingerX/Assistants",
		"/Users/alice/Documents/MyAssistants",
		"/Users/alice/Desktop/ResearchOutput",
	}
	for _, cand := range allowedPosix {
		if err := ValidateAssistantWorkspacePath(cand, posixOpts); err != nil {
			t.Errorf("expected POSIX path %q to be allowed, got %v", cand, err)
		}
	}

	winOpts := WorkspacePathValidationOptions{
		Platform: "windows",
		HomeDir:  `C:\Users\Alice`,
		ProtectedPaths: []string{
			`C:\Users\Alice\AppData\Roaming\LingerX\computer\state`,
		},
		Env: map[string]string{
			"SystemRoot":   `C:\Windows`,
			"SystemDrive":  "C:",
			"APPDATA":      `C:\Users\Alice\AppData\Roaming`,
			"LOCALAPPDATA": `C:\Users\Alice\AppData\Local`,
		},
		SkipFilesystemChecks: true,
	}
	rejectedWin := []string{
		`C:\`,
		`D:\`,
		`\\server\share`,
		`\\.\PhysicalDrive0`,
		`C:\Users`,
		`C:\Users\Alice`,
		`C:\Windows`,
		`C:\Windows\System32`,
		`C:\Program Files`,
		`C:\Program Files (x86)\Test`,
		`C:\ProgramData`,
		`C:\Users\Alice\.ssh`,
		`C:\Users\Alice\.aws`,
		`C:\Users\Alice\.gnupg`,
		`C:\Users\Alice\.lingerx`,
		`C:\Users\Alice\AppData\Roaming`,
		`C:\Users\Alice\AppData\Roaming\LingerX\computer\state`,
	}
	for _, cand := range rejectedWin {
		if err := ValidateAssistantWorkspacePath(cand, winOpts); !errors.Is(err, ErrUnsafeWorkspacePath) {
			t.Errorf("expected Windows path %q to be rejected with ErrUnsafeWorkspacePath, got %v", cand, err)
		}
	}
	if err := ValidateAssistantWorkspacePath(`C:\Users\Alice\LingerX\Assistants`, winOpts); err != nil {
		t.Errorf("expected default Windows assistants path to be allowed, got %v", err)
	}
}

func TestValidateAssistantWorkspacePathRejectsAncestorSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	realTarget := filepath.Join(base, "outside-real")
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(realTarget, 0o755); err != nil {
		t.Fatal(err)
	}

	linkParent := filepath.Join(homeDir, "linked-parent")
	if err := os.Symlink(realTarget, linkParent); err != nil {
		t.Fatal(err)
	}

	opts := WorkspacePathValidationOptions{
		HomeDir:        homeDir,
		ProtectedPaths: []string{stateDir},
	}

	// Direct symlink target must be rejected.
	if err := ValidateAssistantWorkspacePath(linkParent, opts); !errors.Is(err, ErrUnsafeWorkspacePath) {
		t.Fatalf("expected direct symlink to be rejected, got %v", err)
	}
	// Child beneath a symlinked ancestor must also be rejected.
	if err := ValidateAssistantWorkspacePath(filepath.Join(linkParent, "Assistants", "AgentA"), opts); !errors.Is(err, ErrUnsafeWorkspacePath) {
		t.Fatalf("expected child of symlinked ancestor to be rejected, got %v", err)
	}
	// Real non-symlink directory under homeDir must pass.
	realValid := filepath.Join(homeDir, "LingerX", "Assistants")
	if err := ValidateAssistantWorkspacePath(realValid, opts); err != nil {
		t.Fatalf("expected real path %q to pass, got %v", realValid, err)
	}
}

func TestSanitizeAssistantFolderNameAndDeterministicCollisions(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"\u7814\u7a76\u52a9\u624b", "\u7814\u7a76\u52a9\u624b"},
		{"  My / Agent: *?<>| \\ Name  ", "My Agent Name"},
		{"...", "Assistant"},
		{"..", "Assistant"},
		{"", "Assistant"},
		{"CON", "CON-folder"},
		{"nul.txt", "nul.txt-folder"},
		{"com1", "com1-folder"},
		{"LPT9", "LPT9-folder"},
		{"trailing.dots...   ", "trailing.dots"},
	}
	for _, tc := range cases {
		got := SanitizeAssistantFolderName(tc.in)
		if got != tc.want {
			t.Errorf("SanitizeAssistantFolderName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	// Very long CJK name is bounded safely.
	longName := strings.Repeat("\u7814\u7a76\u5206\u6790", 40)
	gotLong := SanitizeAssistantFolderName(longName)
	if len(gotLong) > maxFolderNameUTF8Bytes {
		t.Fatalf("sanitized long name exceeds %d bytes: %d", maxFolderNameUTF8Bytes, len(gotLong))
	}

	// Deterministic collision suffix & stability across renames.
	state := persistedAssistantWorkspaces{Assistants: map[string]persistedAssistantEntry{}}
	researchZH := "\u7814\u7a76\u52a9\u624b"
	first, _ := allocateFolderNameLocked(&state, "agent-1", researchZH)
	second, _ := allocateFolderNameLocked(&state, "agent-2", researchZH)
	if first != researchZH {
		t.Fatalf("first folder=%q, want %q", first, researchZH)
	}
	wantSecond := researchZH + "-" + stableShortAgentHash("agent-2", 6)
	if second != wantSecond {
		t.Fatalf("second folder=%q, want %q", second, wantSecond)
	}
	// Renaming agent-1 display name must NOT change its persisted folder name.
	afterRename, _ := allocateFolderNameLocked(&state, "agent-1", "\u5168\u65b0\u540d\u5b57")
	if afterRename != researchZH {
		t.Fatalf("renaming agent-1 changed folder from %q to %q", first, afterRename)
	}
}

func TestAssistantWorkspacesConfigUpdateAndHTTP(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
	})
	handler := svc.HTTPHandler()

	// 1. Initial GET returns default ~/LingerX/Assistants root.
	req := httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status=%d body=%s", rec.Code, rec.Body.String())
	}
	var initial AssistantWorkspacesSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &initial); err != nil {
		t.Fatal(err)
	}
	wantDefault := filepath.Join(homeDir, "LingerX", "Assistants")
	if initial.EffectiveDefaultRoot != wantDefault || initial.IsCustomDefaultRoot {
		t.Fatalf("unexpected initial default root: %+v", initial)
	}

	// 2. Reject invalid opaque agent_id (path traversal / slash).
	badIDBody := `{"agent_id":"../escape","set_custom_path":` + mustMarshalJSON(filepath.Join(homeDir, "Custom")) + `}`
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(badIDBody)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad agent_id, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 3. Reject unsafe root path (home root itself).
	badPathBody := `{"set_default_root":` + mustMarshalJSON(homeDir) + `}`
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(badPathBody)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for home root path, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Valid global root update + single-assistant override.
	customRoot := filepath.Join(homeDir, "WorkspacesRoot")
	customAgentDir := filepath.Join(homeDir, "ResearchCustom")
	putRoot := `{"set_default_root":` + mustMarshalJSON(customRoot) + `}`
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(putRoot)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT default root status=%d body=%s", rec.Code, rec.Body.String())
	}

	putAgent := `{"agent_id":"agent-research","display_name":"\u7814\u7a76\u52a9\u624b","set_custom_path":` + mustMarshalJSON(customAgentDir) + `}`
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(putAgent)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT override status=%d body=%s", rec.Code, rec.Body.String())
	}
	var updated AssistantWorkspacesSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.EffectiveDefaultRoot != customRoot || !updated.IsCustomDefaultRoot {
		t.Fatalf("expected custom root %q, got %+v", customRoot, updated)
	}
	if len(updated.Assistants) != 1 || updated.Assistants[0].EffectivePath != customAgentDir || !updated.Assistants[0].IsCustomOverride {
		t.Fatalf("unexpected assistants after override: %+v", updated.Assistants)
	}
}

func TestMigrateAssistantLegacyOutputsSafetyAndCollisionHandling(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink test requires Unix")
	}
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	outsideDir := filepath.Join(base, "outside")
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideSecret := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("TOP-SECRET"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Create two legacy context-views for agent-a with overlapping filenames + skipped entries.
	ctx1WS := filepath.Join(stateDir, "context-views", "ctxhash0001", "workspace")
	ctx2WS := filepath.Join(stateDir, "context-views", "ctxhash0002", "workspace")
	writeBytes(t, filepath.Join(ctx1WS, "playground", "report.md"), 128)
	writeBytes(t, filepath.Join(ctx1WS, "playground", "sub", "chart.csv"), 64)
	writeBytes(t, filepath.Join(ctx1WS, "playground", ".teamhub", "secret.json"), 32)
	writeBytes(t, filepath.Join(ctx1WS, "playground", ".agents", "skills", "x.md"), 32)
	writeBytes(t, filepath.Join(ctx1WS, "playground", "node_modules", "pkg", "index.js"), 32)
	writeBytes(t, filepath.Join(ctx1WS, "playground", ".venv", "bin", "python"), 32)
	writeBytes(t, filepath.Join(ctx1WS, "playground", ".hidden"), 16)
	if err := os.Symlink(outsideSecret, filepath.Join(ctx1WS, "playground", "escape.txt")); err != nil {
		t.Fatal(err)
	}
	// Overlapping filename in second context must get -1 suffix rather than overwriting!
	if err := os.MkdirAll(filepath.Join(ctx2WS, "playground"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ctx2WS, "playground", "report.md"), bytes.Repeat([]byte("b"), 200), 0o600); err != nil {
		t.Fatal(err)
	}

	activeOps := []ActiveOperation{{OperationID: "op-1", AgentID: "agent-a"}}
	fixedNow := time.Date(2026, 12, 22, 3, 15, 0, 0, time.UTC)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		Now:            func() time.Time { return fixedNow },
		ActiveOperations: func() []ActiveOperation {
			return activeOps
		},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{ExecutionContextKey: "k1", AgentID: "agent-a", WorkspacePath: ctx1WS},
				{ExecutionContextKey: "k2", AgentID: "agent-a", WorkspacePath: ctx2WS},
			}, nil
		},
	})
	handler := svc.HTTPHandler()

	// 1. While agent-a has an active operation, POST migrate MUST return 409 ASSISTANT_ACTIVE.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(`{"agent_id":"agent-a"}`)))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "ASSISTANT_ACTIVE") {
		t.Fatalf("expected 409 ASSISTANT_ACTIVE while active, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Arbitrary path fields in migrate request MUST be rejected with 400.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(`{"agent_id":"agent-a","source_path":"/etc"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for unknown field in migrate request, got %d", rec.Code)
	}

	// 3. Once idle, migration copies ONLY visible user files, preserves source, skips protected/symlink entries, and avoids overwrite collisions.
	activeOps = nil
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(`{"agent_id":"agent-a","display_name":"\u7814\u7a76\u52a9\u624b"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on idle migrate, got %d body=%s", rec.Code, rec.Body.String())
	}
	var migRes AssistantWorkspaceMigrateResult
	if err := json.Unmarshal(rec.Body.Bytes(), &migRes); err != nil {
		t.Fatal(err)
	}
	if migRes.CopiedFiles != 3 || migRes.CopiedBytes != 128+64+200 || len(migRes.Errors) != 0 {
		t.Fatalf("unexpected migration result: %+v", migRes)
	}
	if migRes.SkippedItems < 6 {
		t.Fatalf("expected skipped protected/dotfile/symlink items >= 6, got %d", migRes.SkippedItems)
	}
	if !strings.HasSuffix(migRes.DestinationPath, "Migrated-20261222-031500") {
		t.Fatalf("unexpected destination path: %q", migRes.DestinationPath)
	}
	// Verify both colliding report.md files exist intact without overwrite.
	firstReport, err := os.ReadFile(filepath.Join(migRes.DestinationPath, "report.md"))
	if err != nil || len(firstReport) != 128 {
		t.Fatalf("expected first report.md len 128, got len=%d err=%v", len(firstReport), err)
	}
	secondReport, err := os.ReadFile(filepath.Join(migRes.DestinationPath, "report-1.md"))
	if err != nil || len(secondReport) != 200 {
		t.Fatalf("expected colliding report-1.md len 200, got len=%d err=%v", len(secondReport), err)
	}
	// Verify skipped entries were NOT copied.
	for _, forbidden := range []string{".teamhub", ".agents", "node_modules", ".venv", ".hidden", "escape.txt"} {
		if _, statErr := os.Lstat(filepath.Join(migRes.DestinationPath, forbidden)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("forbidden entry %q should not have been migrated", forbidden)
		}
	}
	// Source files MUST still exist untouched!
	if _, err := os.Stat(filepath.Join(ctx1WS, "playground", "report.md")); err != nil {
		t.Fatalf("source report.md was modified or deleted: %v", err)
	}
	if _, err := os.Stat(filepath.Join(ctx2WS, "playground", "report.md")); err != nil {
		t.Fatalf("source ctx2 report.md was modified or deleted: %v", err)
	}

	// 4. Second migration at same timestamp creates Migrated-20261222-031500-1 (never overwrites).
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(`{"agent_id":"agent-a"}`)))
	if rec.Code != http.StatusOK {
		t.Fatalf("second migrate status=%d body=%s", rec.Code, rec.Body.String())
	}
	var migRes2 AssistantWorkspaceMigrateResult
	if err := json.Unmarshal(rec.Body.Bytes(), &migRes2); err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(migRes2.DestinationPath, "Migrated-20261222-031500-1") {
		t.Fatalf("expected -1 destination suffix on same-second re-migrate, got %q", migRes2.DestinationPath)
	}
}

func TestConfigSyncPreservesOtherFields(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(base, "config.json")
	raw := `{"runner_id":"comp-1","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(cfgPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     cfgPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	// Use a second temp dir outside `base` (since base is protected as config dir).
	outsideHome := t.TempDir()
	svc.deps.HomeDirectory = outsideHome
	customRoot := filepath.Join(outsideHome, "MyAssistants")
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &customRoot,
		AgentID:        "actor-1",
		DisplayName:    "Analyst",
		EnsureAgent:    true,
	}); err != nil {
		t.Fatalf("UpdateAssistantWorkspaceConfig: %v", err)
	}
	data, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		RunnerID                      string                                               `json:"runner_id"`
		DefaultAssistantWorkspaceRoot string                                               `json:"default_assistant_workspace_root"`
		AssistantWorkspaceOverrides   map[string]computerconfig.AssistantWorkspaceOverride `json:"assistant_workspace_overrides"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.RunnerID != "comp-1" || parsed.DefaultAssistantWorkspaceRoot != customRoot {
		t.Fatalf("config.json did not persist properly: %+v", parsed)
	}
	if parsed.AssistantWorkspaceOverrides["actor-1"].FolderName != "Analyst" {
		t.Fatalf("expected FolderName Analyst in config.json, got %+v", parsed.AssistantWorkspaceOverrides)
	}
}

func mustMarshalJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(raw)
}
