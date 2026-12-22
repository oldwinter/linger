package storagemanager

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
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
		{"CON", "CON_1"},
		{"CON.txt", "CON_1.txt"},
		{"nul.txt", "nul_1.txt"},
		{"NUL.md", "NUL_1.md"},
		{"lpt1.tar.gz", "lpt1_1.tar.gz"},
		{"aux.", "aux_1"},
		{"com1", "com1_1"},
		{"LPT9", "LPT9_1"},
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
	if migRes.Status != MigrationStatusCompleted {
		t.Fatalf("expected status completed, got %q", migRes.Status)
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

func TestMigrationAtomicPublishPreservesConcurrentUserFilesAndCleansTemp(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-p0", "workspace")
	if err := os.MkdirAll(filepath.Join(ctxWS, "playground"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ctxWS, "playground", "report.md"), []byte("FROM-LEGACY"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Concurrent user/cloud-sync file appears right before publish -> user file untouched,
	// migrated copy published atomically to report-1.md, zero temp files left.
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		Now:            func() time.Time { return time.Date(2026, 12, 22, 4, 0, 0, 0, time.UTC) },
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-p0", AgentID: "agent-p0", WorkspacePath: ctxWS}}, nil
		},
	})
	injected := false
	svc.onBeforePublishMigrationFile = func(dstRoot *os.Root, cand string) error {
		if cand == "report.md" && !injected {
			injected = true
			f, err := dstRoot.OpenFile("report.md", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
			if err != nil {
				return err
			}
			_, _ = f.Write([]byte("USER-SYNC-VERSION"))
			return f.Close()
		}
		return nil
	}

	res, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{
		AgentID:     "agent-p0",
		DisplayName: "P0Agent",
	})
	if err != nil {
		t.Fatalf("MigrateAssistantLegacyOutputs: %v", err)
	}
	if res.Status != MigrationStatusCompleted || res.CopiedFiles != 1 {
		t.Fatalf("unexpected res: %+v", res)
	}
	userData, err := os.ReadFile(filepath.Join(res.DestinationPath, "report.md"))
	if err != nil || string(userData) != "USER-SYNC-VERSION" {
		t.Fatalf("user file at report.md was overwritten or removed: data=%q err=%v", string(userData), err)
	}
	migData, err := os.ReadFile(filepath.Join(res.DestinationPath, "report-1.md"))
	if err != nil || string(migData) != "FROM-LEGACY" {
		t.Fatalf("migrated file missing at report-1.md: data=%q err=%v", string(migData), err)
	}
	assertNoTempMigrationFiles(t, res.DestinationPath)

	// 2. Copy failure mid-transfer MUST clean ONLY private temp file and NEVER delete existing final filename.
	destDir := t.TempDir()
	srcDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(srcDir, "report.md"), bytes.Repeat([]byte("x"), 1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(destDir, "report.md"), []byte("EXISTING-USER-DATA"), 0o600); err != nil {
		t.Fatal(err)
	}
	srcRoot, err := os.OpenRoot(srcDir)
	if err != nil {
		t.Fatal(err)
	}
	defer srcRoot.Close()
	dstRoot, err := os.OpenRoot(destDir)
	if err != nil {
		t.Fatal(err)
	}
	defer dstRoot.Close()

	svcFail := NewService(Dependencies{StateDirectory: stateDir, HomeDirectory: homeDir})
	svcFail.onMigrationChunkCopied = func(int64) error {
		return errors.New("simulated disk io failure")
	}
	if _, copyErr := svcFail.copyFileVerifiedRoot(context.Background(), srcRoot, dstRoot, "report.md", 1024, &migrationByteBudget{remaining: 10_000}); copyErr == nil {
		t.Fatal("expected simulated io failure")
	}
	preserved, err := os.ReadFile(filepath.Join(destDir, "report.md"))
	if err != nil || string(preserved) != "EXISTING-USER-DATA" {
		t.Fatalf("existing user file was modified/deleted on copy error: data=%q err=%v", string(preserved), err)
	}
	assertNoTempMigrationFiles(t, destDir)

	// 3. Hardlink-unsupported filesystem fails closed with ErrHardlinkUnsupported:
	// NEVER deletes existing user file, NEVER writes unverified copy to cand,
	// and cleans up all private temp files (P0-1 + P1-10).
	svcUnsupported := NewService(Dependencies{StateDirectory: stateDir, HomeDirectory: homeDir})
	svcUnsupported.disableHardlinkPublish = true
	_, unsupportedErr := svcUnsupported.copyFileVerifiedRoot(context.Background(), srcRoot, dstRoot, "report.md", 1024, &migrationByteBudget{remaining: 10_000})
	if !errors.Is(unsupportedErr, ErrHardlinkUnsupported) {
		t.Fatalf("expected ErrHardlinkUnsupported when hardlinks unsupported, got: %v", unsupportedErr)
	}
	preserved2, err := os.ReadFile(filepath.Join(destDir, "report.md"))
	if err != nil || string(preserved2) != "EXISTING-USER-DATA" {
		t.Fatalf("existing user file was modified/deleted on hardlink unsupported: data=%q err=%v", string(preserved2), err)
	}
	if _, err := os.Stat(filepath.Join(destDir, "report-1.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("must not create fallback report-1.md when hardlink unsupported, err=%v", err)
	}
	assertNoTempMigrationFiles(t, destDir)

	// 4. Context cancelled right before publish exits immediately, leaves existing
	// user file untouched, and cleans up private temp file (P1-10).
	cancelCtx, cancel := context.WithCancel(context.Background())
	svcCancel := NewService(Dependencies{StateDirectory: stateDir, HomeDirectory: homeDir})
	svcCancel.onBeforePublishMigrationFile = func(*os.Root, string) error {
		cancel()
		return cancelCtx.Err()
	}
	_, cancelErr := svcCancel.copyFileVerifiedRoot(cancelCtx, srcRoot, dstRoot, "report.md", 1024, &migrationByteBudget{remaining: 10_000})
	if !errors.Is(cancelErr, context.Canceled) {
		t.Fatalf("expected context.Canceled during publish, got: %v", cancelErr)
	}
	preserved3, err := os.ReadFile(filepath.Join(destDir, "report.md"))
	if err != nil || string(preserved3) != "EXISTING-USER-DATA" {
		t.Fatalf("existing user file was modified/deleted on publish cancel: data=%q err=%v", string(preserved3), err)
	}
	assertNoTempMigrationFiles(t, destDir)
}

func assertNoTempMigrationFiles(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir(%s): %v", dir, err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".linger-migrate-") {
			t.Fatalf("leaked private migration temp file %q in %s", entry.Name(), dir)
		}
	}
}

func TestAssistantWorkspacesRevisionOfflineEditAndAtomicNoHalfCommit(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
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
	handler := svc.HTTPHandler()

	// 1. Empty string on set_default_root without reset_default_root MUST be rejected (explicit reset semantics).
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(`{"set_default_root":""}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for empty set_default_root, got %d", rec.Code)
	}

	// 2. Contradictory set + reset MUST be rejected.
	rootA := filepath.Join(homeDir, "RootA")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(`{"set_default_root":`+mustMarshalJSON(rootA)+`,"reset_default_root":true}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for contradictory set+reset, got %d", rec.Code)
	}

	// 3. Valid update increments ConfigRevision to 1.
	sum1, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootA,
	})
	if err != nil || sum1.ConfigRevision != 1 || sum1.EffectiveDefaultRoot != rootA {
		t.Fatalf("sum1=%+v err=%v", sum1, err)
	}

	// 4. Stale expected_revision MUST return ErrConfigConflict (409).
	staleRev := int64(0)
	rootB := filepath.Join(homeDir, "RootB")
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		ExpectedRevision: &staleRev,
		SetDefaultRoot:   &rootB,
	}); !errors.Is(err, ErrConfigConflict) {
		t.Fatalf("expected ErrConfigConflict for stale revision, got %v", err)
	}

	// 5. Simulated ConfigPath write failure MUST NOT half-commit assistant-workspaces.json.
	svc.injectConfigSyncError = func() error { return errors.New("simulated config write failure") }
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootB,
	}); err == nil {
		t.Fatal("expected error when ConfigPath sync fails")
	}
	svc.injectConfigSyncError = nil
	afterFailedSync, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil || afterFailedSync.EffectiveDefaultRoot != rootA || afterFailedSync.ConfigRevision != 1 {
		t.Fatalf("assistant-workspaces.json was half-committed on ConfigPath failure: %+v err=%v", afterFailedSync, err)
	}

	// 6. Simulated state rename failure MUST roll back ConfigPath (zero half-commit).
	svc.injectStateRenameError = func() error { return errors.New("simulated rename failure") }
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootB,
	}); err == nil {
		t.Fatal("expected error when state rename fails")
	}
	svc.injectStateRenameError = nil
	diskCfgRoot, _, _, readErr := svc.readAssistantConfigTupleFromDisk(cfgPath)
	if readErr != nil || diskCfgRoot != rootA {
		t.Fatalf("ConfigPath was not rolled back on rename failure: got %q want %q err=%v", diskCfgRoot, rootA, readErr)
	}

	// 7. Offline disk edit to assistant-workspaces.json is observed (not overwritten by stale memory).
	offlineRoot := filepath.Join(homeDir, "OfflineEditedRoot")
	if err := os.MkdirAll(offlineRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	stateFile := filepath.Join(stateDir, assistantWorkspacesStateFile)
	rawState, err := os.ReadFile(stateFile)
	if err != nil {
		t.Fatal(err)
	}
	var diskState persistedAssistantWorkspaces
	if err := json.Unmarshal(rawState, &diskState); err != nil {
		t.Fatal(err)
	}
	diskState.DefaultRoot = offlineRoot
	diskState.Revision = 5
	patchedBytes, _ := json.MarshalIndent(diskState, "", "  ")
	if err := os.WriteFile(stateFile, patchedBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	observed, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil || observed.EffectiveDefaultRoot != offlineRoot || observed.ConfigRevision != 5 {
		t.Fatalf("offline disk edit was ignored: %+v err=%v", observed, err)
	}

	// 8. Explicit reset_default_root restores built-in root cleanly.
	resetSum, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		ResetDefaultRoot: true,
	})
	if err != nil || resetSum.IsCustomDefaultRoot || resetSum.ConfigRevision != 6 {
		t.Fatalf("explicit reset failed: %+v err=%v", resetSum, err)
	}
}

func TestMigrationAllowsParkedResidentsAndSharesPerAgentLock(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-park", "workspace")
	writeBytes(t, filepath.Join(ctxWS, "playground", "notes.md"), 64)

	residents := []LiveResident{
		{Provider: "codex", AgentID: "agent-parked", Parked: true},
	}
	gateBusy := false

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		LiveResidents:  func() []LiveResident { return residents },
		AcquireAgentMigrationLock: func(agentID string) (func(), bool) {
			if gateBusy {
				return nil, false
			}
			return func() {}, true
		},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-p", AgentID: "agent-parked", WorkspacePath: ctxWS}}, nil
		},
	})

	// 1. Parked resident MUST NOT mark assistant active or block migration.
	summary, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(summary.Assistants) != 1 || summary.Assistants[0].ActiveTask {
		t.Fatalf("parked resident wrongly marked assistant active: %+v", summary.Assistants)
	}
	res, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-parked"})
	if err != nil || res.Status != MigrationStatusCompleted || res.CopiedFiles != 1 {
		t.Fatalf("expected parked resident migration to succeed, got res=%+v err=%v", res, err)
	}

	// 2. Non-parked (actively leased) resident MUST block migration with ErrAssistantActive.
	residents = []LiveResident{{Provider: "codex", AgentID: "agent-parked", Parked: false}}
	if _, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-parked"}); !errors.Is(err, ErrAssistantActive) {
		t.Fatalf("expected ErrAssistantActive for non-parked resident, got %v", err)
	}

	// 3. Shared per-agent migration lock busy MUST reject with ErrAssistantActive.
	residents = nil
	gateBusy = true
	if _, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-parked"}); !errors.Is(err, ErrAssistantActive) {
		t.Fatalf("expected ErrAssistantActive when shared migration gate is held, got %v", err)
	}
}

func TestMigrationSurfacesReadErrorsAndClassifiesStatuses(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("chmod 0000 permission test requires non-root Unix")
	}
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")

	// 1. Empty playground -> MigrationStatusEmpty.
	emptyWS := filepath.Join(stateDir, "context-views", "ctx-empty", "workspace")
	if err := os.MkdirAll(filepath.Join(emptyWS, "playground"), 0o700); err != nil {
		t.Fatal(err)
	}
	svcEmpty := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-e", AgentID: "agent-empty", WorkspacePath: emptyWS}}, nil
		},
	})
	emptyRes, err := svcEmpty.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-empty"})
	if err != nil || emptyRes.Status != MigrationStatusEmpty || len(emptyRes.ErrorCodes) != 0 {
		t.Fatalf("expected empty status, got %+v err=%v", emptyRes, err)
	}

	// 2. Unreadable source playground (0000) -> MigrationStatusFailed with error code (NEVER empty).
	lockedWS := filepath.Join(stateDir, "context-views", "ctx-locked", "workspace")
	lockedPG := filepath.Join(lockedWS, "playground")
	writeBytes(t, filepath.Join(lockedPG, "secret.txt"), 32)
	if err := os.Chmod(lockedPG, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(lockedPG, 0o700) })

	svcFail := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-l", AgentID: "agent-locked", WorkspacePath: lockedWS}}, nil
		},
	})
	failRes, err := svcFail.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-locked"})
	if err != nil {
		t.Fatalf("unexpected transport err: %v", err)
	}
	if failRes.Status != MigrationStatusFailed || len(failRes.ErrorCodes) == 0 {
		t.Fatalf("expected failed status with error codes for unreadable playground, got %+v", failRes)
	}

	// 3. Partial failure (one readable + one unreadable file) -> MigrationStatusPartial.
	partialWS := filepath.Join(stateDir, "context-views", "ctx-partial", "workspace")
	partialPG := filepath.Join(partialWS, "playground")
	writeBytes(t, filepath.Join(partialPG, "a_good.txt"), 64)
	badFile := filepath.Join(partialPG, "b_unreadable.txt")
	writeBytes(t, badFile, 64)
	if err := os.Chmod(badFile, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(badFile, 0o600) })

	svcPartial := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-par", AgentID: "agent-partial", WorkspacePath: partialWS}}, nil
		},
	})
	partRes, err := svcPartial.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-partial"})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if partRes.Status != MigrationStatusPartial || partRes.CopiedFiles != 1 || len(partRes.ErrorCodes) == 0 {
		t.Fatalf("expected partial status with 1 copied file and error code, got %+v", partRes)
	}
}

func TestMigrationRespectsContextCancelAndByteBudget(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-big", "workspace")
	// Write a 600 KiB file (> 2 chunks of 256 KiB).
	writeBytes(t, filepath.Join(ctxWS, "playground", "large.bin"), 600*1024)

	// 1. Byte budget exceeded -> stops cleanly with MIGRATION_LIMIT_EXCEEDED and zero temp files.
	svcLimit := NewService(Dependencies{
		StateDirectory:    stateDir,
		HomeDirectory:     homeDir,
		ProtectedPaths:    []string{stateDir},
		MaxMigrationBytes: 300 * 1024,
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-big", AgentID: "agent-big", WorkspacePath: ctxWS}}, nil
		},
	})
	limitRes, err := svcLimit.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-big"})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if limitRes.Status != MigrationStatusFailed || !strings.Contains(strings.Join(limitRes.ErrorCodes, ","), MigrationErrLimitExceeded) {
		t.Fatalf("expected failed MIGRATION_LIMIT_EXCEEDED, got %+v", limitRes)
	}
	visibleDir := filepath.Join(homeDir, "LingerX", "Assistants", "agent-big")
	if _, statErr := os.Stat(visibleDir); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected target parent dir NOT to be created when pre-scan exceeds byte limit, statErr=%v", statErr)
	}

	// 2. Context cancellation mid-chunk -> aborts immediately and cleans temp file.
	ctx, cancel := context.WithCancel(context.Background())
	svcCancel := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-big", AgentID: "agent-cancel", WorkspacePath: ctxWS}}, nil
		},
	})
	svcCancel.onMigrationChunkCopied = func(int64) error {
		cancel()
		return nil
	}
	cancelRes, err := svcCancel.MigrateAssistantLegacyOutputs(ctx, AssistantWorkspaceMigrateRequest{AgentID: "agent-cancel"})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if cancelRes.Status != MigrationStatusFailed || !strings.Contains(strings.Join(cancelRes.ErrorCodes, ","), MigrationErrCancelled) {
		t.Fatalf("expected CANCELLED failure, got %+v", cancelRes)
	}
	assertNoTempMigrationFiles(t, filepath.Join(homeDir, "LingerX", "Assistants", "agent-cancel"))
}

func TestMigrationFreezesTargetAndRejectsConfigDriftWith409(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-drift", "workspace")
	writeBytes(t, filepath.Join(ctxWS, "playground", "out.txt"), 32)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-d", AgentID: "agent-drift", WorkspacePath: ctxWS}}, nil
		},
	})
	handler := svc.HTTPHandler()

	// Capture initial revision and path before another tab changes the default root.
	beforeSum, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	frozenRev := beforeSum.ConfigRevision
	frozenPath := beforeSum.Assistants[0].EffectivePath

	newRoot := filepath.Join(homeDir, "MovedRoot")
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &newRoot,
	}); err != nil {
		t.Fatal(err)
	}

	// Submitting migration with the old frozen revision/target MUST fail with 409 CONFIG_CONFLICT.
	body := mustMarshalJSON(AssistantWorkspaceMigrateRequest{
		AgentID:                "agent-drift",
		ExpectedConfigRevision: &frozenRev,
		ExpectedTargetPath:     frozenPath,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(body)))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "CONFIG_CONFLICT") {
		t.Fatalf("expected 409 CONFIG_CONFLICT on target drift, got %d body=%s", rec.Code, rec.Body.String())
	}
}

func TestOfflineDuplicateFolderNamesDeduplicatedOnImport(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(homeDir, 0o755); err != nil {
		t.Fatal(err)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		InitialAssistantWorkspaceOverrides: map[string]computerconfig.AssistantWorkspaceOverride{
			"mgmt-alpha": {FolderName: "Research"},
			"mgmt-beta":  {FolderName: "research"},
		},
	})
	summary, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(summary.Assistants) != 2 {
		t.Fatalf("expected 2 assistants, got %+v", summary.Assistants)
	}
	if strings.EqualFold(summary.Assistants[0].FolderName, summary.Assistants[1].FolderName) {
		t.Fatalf("same-name offline assistants collided on folder name: %+v", summary.Assistants)
	}
	if strings.EqualFold(summary.Assistants[0].EffectivePath, summary.Assistants[1].EffectivePath) {
		t.Fatalf("same-name offline assistants collided on effective path: %+v", summary.Assistants)
	}
}

func TestMigrationSkipsAllInternalEntries(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-internal", "workspace")
	pg := filepath.Join(ctxWS, "playground")

	writeBytes(t, filepath.Join(pg, "deliverable.md"), 48)
	skippedFixtures := []string{
		filepath.Join(pg, ".teamhub", "a"),
		filepath.Join(pg, ".agents", "skills", "s.md"),
		filepath.Join(pg, ".git", "HEAD"),
		filepath.Join(pg, ".venv", "pyvenv.cfg"),
		filepath.Join(pg, "node_modules", "dep", "index.js"),
		filepath.Join(pg, "context-views.sqlite"),
		filepath.Join(pg, "context-views.sqlite-wal"),
		filepath.Join(pg, "context-views.sqlite-shm"),
		filepath.Join(pg, "context-views.sqlite-journal"),
		filepath.Join(pg, "runtime-homes", "pi", "auth.json"),
		filepath.Join(pg, "worktrees", "wt-1", "file.txt"),
	}
	for _, p := range skippedFixtures {
		writeBytes(t, p, 16)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-int", AgentID: "agent-int", WorkspacePath: ctxWS}}, nil
		},
	})
	res, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-int"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Status != MigrationStatusCompleted || res.CopiedFiles != 1 {
		t.Fatalf("expected only deliverable.md copied, got %+v", res)
	}
	for _, name := range []string{
		".teamhub", ".agents", ".git", ".venv", "node_modules",
		"context-views.sqlite", "context-views.sqlite-wal", "context-views.sqlite-shm",
		"context-views.sqlite-journal", "runtime-homes", "worktrees",
	} {
		if _, err := os.Lstat(filepath.Join(res.DestinationPath, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("internal entry %q should have been skipped", name)
		}
	}
}

func TestAssistantWorkspacesCommitJournalRecoveryAndRollbackErrors(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-journal","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	rootInitial := filepath.Join(homeDir, "InitialRoot")
	rootHalfCommit := filepath.Join(homeDir, "HalfCommitRoot")
	rootRollbackFail := filepath.Join(homeDir, "RollbackFailRoot")
	for _, d := range []string{rootInitial, rootHalfCommit, rootRollbackFail} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	sum1, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootInitial,
	})
	if err != nil || sum1.ConfigRevision != 1 {
		t.Fatalf("initial commit failed: sum=%+v err=%v", sum1, err)
	}

	// 1. Simulate abrupt crash AFTER ConfigPath mirror wrote rootHalfCommit but BEFORE stateFile rename (P1-2).
	svc.injectCrashAfterConfigMirror = true
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootHalfCommit,
	}); err == nil {
		t.Fatal("expected simulated crash error")
	}
	svc.injectCrashAfterConfigMirror = false

	// Confirm ConfigPath temporarily has rootHalfCommit and commit journal exists on disk.
	cfgRootRaw, _, _, readErr := svc.readAssistantConfigTupleFromDisk(configPath)
	if readErr != nil {
		t.Fatalf("readAssistantConfigTupleFromDisk: %v", readErr)
	}
	if cfgRootRaw != filepath.Clean(rootHalfCommit) {
		t.Fatalf("expected simulated half-committed mirror on disk, got %q", cfgRootRaw)
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, assistantWorkspacesCommitJournalFile)); statErr != nil {
		t.Fatalf("expected commit journal to exist after crash: %v", statErr)
	}

	// Restarting with a brand-new Service must recover by rolling back the half-committed mirror
	// and MUST NOT misclassify it as an offline edit!
	svcRecovered := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	sumRecovered, err := svcRecovered.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("recovery summary failed: %v", err)
	}
	if sumRecovered.ConfigRevision != 1 || sumRecovered.EffectiveDefaultRoot != filepath.Clean(rootInitial) {
		t.Fatalf("half-commit was misclassified as offline edit: rev=%d root=%q want rev=1 root=%q",
			sumRecovered.ConfigRevision, sumRecovered.EffectiveDefaultRoot, rootInitial)
	}
	cfgRootAfter, _, _, readErr := svcRecovered.readAssistantConfigTupleFromDisk(configPath)
	if readErr != nil {
		t.Fatalf("readAssistantConfigTupleFromDisk after recovery: %v", readErr)
	}
	if cfgRootAfter != filepath.Clean(rootInitial) {
		t.Fatalf("ConfigPath mirror was not rolled back during recovery: got %q want %q", cfgRootAfter, rootInitial)
	}

	// 2. Rename error + rollback error must surface BOTH errors (never swallow rollback error),
	// keep commit journal, and recover once rollback succeeds.
	svcRecovered.injectStateRenameError = func() error { return errors.New("rename boom") }
	svcRecovered.injectConfigRollbackError = func() error { return errors.New("rollback boom") }
	_, err = svcRecovered.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootRollbackFail,
	})
	if err == nil || !strings.Contains(err.Error(), "rename boom") || !strings.Contains(err.Error(), "rollback boom") {
		t.Fatalf("expected joined rename + rollback error, got: %v", err)
	}
	svcRecovered.injectStateRenameError = nil
	svcRecovered.injectConfigRollbackError = nil

	sumAfterRollbackRecover, err := svcRecovered.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("post-rollback-error recovery failed: %v", err)
	}
	if sumAfterRollbackRecover.ConfigRevision != 1 || sumAfterRollbackRecover.EffectiveDefaultRoot != filepath.Clean(rootInitial) {
		t.Fatalf("expected clean recovery back to rev=1 root=%q, got rev=%d root=%q",
			rootInitial, sumAfterRollbackRecover.ConfigRevision, sumAfterRollbackRecover.EffectiveDefaultRoot)
	}
}

func TestAssistantWorkspacesConsecutiveOfflineEditsAndLegacyEmptyDigest(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-off","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	root1 := filepath.Join(homeDir, "OffRoot1")
	root2 := filepath.Join(homeDir, "OffRoot2")
	root3 := filepath.Join(homeDir, "OffRoot3")
	rootLegacy := filepath.Join(homeDir, "LegacyMergeRoot")
	for _, d := range []string{root1, root2, root3, rootLegacy} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	sum1, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &root1,
	})
	if err != nil || sum1.ConfigRevision != 1 {
		t.Fatalf("initial update failed: sum=%+v err=%v", sum1, err)
	}

	// Offline edit #1 -> must immediately persist revision 2 on disk (P1-3).
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, root2, nil); err != nil {
		t.Fatal(err)
	}
	sum2, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum2.ConfigRevision != 2 || sum2.EffectiveDefaultRoot != filepath.Clean(root2) {
		t.Fatalf("offline edit #1 want rev=2 root=%q, got rev=%d root=%q", root2, sum2.ConfigRevision, sum2.EffectiveDefaultRoot)
	}

	// Offline edit #2 -> must advance monotonically to revision 3 (NOT repeat 2!).
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, root3, nil); err != nil {
		t.Fatal(err)
	}
	sum3, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum3.ConfigRevision != 3 || sum3.EffectiveDefaultRoot != filepath.Clean(root3) {
		t.Fatalf("offline edit #2 want rev=3 root=%q, got rev=%d root=%q", root3, sum3.ConfigRevision, sum3.EffectiveDefaultRoot)
	}

	// Legacy state file with empty SyncedConfigDigest must still detect and merge offline edit.
	legacyState := persistedAssistantWorkspaces{
		Version:            1,
		Revision:           5,
		SyncedConfigDigest: "",
		DefaultRoot:        root1,
		Assistants:         map[string]persistedAssistantEntry{},
	}
	rawLegacy, _ := json.MarshalIndent(legacyState, "", "  ")
	if err := os.WriteFile(filepath.Join(stateDir, assistantWorkspacesStateFile), rawLegacy, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, rootLegacy, nil); err != nil {
		t.Fatal(err)
	}
	sumLegacy, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumLegacy.ConfigRevision != 6 || sumLegacy.EffectiveDefaultRoot != filepath.Clean(rootLegacy) {
		t.Fatalf("legacy empty SyncedConfigDigest skipped offline merge: rev=%d root=%q want rev=6 root=%q",
			sumLegacy.ConfigRevision, sumLegacy.EffectiveDefaultRoot, rootLegacy)
	}
}

func TestUpdateAssistantWorkspaceConfigPostCommitSummaryErrorStillSucceeds(t *testing.T) {
	base := t.TempDir()
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	newRoot := filepath.Join(homeDir, "CommittedRoot")
	if err := os.MkdirAll(newRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
	})
	svc.injectPostCommitSummaryError = func() error {
		return errors.New("post-commit scan transient failure")
	}
	sum, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &newRoot,
	})
	if err != nil {
		t.Fatalf("committed PUT must not return error on post-commit summary failure: %v", err)
	}
	if sum.ConfigRevision != 1 || sum.EffectiveDefaultRoot != filepath.Clean(newRoot) || !sum.Incomplete {
		t.Fatalf("unexpected fallback committed summary: %+v", sum)
	}
}

func TestMigrationPrescanCancelAndTruncationNeverReportEmpty(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-prescan", "workspace")
	pg := filepath.Join(ctxWS, "playground")
	for _, sub := range []string{"dir-a", "dir-b", "dir-c", "dir-d"} {
		if err := os.MkdirAll(filepath.Join(pg, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	writeBytes(t, filepath.Join(pg, "dir-d", "real.txt"), 32)

	// 1. Pre-scan cancelled context MUST return Status=failed + CANCELLED (NEVER empty!).
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-pre", AgentID: "agent-pre", WorkspacePath: ctxWS}}, nil
		},
	})
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	cancelRes, err := svc.MigrateAssistantLegacyOutputs(cancelledCtx, AssistantWorkspaceMigrateRequest{AgentID: "agent-pre"})
	if err != nil {
		t.Fatalf("cancelled prescan returned unexpected transport error: %v", err)
	}
	if cancelRes.Status != MigrationStatusFailed || !slices.Contains(cancelRes.ErrorCodes, MigrationErrCancelled) {
		t.Fatalf("cancelled prescan must fail with CANCELLED (never empty), got %+v", cancelRes)
	}

	// 2. Pre-scan hitting MaxMigrationFiles limit before finding regular files MUST return failed + MIGRATION_LIMIT_EXCEEDED (NEVER empty!).
	svcTight := NewService(Dependencies{
		StateDirectory:    stateDir,
		HomeDirectory:     homeDir,
		ProtectedPaths:    []string{stateDir},
		MaxMigrationFiles: 2,
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-pre", AgentID: "agent-pre", WorkspacePath: ctxWS}}, nil
		},
	})
	truncRes, err := svcTight.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-pre"})
	if err != nil {
		t.Fatalf("truncated prescan returned unexpected error: %v", err)
	}
	if truncRes.Status != MigrationStatusFailed || !slices.Contains(truncRes.ErrorCodes, MigrationErrLimitExceeded) {
		t.Fatalf("truncated prescan must fail with MIGRATION_LIMIT_EXCEEDED (never empty), got %+v", truncRes)
	}
}

func TestMigrationUnregisteredAssistantPreviewToConfirmSucceedsWithoutFalse409(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-unreg", "workspace")
	writeBytes(t, filepath.Join(ctxWS, "playground", "notes.md"), 64)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-u", AgentID: "mgmt-unreg-99", WorkspacePath: ctxWS}}, nil
		},
	})
	handler := svc.HTTPHandler()

	// 1. Unregistered assistant: GET summary previews path using agentId because displayName is unknown to Daemon.
	sum, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Assistants) != 1 {
		t.Fatalf("expected 1 assistant in summary, got %+v", sum.Assistants)
	}
	previewPath := sum.Assistants[0].EffectivePath
	frozenRev := sum.ConfigRevision

	// 2. Submitting migrate with DisplayName != AgentID AND frozen previewPath MUST succeed on first try (0 false 409!).
	body := mustMarshalJSON(AssistantWorkspaceMigrateRequest{
		AgentID:                "mgmt-unreg-99",
		DisplayName:            "Research Helper",
		ExpectedConfigRevision: &frozenRev,
		ExpectedTargetPath:     previewPath,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("unregistered assistant migrate hit false error %d body=%s", rec.Code, rec.Body.String())
	}
	var migRes AssistantWorkspaceMigrateResult
	if err := json.Unmarshal(rec.Body.Bytes(), &migRes); err != nil {
		t.Fatal(err)
	}
	if migRes.Status != MigrationStatusCompleted || migRes.CopiedFiles != 1 || filepath.Dir(migRes.DestinationPath) != filepath.Clean(previewPath) {
		t.Fatalf("unexpected migrate result: %+v want parent=%q", migRes, previewPath)
	}

	// 3. Real target drift (changing default root) MUST still fail closed with 409 CONFIG_CONFLICT.
	otherRoot := filepath.Join(homeDir, "MovedElsewhere")
	if err := os.MkdirAll(otherRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &otherRoot,
	}); err != nil {
		t.Fatal(err)
	}
	recDrift := httptest.NewRecorder()
	handler.ServeHTTP(recDrift, httptest.NewRequest(http.MethodPost, "/v1/storage/assistant-workspaces/migrate", strings.NewReader(body)))
	if recDrift.Code != http.StatusConflict || !strings.Contains(recDrift.Body.String(), "CONFIG_CONFLICT") {
		t.Fatalf("expected 409 CONFIG_CONFLICT after real drift, got %d body=%s", recDrift.Code, recDrift.Body.String())
	}
}

func TestAssistantWorkspacesCommitJournalRecoveryPreservesJournalOnTransientIOError(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-ioerr","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	rootInitial := filepath.Join(homeDir, "InitialIO")
	rootHalf := filepath.Join(homeDir, "HalfIO")
	for _, d := range []string{rootInitial, rootHalf} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootInitial,
	}); err != nil {
		t.Fatal(err)
	}

	// Simulate crash after writing ConfigPath mirror but before renaming state file.
	svc.injectCrashAfterConfigMirror = true
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootHalf,
	}); err == nil {
		t.Fatal("expected simulated crash error")
	}
	svc.injectCrashAfterConfigMirror = false

	// On restart, transient config read I/O error MUST fail closed and KEEP the
	// commit journal intact (never delete it and misclassify half-commit later).
	svcRestart := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	svcRestart.injectConfigReadError = func() error { return errors.New("EIO transient read error") }
	if _, err := svcRestart.AssistantWorkspacesSummary(context.Background()); err == nil {
		t.Fatal("expected recovery to return transient I/O error")
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, assistantWorkspacesCommitJournalFile)); statErr != nil {
		t.Fatalf("commit journal was prematurely removed during transient I/O error: %v", statErr)
	}

	// Once the I/O error clears, recovery cleanly rolls back rootHalf -> rootInitial.
	svcRestart.injectConfigReadError = nil
	sum, err := svcRestart.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("recovery after transient I/O cleared failed: %v", err)
	}
	if sum.ConfigRevision != 1 || sum.EffectiveDefaultRoot != filepath.Clean(rootInitial) {
		t.Fatalf("expected rollback to rev=1 root=%q, got rev=%d root=%q",
			rootInitial, sum.ConfigRevision, sum.EffectiveDefaultRoot)
	}
}

func TestAssistantWorkspacesCollisionReconcileRollbackPreservesOfflineEdit(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-reconcile","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	rootBefore := filepath.Join(homeDir, "BeforeOffline")
	rootOffline := filepath.Join(homeDir, "OfflineUserEdit")
	for _, d := range []string{rootBefore, rootOffline} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot: &rootBefore,
	}); err != nil {
		t.Fatal(err)
	}

	// User offline edits config.json: changes default root to rootOffline AND adds
	// two colliding folder names so Daemon triggers a collision-reconcile save.
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, rootOffline, map[string]computerconfig.AssistantWorkspaceOverride{
		"agent-1": {FolderName: "SharedName"},
		"agent-2": {FolderName: "sharedname"},
	}); err != nil {
		t.Fatal(err)
	}

	// Inject state rename failure during collision-reconcile save: rollback MUST
	// restore the user's actual pre-write offline edit (rootOffline), NEVER
	// clobber it with stale rootBefore!
	svc.injectStateRenameError = func() error { return errors.New("disk full on rename") }
	if _, err := svc.AssistantWorkspacesSummary(context.Background()); err == nil {
		t.Fatal("expected collision-reconcile save to fail on injected rename error")
	}
	svc.injectStateRenameError = nil

	diskRoot, diskOverrides, exists, readErr := svc.readAssistantConfigTupleFromDisk(configPath)
	if readErr != nil || !exists {
		t.Fatalf("read disk config after rollback: exists=%v err=%v", exists, readErr)
	}
	if diskRoot != filepath.Clean(rootOffline) {
		t.Fatalf("rollback clobbered user offline root! got %q want %q", diskRoot, rootOffline)
	}
	if len(diskOverrides) != 2 {
		t.Fatalf("rollback dropped user offline overrides: %+v", diskOverrides)
	}

	// Next load succeeds and keeps rootOffline while deduplicating agent-1 & agent-2.
	sum, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("summary after recovery failed: %v", err)
	}
	if sum.EffectiveDefaultRoot != filepath.Clean(rootOffline) || len(sum.Assistants) != 2 {
		t.Fatalf("expected offline edit preserved & reconciled, got %+v", sum)
	}
	if strings.EqualFold(sum.Assistants[0].FolderName, sum.Assistants[1].FolderName) {
		t.Fatalf("expected deduplicated folder names, got %+v", sum.Assistants)
	}
}

func TestAssistantWorkspacesFirstEmptyLoadPersistsBaselineAndEnforcesExpectedRevisionZero(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-rev0","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}
	offlineRoot := filepath.Join(homeDir, "FirstOfflineRoot")
	staleRoot := filepath.Join(homeDir, "StalePutRoot")
	for _, d := range []string{offlineRoot, staleRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	handler := svc.HTTPHandler()

	// 1. First GET on empty config returns Revision 0 AND persists baseline state file (P1-3).
	sum0, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum0.ConfigRevision != 0 {
		t.Fatalf("initial revision=%d want 0", sum0.ConfigRevision)
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, assistantWorkspacesStateFile)); statErr != nil {
		t.Fatalf("expected initial empty baseline state file to be persisted on first load: %v", statErr)
	}

	// 2. First offline edit on config.json MUST bump Revision 0 -> 1 (not stay 0!).
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, offlineRoot, nil); err != nil {
		t.Fatal(err)
	}
	sum1, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sum1.ConfigRevision != 1 || sum1.EffectiveDefaultRoot != filepath.Clean(offlineRoot) {
		t.Fatalf("first offline edit want rev=1 root=%q, got rev=%d root=%q",
			offlineRoot, sum1.ConfigRevision, sum1.EffectiveDefaultRoot)
	}

	// 3. Stale HTTP PUT carrying explicit `"expected_revision": 0` MUST be rejected
	// with 409 CONFIG_CONFLICT (Go `*int64` must not treat 0 as omitted, P1-4).
	zeroRev := int64(0)
	putBody := mustMarshalJSON(AssistantWorkspaceConfigUpdateRequest{
		ExpectedRevision: &zeroRev,
		SetDefaultRoot:   &staleRoot,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/storage/assistant-workspaces/config", strings.NewReader(putBody)))
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "CONFIG_CONFLICT") {
		t.Fatalf("expected 409 CONFIG_CONFLICT for expected_revision=0 against rev=1, got %d body=%s",
			rec.Code, rec.Body.String())
	}
}

func TestMigrationPrescanTruncationAfterFirstFileAndCancelledNoContextsAbortCleanly(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")

	// 1. Cancelled context with ZERO contexts MUST fail with CANCELLED (not return empty, P1-11).
	svcEmpty := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts:  func(context.Context) ([]AgentContextSnapshot, error) { return nil, nil },
	})
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	resCancel, err := svcEmpty.MigrateAssistantLegacyOutputs(cancelledCtx, AssistantWorkspaceMigrateRequest{AgentID: "agent-empty-cancel"})
	if err != nil {
		t.Fatalf("unexpected transport error on cancelled no-context migrate: %v", err)
	}
	if resCancel.Status != MigrationStatusFailed || !slices.Contains(resCancel.ErrorCodes, MigrationErrCancelled) {
		t.Fatalf("cancelled no-context migrate must fail with CANCELLED (not empty), got %+v", resCancel)
	}

	// 2. MaxMigrationFiles=1 with 2 regular files: prescan sees file #1 (sets hasAnyFile)
	// then hits truncation on file #2 -> MUST abort BEFORE creating Migrated-* or copying anything!
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-two-files", "workspace")
	writeBytes(t, filepath.Join(ctxWS, "playground", "a.txt"), 32)
	writeBytes(t, filepath.Join(ctxWS, "playground", "b.txt"), 32)
	svcTight := NewService(Dependencies{
		StateDirectory:    stateDir,
		HomeDirectory:     homeDir,
		ProtectedPaths:    []string{stateDir},
		MaxMigrationFiles: 1,
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-2", AgentID: "agent-two", WorkspacePath: ctxWS}}, nil
		},
	})
	resTrunc, err := svcTight.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-two"})
	if err != nil {
		t.Fatalf("unexpected error on truncated 2-file migrate: %v", err)
	}
	if resTrunc.Status != MigrationStatusFailed || !slices.Contains(resTrunc.ErrorCodes, MigrationErrLimitExceeded) || resTrunc.CopiedFiles != 0 || resTrunc.DestinationPath != "" {
		t.Fatalf("truncated prescan must abort before copying with Status=failed & 0 copied, got %+v", resTrunc)
	}
	destParent := filepath.Join(homeDir, "LingerX", "Assistants", "agent-two")
	if entries, readErr := os.ReadDir(destParent); readErr == nil {
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "Migrated-") {
				t.Fatalf("unexpected Migrated-* directory created despite prescan truncation: %s", e.Name())
			}
		}
	}
}

func TestMigrationUnregisteredShared48CharPrefixAndCustomPathCollision(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")

	// Two unregistered assistants whose IDs share the exact same first 48 characters (P2-2).
	prefix := strings.Repeat("a", 48)
	agentA := prefix + "-first"
	agentB := prefix + "-second"
	ctxA := filepath.Join(stateDir, "context-views", "ctx-a", "workspace")
	ctxB := filepath.Join(stateDir, "context-views", "ctx-b", "workspace")
	writeBytes(t, filepath.Join(ctxA, "playground", "a.txt"), 16)
	writeBytes(t, filepath.Join(ctxB, "playground", "b.txt"), 16)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{ExecutionContextKey: "k-a", AgentID: agentA, WorkspacePath: ctxA},
				{ExecutionContextKey: "k-b", AgentID: agentB, WorkspacePath: ctxB},
			}, nil
		},
	})
	sum, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sum.Assistants) != 2 {
		t.Fatalf("expected 2 assistants in summary, got %+v", sum.Assistants)
	}
	var itemA, itemB AssistantWorkspaceItem
	for _, it := range sum.Assistants {
		if it.AgentID == agentA {
			itemA = it
		} else if it.AgentID == agentB {
			itemB = it
		}
	}
	if strings.EqualFold(itemA.FolderName, itemB.FolderName) {
		t.Fatalf("expected distinct preview folders for shared 48-char prefix IDs: A=%q B=%q", itemA.FolderName, itemB.FolderName)
	}

	// Migrating the SECOND assistant (agentB, which got the suffixed preview folder) FIRST
	// with its frozen summary target MUST succeed without false 409 CONFIG_CONFLICT!
	rev := sum.ConfigRevision
	resB, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{
		AgentID:                agentB,
		ExpectedConfigRevision: &rev,
		ExpectedTargetPath:     itemB.EffectivePath,
	})
	if err != nil {
		t.Fatalf("migrating second shared-prefix agent first failed: %v", err)
	}
	if resB.Status != MigrationStatusCompleted || filepath.Dir(resB.DestinationPath) != filepath.Clean(itemB.EffectivePath) {
		t.Fatalf("unexpected migrate result for agentB: %+v want parent=%q", resB, itemB.EffectivePath)
	}

	// CustomPath uniqueness: if agent-custom explicitly claims <defaultRoot>/UniqueName,
	// a newly registered assistant named "UniqueName" must not collide with that path.
	customCollisionTarget := filepath.Join(homeDir, "LingerX", "Assistants", "UniqueName")
	if err := os.MkdirAll(customCollisionTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:       "agent-custom-owner",
		DisplayName:   "Owner",
		SetCustomPath: &customCollisionTarget,
	}); err != nil {
		t.Fatal(err)
	}
	resolvedOther, err := svc.ResolveOrCreateAssistantWorkspaceForNewContext("UniqueName")
	if err != nil {
		t.Fatal(err)
	}
	if samePathForPlatform(filepath.Clean(resolvedOther), filepath.Clean(customCollisionTarget), runtime.GOOS) {
		t.Fatalf("new assistant collided with existing CustomPath %q: got %q", customCollisionTarget, resolvedOther)
	}
}

func TestAssistantWorkspacesLargeCommitJournalRecoversAndRejectsOversized(t *testing.T) {
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-large-journal","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	// Build a realistic large commit journal (> 2 MiB, < 6 MiB) where each single
	// state/config snapshot stays safely under maxAssistantStateBytes (2 MiB) while
	// the combined double-snapshot journal exceeds 2 MiB!
	prevRoot := filepath.Join(homeDir, "LargePrevRoot")
	nextRoot := filepath.Join(homeDir, "LargeNextRoot")
	for _, d := range []string{prevRoot, nextRoot} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	bigOverrides := make(map[string]computerconfig.AssistantWorkspaceOverride, 3000)
	bigAssistants := make(map[string]persistedAssistantEntry, 3000)
	for i := 0; i < 3000; i++ {
		id := fmt.Sprintf("agent-large-%06d", i)
		folder := fmt.Sprintf("Folder_%06d", i)
		custom := filepath.Join(homeDir, fmt.Sprintf("cw-%06d", i))
		bigOverrides[id] = computerconfig.AssistantWorkspaceOverride{
			FolderName: folder,
			CustomPath: custom,
		}
		bigAssistants[id] = persistedAssistantEntry{
			DisplayName:      fmt.Sprintf("Assistant Display Name Padding Entry Number %06d For Large State", i),
			FolderName:       folder,
			CustomPath:       custom,
			LastMigratedAtMs: 1700000000000 + int64(i),
			LastMigratedTo:   filepath.Join(homeDir, "LingerX", "Assistants", folder, fmt.Sprintf("Migrated-20261221-120000-%06d", i)),
		}
	}
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, nextRoot, bigOverrides); err != nil {
		t.Fatal(err)
	}
	journal := assistantWorkspaceCommitJournal{
		Version:             1,
		PrevState:           persistedAssistantWorkspaces{Version: 1, Revision: 3, DefaultRoot: prevRoot, Assistants: bigAssistants},
		NextState:           persistedAssistantWorkspaces{Version: 1, Revision: 4, DefaultRoot: nextRoot, Assistants: bigAssistants},
		PrevMirrorExisted:   true,
		PrevMirrorRoot:      prevRoot,
		PrevMirrorOverrides: bigOverrides,
		PrevMirrorDigest:    hashAssistantConfigTuple(prevRoot, bigOverrides),
		NextConfigDigest:    hashAssistantConfigTuple(nextRoot, bigOverrides),
	}
	journalBytes, err := json.Marshal(journal)
	if err != nil {
		t.Fatal(err)
	}
	if len(journalBytes) <= maxAssistantStateBytes || len(journalBytes) > maxAssistantCommitJournalBytes {
		t.Fatalf("expected journal size between 2 MiB and 6 MiB, got %d bytes", len(journalBytes))
	}
	if err := os.WriteFile(filepath.Join(stateDir, assistantWorkspacesCommitJournalFile), journalBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// Persist matching prev state (rev 3) so recovery detects half-commit and rolls back cleanly.
	prevStateBytes, _ := json.Marshal(journal.PrevState)
	if err := os.WriteFile(filepath.Join(stateDir, assistantWorkspacesStateFile), prevStateBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	if err := svc.withAssistantStateLock(func() error {
		return svc.recoverPendingCommitLocked(stateDir)
	}); err != nil {
		t.Fatalf("large commit journal (>2MiB, <6MiB) failed to recover: %v", err)
	}
	recoveredRoot, _, _, readErr := svc.readAssistantConfigTupleFromDisk(configPath)
	if readErr != nil || recoveredRoot != filepath.Clean(prevRoot) {
		t.Fatalf("large journal rollback failed: root=%q want=%q err=%v", recoveredRoot, prevRoot, readErr)
	}

	// Oversized journal (> 6 MiB) must be rejected cleanly by readSmallJSONFile.
	oversized := bytes.Repeat([]byte(" "), maxAssistantCommitJournalBytes+1024)
	if err := os.WriteFile(filepath.Join(stateDir, assistantWorkspacesCommitJournalFile), oversized, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := svc.withAssistantStateLock(func() error {
		return svc.recoverPendingCommitLocked(stateDir)
	}); err == nil {
		t.Fatal("expected oversized (>6MiB) commit journal to be rejected")
	}
}

func TestMigrationMetadataSaveFailurePreservesFilesAndReportsPartialError(t *testing.T) {
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxWS := filepath.Join(stateDir, "context-views", "ctx-meta-fail", "workspace")
	writeBytes(t, filepath.Join(ctxWS, "playground", "report.txt"), 48)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-meta", AgentID: "agent-meta", WorkspacePath: ctxWS}}, nil
		},
	})
	svc.injectMigrationMetaSaveError = func() error {
		return errors.New("injected metadata save failure")
	}

	res, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{AgentID: "agent-meta"})
	if err != nil {
		t.Fatalf("expected structured partial result rather than raw error, got: %v", err)
	}
	if res.Status != MigrationStatusPartial || res.CopiedFiles != 1 || !slices.Contains(res.ErrorCodes, MigrationErrMetadataSaveFailed) {
		t.Fatalf("expected Status=partial + CopiedFiles=1 + METADATA_SAVE_FAILED, got %+v", res)
	}
	copiedFile := filepath.Join(res.DestinationPath, "report.txt")
	if info, statErr := os.Stat(copiedFile); statErr != nil || info.Size() != 48 {
		t.Fatalf("copied user file must be preserved when metadata save fails: info=%v err=%v", info, statErr)
	}
}

func TestValidateAssistantWorkspacePathAllowsSandboxHomeInVarFoldersAndTmp(t *testing.T) {
	// macOS real-sandbox E2E HOME under /var/folders/.../T/...
	macSandboxHome := "/var/folders/sc/k_jj0cw97xl3c58x9snpn7480000gn/T/linger-p0-e2e-abc"
	macOpts := WorkspacePathValidationOptions{
		Platform:             "darwin",
		HomeDir:              macSandboxHome,
		ProtectedPaths:       []string{filepath.Join(macSandboxHome, "state"), filepath.Join(macSandboxHome, "computer.json")},
		SkipFilesystemChecks: true,
	}
	if err := ValidateAssistantWorkspacePath(filepath.Join(macSandboxHome, "LingerX", "Assistants", "agent-1"), macOpts); err != nil {
		t.Fatalf("expected sandbox HOME default assistant folder on macOS to be allowed: %v", err)
	}
	for _, blocked := range []string{
		macSandboxHome,
		filepath.Join(macSandboxHome, "state"),
		filepath.Join(macSandboxHome, "state", "context-views"),
		filepath.Join(macSandboxHome, "computer.json"),
		filepath.Join(macSandboxHome, ".ssh"),
		"/System/Library",
		"/etc",
		"/var/db",
	} {
		if err := ValidateAssistantWorkspacePath(blocked, macOpts); err == nil {
			t.Fatalf("expected %q to stay blocked on macOS sandbox", blocked)
		}
	}

	// Linux real-sandbox E2E HOME under /tmp/...
	linuxSandboxHome := "/tmp/linger-p0-e2e-xyz"
	linuxOpts := WorkspacePathValidationOptions{
		Platform:             "linux",
		HomeDir:              linuxSandboxHome,
		ProtectedPaths:       []string{filepath.Join(linuxSandboxHome, "state"), filepath.Join(linuxSandboxHome, "computer.json")},
		SkipFilesystemChecks: true,
	}
	if err := ValidateAssistantWorkspacePath(filepath.Join(linuxSandboxHome, "LingerX", "Assistants", "agent-1"), linuxOpts); err != nil {
		t.Fatalf("expected sandbox HOME default assistant folder on Linux to be allowed: %v", err)
	}
	for _, blocked := range []string{
		linuxSandboxHome,
		filepath.Join(linuxSandboxHome, "state"),
		filepath.Join(linuxSandboxHome, "computer.json"),
		filepath.Join(linuxSandboxHome, ".ssh"),
		"/etc",
		"/usr",
		"/var/lib",
	} {
		if err := ValidateAssistantWorkspacePath(blocked, linuxOpts); err == nil {
			t.Fatalf("expected %q to stay blocked on Linux sandbox", blocked)
		}
	}
}

func TestValidateAssistantWorkspacePathPosixMatrixMatchesDesktop(t *testing.T) {
	// Identical POSIX system-root matrix enforced by Desktop workspace-grants.ts (P1-09).
	posixBlocked := []string{
		"/var/lib",
		"/var/lib/docker",
		"/private/var/lib",
		"/var/log",
		"/var/log/system.log",
		"/private/var/log",
		"/var/run",
		"/private/var/run",
		"/var/db",
		"/private/var/db",
		"/var/root",
		"/private/var/root",
	}
	for _, platform := range []string{"darwin", "linux"} {
		home := "/Users/alice"
		if platform == "linux" {
			home = "/home/alice"
		}
		opts := WorkspacePathValidationOptions{
			Platform:             platform,
			HomeDir:              home,
			SkipFilesystemChecks: true,
		}
		for _, bad := range posixBlocked {
			if err := ValidateAssistantWorkspacePath(bad, opts); err == nil {
				t.Fatalf("platform=%s expected %q to be blocked", platform, bad)
			}
		}
		if err := ValidateAssistantWorkspacePath(filepath.Join(home, "LingerX", "Assistants", "Agent1"), opts); err != nil {
			t.Fatalf("platform=%s expected valid assistant folder to pass: %v", platform, err)
		}
	}
}

func TestAssistantWorkspacesRejectsZeroByteAndNullTransactionStateAndConfigFiles(t *testing.T) {
	// P1-10: 0-byte or JSON `null` journal, state, or config files MUST fail closed
	// and preserve disk evidence (never deleted or treated as absent/rev 0).
	for _, tc := range []struct {
		name    string
		payload []byte
	}{
		{name: "zero_bytes", payload: []byte{}},
		{name: "whitespace_only", payload: []byte("   \n\t  ")},
		{name: "json_null", payload: []byte("null")},
		{name: "json_array", payload: []byte("[]")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := t.TempDir()
			if err := os.Chmod(base, 0o700); err != nil {
				t.Fatal(err)
			}
			homeDir := t.TempDir()
			stateDir := filepath.Join(base, "state")
			if err := os.MkdirAll(stateDir, 0o700); err != nil {
				t.Fatal(err)
			}
			configPath := filepath.Join(base, "config.json")
			rawCfg := `{"runner_id":"r-corrupt","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
			if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
				t.Fatal(err)
			}
			svc := NewService(Dependencies{
				StateDirectory: stateDir,
				ConfigPath:     configPath,
				HomeDirectory:  homeDir,
				ProtectedPaths: []string{stateDir, base},
			})

			// 1. Corrupt commit journal must NOT be removed and must fail load.
			journalPath := filepath.Join(stateDir, assistantWorkspacesCommitJournalFile)
			if err := os.WriteFile(journalPath, tc.payload, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := svc.AssistantWorkspacesSummary(context.Background()); err == nil {
				t.Fatalf("%s: expected error on corrupt commit journal", tc.name)
			}
			if _, statErr := os.Stat(journalPath); statErr != nil {
				t.Fatalf("%s: corrupt commit journal was deleted instead of preserved: %v", tc.name, statErr)
			}
			_ = os.Remove(journalPath)

			// 2. Valid journal + corrupt stateFile must NOT roll back mirror or delete journal!
			rootNext := filepath.Join(homeDir, "JournalNextRoot")
			if err := os.MkdirAll(rootNext, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := computerconfig.UpdateAssistantWorkspaces(configPath, rootNext, nil); err != nil {
				t.Fatal(err)
			}
			validJournal := assistantWorkspaceCommitJournal{
				Version:           1,
				PrevState:         persistedAssistantWorkspaces{Version: 1, Revision: 1, Assistants: map[string]persistedAssistantEntry{}},
				NextState:         persistedAssistantWorkspaces{Version: 1, Revision: 2, DefaultRoot: rootNext, Assistants: map[string]persistedAssistantEntry{}},
				PrevConfigDigest:  hashAssistantConfigTuple("", nil),
				NextConfigDigest:  hashAssistantConfigTuple(rootNext, nil),
				PrevMirrorExisted: true,
				PrevMirrorDigest:  hashAssistantConfigTuple("", nil),
			}
			jBytes, _ := json.Marshal(validJournal)
			if err := os.WriteFile(journalPath, jBytes, 0o600); err != nil {
				t.Fatal(err)
			}
			statePath := filepath.Join(stateDir, assistantWorkspacesStateFile)
			if err := os.WriteFile(statePath, tc.payload, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := svc.AssistantWorkspacesSummary(context.Background()); err == nil {
				t.Fatalf("%s: expected error when state file is corrupt during journal recovery", tc.name)
			}
			if _, statErr := os.Stat(journalPath); statErr != nil {
				t.Fatalf("%s: journal deleted despite corrupt state file: %v", tc.name, statErr)
			}
			diskRootNow, _, _, readErr := svc.readAssistantConfigTupleFromDisk(configPath)
			if readErr != nil || diskRootNow != filepath.Clean(rootNext) {
				t.Fatalf("%s: mirror was rolled back despite corrupt state file: root=%q err=%v", tc.name, diskRootNow, readErr)
			}
			_ = os.Remove(journalPath)

			// 3. Regular load with corrupt state file must fail (never reset to rev 0).
			if _, err := svc.AssistantWorkspacesSummary(context.Background()); err == nil {
				t.Fatalf("%s: expected error on regular load with corrupt state file", tc.name)
			}
			_ = os.Remove(statePath)

			// 4. Corrupt config mirror must fail (never treated as empty config).
			if err := os.WriteFile(configPath, tc.payload, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, _, _, err := svc.readAssistantConfigTupleFromDisk(configPath); err == nil {
				t.Fatalf("%s: expected error on corrupt config mirror", tc.name)
			}
		})
	}
}

func TestCommittedJournalRecoveryDoesNotOverwriteOfflineRevertToPrevState(t *testing.T) {
	// P2-14: State S -> offline edit M -> commit N (state already at N, journal left on disk)
	// -> user offline reverts mirror back to S -> recovery sees cfgDigest == S != M (PrevMirrorDigest)
	// and MUST NOT overwrite S back to N!
	base := t.TempDir()
	if err := os.Chmod(base, 0o700); err != nil {
		t.Fatal(err)
	}
	homeDir := t.TempDir()
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(base, "config.json")
	rawCfg := `{"runner_id":"r-p214","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	rootS := filepath.Join(homeDir, "RootS")
	rootM := filepath.Join(homeDir, "RootM")
	rootN := filepath.Join(homeDir, "RootN")
	for _, d := range []string{rootS, rootM, rootN} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	prevStateS := persistedAssistantWorkspaces{
		Version:            1,
		Revision:           2,
		SyncedConfigDigest: hashAssistantConfigTuple(rootS, nil),
		DefaultRoot:        rootS,
		Assistants:         map[string]persistedAssistantEntry{},
	}
	nextStateN := persistedAssistantWorkspaces{
		Version:            1,
		Revision:           3,
		SyncedConfigDigest: hashAssistantConfigTuple(rootN, nil),
		DefaultRoot:        rootN,
		Assistants:         map[string]persistedAssistantEntry{},
	}
	journal := assistantWorkspaceCommitJournal{
		Version:             1,
		PrevState:           prevStateS,
		NextState:           nextStateN,
		PrevConfigDigest:    hashAssistantConfigTuple(rootS, nil),
		NextConfigDigest:    hashAssistantConfigTuple(rootN, nil),
		PrevMirrorExisted:   true,
		PrevMirrorRoot:      rootM,
		PrevMirrorOverrides: nil,
		PrevMirrorDigest:    hashAssistantConfigTuple(rootM, nil),
	}
	stateBytes, _ := json.Marshal(nextStateN)
	journalBytes, _ := json.Marshal(journal)
	if err := os.WriteFile(filepath.Join(stateDir, assistantWorkspacesStateFile), stateBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, assistantWorkspacesCommitJournalFile), journalBytes, 0o600); err != nil {
		t.Fatal(err)
	}
	// User reverted config mirror offline back to rootS!
	if err := computerconfig.UpdateAssistantWorkspaces(configPath, rootS, nil); err != nil {
		t.Fatal(err)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     configPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir, base},
	})
	sum, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("summary after recovery failed: %v", err)
	}
	// Disk mirror must stay rootS (and offline load bumps rev 3 -> 4 adopting user's revert to rootS)!
	diskRoot, _, _, readErr := svc.readAssistantConfigTupleFromDisk(configPath)
	if readErr != nil || diskRoot != filepath.Clean(rootS) {
		t.Fatalf("committed recovery overwrote user offline revert S back to N! diskRoot=%q want=%q err=%v", diskRoot, rootS, readErr)
	}
	if sum.EffectiveDefaultRoot != filepath.Clean(rootS) || sum.ConfigRevision != 4 {
		t.Fatalf("expected user offline revert rootS at rev 4, got root=%q rev=%d", sum.EffectiveDefaultRoot, sum.ConfigRevision)
	}
}

func TestAssistantWorkspacesSummaryDistinguishesRegisteredFromPreviewRows(t *testing.T) {
	// P1-06: Preview-only context rows have Registered=false; persisted entries have Registered=true.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctxPreview := filepath.Join(stateDir, "context-views", "ctx-preview", "workspace")
	writeBytes(t, filepath.Join(ctxPreview, "playground", "a.txt"), 8)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-p", AgentID: "agent-preview-only", WorkspacePath: ctxPreview}}, nil
		},
	})

	sumBefore, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(sumBefore.Assistants) != 1 || sumBefore.Assistants[0].Registered {
		t.Fatalf("expected preview-only row to have Registered=false, got %+v", sumBefore.Assistants)
	}

	sumAfter, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:             "agent-preview-only",
		DisplayName:         "Analyst",
		PreferredFolderName: "Analyst",
		EnsureAgent:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(sumAfter.Assistants) != 1 || !sumAfter.Assistants[0].Registered || sumAfter.Assistants[0].FolderName != "Analyst" {
		t.Fatalf("expected ensured agent to have Registered=true and FolderName=Analyst, got %+v", sumAfter.Assistants)
	}
}

func TestUpdateAssistantWorkspaceConfigHonorsValidatedPreferredFolderName(t *testing.T) {
	// P1-12: B sends preferred_folder_name="Analyst-b12345" before A registers,
	// so A keeps unsuffixed "Analyst" and B never steals A's offline folder.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	customA := filepath.Join(homeDir, "CustomA")
	if err := os.MkdirAll(customA, 0o755); err != nil {
		t.Fatal(err)
	}
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
	})

	// 1. B ensures first with its offline-allocated suffixed folder name.
	sumB, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:             "mgmt-b",
		DisplayName:         "Analyst",
		PreferredFolderName: "Analyst-b12345",
		EnsureAgent:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if sumB.Assistants[0].FolderName != "Analyst-b12345" {
		t.Fatalf("expected B to keep Analyst-b12345, got %+v", sumB.Assistants)
	}

	// 2. A sets custom path with preferred_folder_name="Analyst", then clears override.
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:             "mgmt-a",
		DisplayName:         "Analyst",
		PreferredFolderName: "Analyst",
		SetCustomPath:       &customA,
	}); err != nil {
		t.Fatal(err)
	}
	sumCleared, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:         "mgmt-a",
		ClearCustomPath: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var folderA, folderB string
	for _, it := range sumCleared.Assistants {
		if it.AgentID == "mgmt-a" {
			folderA = it.FolderName
		} else if it.AgentID == "mgmt-b" {
			folderB = it.FolderName
		}
	}
	if folderA != "Analyst" || folderB != "Analyst-b12345" {
		t.Fatalf("expected A=Analyst and B=Analyst-b12345, got A=%q B=%q", folderA, folderB)
	}

	// 3. Unsafe preferred_folder_name ("../evil") is safely ignored (falls back to sanitized displayName).
	sumUnsafe, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:             "mgmt-c",
		DisplayName:         "SafeBot",
		PreferredFolderName: "../evil",
		EnsureAgent:         true,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range sumUnsafe.Assistants {
		if it.AgentID == "mgmt-c" && it.FolderName != "SafeBot" {
			t.Fatalf("unsafe preferred_folder_name was not ignored: got %q", it.FolderName)
		}
	}
}

func TestMigrationPrescanCumulativeByteLimitAbortsBeforeCreatingDirOrCopying(t *testing.T) {
	// P2-16: Two 6-byte regular files with MaxMigrationBytes=10 -> pre-scan
	// exceeds byte limit BEFORE creating Migrated-* or copying ANY file!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctx1 := filepath.Join(stateDir, "context-views", "ctx-byte-1", "workspace")
	ctx2 := filepath.Join(stateDir, "context-views", "ctx-byte-2", "workspace")
	writeBytes(t, filepath.Join(ctx1, "playground", "one.txt"), 6)
	writeBytes(t, filepath.Join(ctx2, "playground", "two.txt"), 6)

	svc := NewService(Dependencies{
		StateDirectory:    stateDir,
		HomeDirectory:     homeDir,
		ProtectedPaths:    []string{stateDir},
		MaxMigrationBytes: 10,
		MaxMigrationFiles: 100,
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{ExecutionContextKey: "k-1", AgentID: "agent-bytes", WorkspacePath: ctx1},
				{ExecutionContextKey: "k-2", AgentID: "agent-bytes", WorkspacePath: ctx2},
			}, nil
		},
	})
	sumBefore, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("summary before: %v", err)
	}
	res, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{
		AgentID: "agent-bytes",
	})
	if err != nil {
		t.Fatalf("unexpected transport error: %v", err)
	}
	if res.Status != MigrationStatusFailed || res.CopiedFiles != 0 || res.DestinationPath != "" || !slices.Contains(res.ErrorCodes, MigrationErrLimitExceeded) {
		t.Fatalf("expected failed + 0 copied + empty DestinationPath + MIGRATION_LIMIT_EXCEEDED, got %+v", res)
	}
	// F10: Parent dir MUST NOT be created, assistant MUST remain unregistered,
	// and config revision MUST NOT increment when pre-scan exceeds budget!
	destParent := filepath.Join(homeDir, "LingerX", "Assistants", "agent-bytes")
	if _, statErr := os.Stat(destParent); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected destination parent dir %s not to exist after pre-scan byte overrun, got statErr=%v", destParent, statErr)
	}
	sumAfter, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("summary after: %v", err)
	}
	if sumAfter.ConfigRevision != sumBefore.ConfigRevision {
		t.Fatalf("expected ConfigRevision unchanged (%d), got %d", sumBefore.ConfigRevision, sumAfter.ConfigRevision)
	}
	for _, item := range sumAfter.Assistants {
		if item.AgentID == "agent-bytes" && item.Registered {
			t.Fatalf("expected agent-bytes to remain unregistered after pre-scan byte overrun, got %+v", item)
		}
	}
}

func TestFirstRegistrationPreservesShared48CharPrefixOrderAcrossSummaryAndEnsure(t *testing.T) {
	// P2-17: Two unregistered contexts share first 48 chars; registering B first
	// via ResolveOrCreateAssistantWorkspaceForNewContext OR display-name-less
	// EnsureAgent MUST preserve the same sorted assignment as Summary (no swap!).
	for _, mode := range []string{"resolve_new_context", "ensure_agent"} {
		t.Run(mode, func(t *testing.T) {
			base := t.TempDir()
			homeDir := filepath.Join(base, "home")
			stateDir := filepath.Join(base, "state")
			prefix := strings.Repeat("p", 48)
			agentA := prefix + "-alpha"
			agentB := prefix + "-beta"
			ctxA := filepath.Join(stateDir, "context-views", "ctx-a", "workspace")
			ctxB := filepath.Join(stateDir, "context-views", "ctx-b", "workspace")
			writeBytes(t, filepath.Join(ctxA, "playground", "a.txt"), 8)
			writeBytes(t, filepath.Join(ctxB, "playground", "b.txt"), 8)

			svc := NewService(Dependencies{
				StateDirectory: stateDir,
				HomeDirectory:  homeDir,
				ProtectedPaths: []string{stateDir},
				AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
					return []AgentContextSnapshot{
						{ExecutionContextKey: "k-a", AgentID: agentA, WorkspacePath: ctxA},
						{ExecutionContextKey: "k-b", AgentID: agentB, WorkspacePath: ctxB},
					}, nil
				},
			})

			sumBefore, err := svc.AssistantWorkspacesSummary(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			beforeByID := map[string]string{}
			for _, it := range sumBefore.Assistants {
				beforeByID[it.AgentID] = it.FolderName
			}
			if beforeByID[agentA] != prefix || beforeByID[agentB] == prefix {
				t.Fatalf("unexpected initial preview folders: A=%q B=%q", beforeByID[agentA], beforeByID[agentB])
			}

			// Officially register B FIRST!
			if mode == "resolve_new_context" {
				dirB, err := svc.ResolveOrCreateAssistantWorkspaceForNewContext(agentB)
				if err != nil {
					t.Fatal(err)
				}
				if filepath.Base(dirB) != beforeByID[agentB] {
					t.Fatalf("ResolveOrCreate swapped B folder: got %q want %q", filepath.Base(dirB), beforeByID[agentB])
				}
			} else {
				if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
					AgentID:     agentB,
					EnsureAgent: true,
				}); err != nil {
					t.Fatal(err)
				}
			}

			sumAfter, err := svc.AssistantWorkspacesSummary(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			for _, it := range sumAfter.Assistants {
				if it.FolderName != beforeByID[it.AgentID] {
					t.Fatalf("%s swapped folder for %q: before=%q after=%q", mode, it.AgentID, beforeByID[it.AgentID], it.FolderName)
				}
			}
		})
	}
}

func writeTestComputerConfig(t *testing.T, baseDir, stateDir string) string {
	t.Helper()
	if err := os.Chmod(baseDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(baseDir, "config.json")
	raw := `{"runner_id":"comp-1","display_name":"Mac","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + mustMarshalJSON(stateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(cfgPath, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	return cfgPath
}

func TestAssistantWorkspacesStaleDesktopMirrorRevisionDoesNotOverwriteNewerDaemonState(t *testing.T) {
	// F3: Daemon commits root R at revision 1; a Desktop cold-start writes an
	// older confirmed mirror X0 tagged with assistant_workspaces_config_revision=0.
	// Reloading MUST ignore the stale mirror so R at revision 1 stays intact!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	cfgPath := writeTestComputerConfig(t, base, stateDir)
	// Tag config.json with inst-f3 just as Desktop writes it for inst-f3.
	if rawInit, err := os.ReadFile(cfgPath); err == nil {
		var initFields map[string]any
		if json.Unmarshal(rawInit, &initFields) == nil {
			initFields["assistant_workspaces_instance_id"] = "inst-f3"
			if enc, mErr := json.MarshalIndent(initFields, "", "  "); mErr == nil {
				_ = os.WriteFile(cfgPath, append(enc, '\n'), 0o600)
			}
		}
	}
	rootR := filepath.Join(homeDir, "RootR")
	rootX0 := filepath.Join(homeDir, "RootX0")
	if err := os.MkdirAll(rootR, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(rootX0, 0o750); err != nil {
		t.Fatal(err)
	}

	svc := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-f3",
	})
	if _, err := svc.AssistantWorkspacesSummary(context.Background()); err != nil {
		t.Fatal(err)
	}
	rev0 := int64(0)
	updated, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		ExpectedRevision: &rev0,
		SetDefaultRoot:   &rootR,
	})
	if err != nil {
		t.Fatal(err)
	}
	if updated.ConfigRevision != 1 || updated.EffectiveDefaultRoot != rootR {
		t.Fatalf("expected rev=1 rootR, got %+v", updated)
	}

	// Simulate Desktop cold start writing stale mirror (X0, revision 0) into config.json.
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	fields["assistant_workspaces_instance_id"] = "inst-f3"
	fields["assistant_workspaces_config_revision"] = 0
	fields["default_assistant_workspace_root"] = rootX0
	encoded, _ := json.MarshalIndent(fields, "", "  ")
	if err := os.WriteFile(cfgPath, append(encoded, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	restarted := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-f3",
	})
	after, err := restarted.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if after.ConfigRevision != 1 || after.EffectiveDefaultRoot != rootR {
		t.Fatalf("stale Desktop mirror overwrote newer Daemon state! got rev=%d root=%q want rev=1 root=%q", after.ConfigRevision, after.EffectiveDefaultRoot, rootR)
	}
}

func TestAssistantWorkspacesInstanceIsolationAcrossSharedStateDirectory(t *testing.T) {
	// F5: Instances A and B share the exact same StateDirectory. Registering an
	// assistant and migrating legacy outputs on A MUST NOT leak into empty B,
	// HTTP calls with mismatched instance_id MUST return 409 INSTANCE_MISMATCH,
	// and switching back to A MUST preserve A's folder name and LastMigratedTo!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	cfgPath := writeTestComputerConfig(t, base, stateDir)
	ctxA := filepath.Join(stateDir, "context-views", "ctx-inst-a", "workspace")
	writeBytes(t, filepath.Join(ctxA, "playground", "report.txt"), 12)

	writeMirrorInstance := func(instID string) {
		raw, err := os.ReadFile(cfgPath)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatal(err)
		}
		fields["assistant_workspaces_instance_id"] = instID
		delete(fields, "default_assistant_workspace_root")
		delete(fields, "assistant_workspace_overrides")
		delete(fields, "assistant_workspaces_config_revision")
		encoded, _ := json.MarshalIndent(fields, "", "  ")
		if err := os.WriteFile(cfgPath, append(encoded, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Instance A registers agent-a ("Alpha") and migrates legacy file.
	writeMirrorInstance("inst-a")
	svcA := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-a",
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{{ExecutionContextKey: "k-a", AgentID: "agent-a", WorkspacePath: ctxA}}, nil
		},
	})
	if _, err := svcA.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:     "agent-a",
		DisplayName: "Alpha",
		EnsureAgent: true,
	}); err != nil {
		t.Fatal(err)
	}
	migA, err := svcA.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{
		AgentID: "agent-a",
	})
	if err != nil || migA.Status != MigrationStatusCompleted || migA.DestinationPath == "" {
		t.Fatalf("expected migration completed on A, got res=%+v err=%v", migA, err)
	}

	// 2. Switch active home to empty Instance B on the SAME StateDirectory!
	writeMirrorInstance("inst-b")
	svcB := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-b",
	})
	sumB, err := svcB.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumB.InstanceID != "inst-b" {
		t.Fatalf("expected InstanceID=inst-b, got %q", sumB.InstanceID)
	}
	if len(sumB.Assistants) != 0 {
		t.Fatalf("Instance A assistants leaked into empty Instance B: %+v", sumB.Assistants)
	}

	// HTTP endpoint rejects requests carrying a different instance_id!
	req := httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces?instance_id=inst-a", nil)
	rec := httptest.NewRecorder()
	svcB.HTTPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "INSTANCE_MISMATCH") {
		t.Fatalf("expected 409 INSTANCE_MISMATCH for mismatched instance_id, got %d %s", rec.Code, rec.Body.String())
	}

	// 3. Switch back to Instance A -> Alpha registration and LastMigratedTo are 100% preserved!
	writeMirrorInstance("inst-a")
	svcA2 := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-a",
	})
	sumA2, err := svcA2.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumA2.InstanceID != "inst-a" || len(sumA2.Assistants) != 1 {
		t.Fatalf("expected preserved Instance A assistant, got %+v", sumA2)
	}
	gotA := sumA2.Assistants[0]
	if !gotA.Registered || gotA.FolderName != "Alpha" || gotA.Legacy.LastMigratedTo != migA.DestinationPath {
		t.Fatalf("Instance A state corrupted after A->B->A switch: %+v", gotA)
	}
}

func TestEnsureAgentWithNonEmptyCollidingDisplayNamePreservesPreviewOrder(t *testing.T) {
	// F11: Two unregistered contexts share 48-char prefix P (A < B). Calling
	// EnsureAgent on B first with non-empty DisplayName == P MUST still respect
	// A's sorted preview reservation P (no swap!), while explicit offline
	// PreferredFolderName still takes precedence when unclaimed in persisted state.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	prefix := strings.Repeat("p", 48)
	agentA := prefix + "-alpha"
	agentB := prefix + "-beta"
	ctxA := filepath.Join(stateDir, "context-views", "ctx-f11-a", "workspace")
	ctxB := filepath.Join(stateDir, "context-views", "ctx-f11-b", "workspace")
	writeBytes(t, filepath.Join(ctxA, "playground", "a.txt"), 4)
	writeBytes(t, filepath.Join(ctxB, "playground", "b.txt"), 4)

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{ExecutionContextKey: "k-a", AgentID: agentA, WorkspacePath: ctxA},
				{ExecutionContextKey: "k-b", AgentID: agentB, WorkspacePath: ctxB},
			}, nil
		},
	})
	sumBefore, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	beforeByID := map[string]string{}
	for _, it := range sumBefore.Assistants {
		beforeByID[it.AgentID] = it.FolderName
	}
	if beforeByID[agentA] != prefix || beforeByID[agentB] == prefix {
		t.Fatalf("unexpected preview folders: A=%q B=%q", beforeByID[agentA], beforeByID[agentB])
	}

	// User clicks Open Folder on B first; UI sends non-empty DisplayName == prefix!
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:     agentB,
		DisplayName: prefix,
		EnsureAgent: true,
	}); err != nil {
		t.Fatal(err)
	}
	sumAfter, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, it := range sumAfter.Assistants {
		if it.FolderName != beforeByID[it.AgentID] {
			t.Fatalf("F11 folder swap for %q: before=%q after=%q", it.AgentID, beforeByID[it.AgentID], it.FolderName)
		}
	}
}

func TestFolderAllocationAvoidsAllSevenCollidingCustomPathsAndErrorsWhenExhausted(t *testing.T) {
	// F12: 7 other assistants claim custom paths occupying "Assistant" AND all
	// 6 hash candidates (6, 8, 10, 12, 14, 16 hex chars) for agent-target under
	// the default root -> MUST pick an unclaimed sequential fallback ("Assistant-2")
	// and MUST return ErrFolderAllocationExhausted if bounded probes are exhausted!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	defaultRoot := DefaultAssistantWorkspacesRoot(homeDir)

	targetID := "agent-f12-target"
	blockedFolders := []string{"Assistant"}
	for hashLen := 6; hashLen <= 16; hashLen += 2 {
		blockedFolders = append(blockedFolders, "Assistant-"+stableShortAgentHash(targetID, hashLen))
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
	})
	for i, folder := range blockedFolders {
		blockerPath := filepath.Join(defaultRoot, folder)
		if err := os.MkdirAll(blockerPath, 0o750); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
			AgentID:       fmt.Sprintf("agent-blocker-%d", i),
			DisplayName:   fmt.Sprintf("Blocker%d", i),
			SetCustomPath: &blockerPath,
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Register target with DisplayName="Assistant": all 7 candidates are claimed!
	res, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:     targetID,
		DisplayName: "Assistant",
		EnsureAgent: true,
	})
	if err != nil {
		t.Fatalf("expected sequential fallback instead of error, got: %v", err)
	}
	var targetFolder string
	for _, it := range res.Assistants {
		if it.AgentID == targetID {
			targetFolder = it.FolderName
		}
	}
	if targetFolder != "Assistant-2" {
		t.Fatalf("expected unclaimed sequential fallback Assistant-2, got %q", targetFolder)
	}
	for _, blocked := range blockedFolders {
		if strings.EqualFold(targetFolder, blocked) {
			t.Fatalf("returned claimed folder name %q!", targetFolder)
		}
	}

	// Exhaust bounded probes (maxFolderCollisionProbes = 2, and Assistant-2 is now claimed):
	// registering a second agent with all 7+1 candidates blocked MUST return ErrFolderAllocationExhausted!
	targetID2 := "agent-f12-exhausted"
	svc.maxFolderCollisionProbes = 2
	for hashLen := 6; hashLen <= 16; hashLen += 2 {
		blockerPath := filepath.Join(defaultRoot, "Assistant-"+stableShortAgentHash(targetID2, hashLen))
		if err := os.MkdirAll(blockerPath, 0o750); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
			AgentID:       fmt.Sprintf("agent-blocker2-%d", hashLen),
			DisplayName:   fmt.Sprintf("Blocker2_%d", hashLen),
			SetCustomPath: &blockerPath,
		}); err != nil {
			t.Fatal(err)
		}
	}
	_, exhaustErr := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:     targetID2,
		DisplayName: "Assistant",
		EnsureAgent: true,
	})
	if !errors.Is(exhaustErr, ErrFolderAllocationExhausted) {
		t.Fatalf("expected ErrFolderAllocationExhausted when all bounded candidates claimed, got %v", exhaustErr)
	}

	// Round 6 P2-06: HTTP GET /v1/storage/assistant-workspaces MUST return 409 folder_allocation_exhausted
	// (NOT 500) when previewing an unregistered agent whose candidates are exhausted!
	svcExhaustGet := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{ExecutionContextKey: "ctx-exhaust", AgentID: targetID2, WorkspacePath: filepath.Join(stateDir, "context-views", "ctx-exhaust", "workspace")},
			}, nil
		},
	})
	svcExhaustGet.maxFolderCollisionProbes = 2
	// Block targetID2's sanitized raw-ID base + all 6 hashes + seq -2 via custom paths so preview exhausts too.
	idBase := SanitizeAssistantFolderName(targetID2)
	idBlocked := []string{idBase, idBase + "-2"}
	for hashLen := 6; hashLen <= 16; hashLen += 2 {
		idBlocked = append(idBlocked, idBase+"-"+stableShortAgentHash(targetID2, hashLen))
	}
	for i, folder := range idBlocked {
		p := filepath.Join(defaultRoot, folder)
		if err := os.MkdirAll(p, 0o750); err != nil {
			t.Fatal(err)
		}
		if _, err := svcExhaustGet.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
			AgentID:       fmt.Sprintf("agent-get-blocker-%d", i),
			DisplayName:   fmt.Sprintf("GetBlocker%d", i),
			SetCustomPath: &p,
		}); err != nil {
			t.Fatal(err)
		}
	}
	reqGetExhaust := httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces", nil)
	recGetExhaust := httptest.NewRecorder()
	svcExhaustGet.HTTPHandler().ServeHTTP(recGetExhaust, reqGetExhaust)
	if recGetExhaust.Code != http.StatusConflict || !strings.Contains(recGetExhaust.Body.String(), "folder_allocation_exhausted") {
		t.Fatalf("expected HTTP GET 409 folder_allocation_exhausted, got %d %s", recGetExhaust.Code, recGetExhaust.Body.String())
	}
}

func TestHTTPInstanceIDStrictRejectsUninstancedMismatchAndIgnoresUnownedMirror(t *testing.T) {
	// Round 6 P1-02:
	// 1. Uninstanced Daemon MUST reject requests carrying a non-empty X-Linger-Assistant-Instance-ID with 409 INSTANCE_MISMATCH.
	// 2. Instanced Daemon MUST reject requests omitting instance ID with 409 INSTANCE_MISMATCH.
	// 3. Instanced Daemon MUST NOT import an unowned (empty instance_id) legacy config.json mirror.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	cfgPath := writeTestComputerConfig(t, base, stateDir)
	legacyRoot := filepath.Join(homeDir, "LegacyUnownedRoot")
	if err := os.MkdirAll(legacyRoot, 0o750); err != nil {
		t.Fatal(err)
	}
	// Write an unowned legacy mirror (NO assistant_workspaces_instance_id).
	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]any
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	fields["default_assistant_workspace_root"] = legacyRoot
	delete(fields, "assistant_workspaces_instance_id")
	enc, _ := json.MarshalIndent(fields, "", "  ")
	if err := os.WriteFile(cfgPath, append(enc, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	uninstancedSvc := NewService(Dependencies{
		StateDirectory: stateDir,
		ConfigPath:     cfgPath,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
	})
	// Request WITH header against uninstanced Daemon -> 409 INSTANCE_MISMATCH.
	reqWithHdr := httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces", nil)
	reqWithHdr.Header.Set("X-Linger-Assistant-Instance-ID", "inst-b")
	recWithHdr := httptest.NewRecorder()
	uninstancedSvc.HTTPHandler().ServeHTTP(recWithHdr, reqWithHdr)
	if recWithHdr.Code != http.StatusConflict || !strings.Contains(recWithHdr.Body.String(), "INSTANCE_MISMATCH") {
		t.Fatalf("expected 409 INSTANCE_MISMATCH when instanced client hits uninstanced daemon, got %d %s", recWithHdr.Code, recWithHdr.Body.String())
	}

	// Instanced Daemon B MUST NOT import the unowned legacy mirror, and MUST reject headerless HTTP requests.
	instancedSvc := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-b",
	})
	sumB, err := instancedSvc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumB.IsCustomDefaultRoot || sumB.EffectiveDefaultRoot == legacyRoot {
		t.Fatalf("instanced daemon imported unowned legacy mirror: %+v", sumB)
	}
	reqNoHdr := httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces", nil)
	recNoHdr := httptest.NewRecorder()
	instancedSvc.HTTPHandler().ServeHTTP(recNoHdr, reqNoHdr)
	if recNoHdr.Code != http.StatusConflict || !strings.Contains(recNoHdr.Body.String(), "INSTANCE_MISMATCH") {
		t.Fatalf("expected 409 INSTANCE_MISMATCH when uninstanced client hits instanced daemon, got %d %s", recNoHdr.Code, recNoHdr.Body.String())
	}
}

func TestUpdateAssistantWorkspaceConfigReturnsExactCommittedRevisionDespiteConcurrentWriter(t *testing.T) {
	// Round 6 P1-03: Writer 1 commits root X at rev 1; immediately after unlock
	// and BEFORE Writer 1 constructs its 200 summary, Writer 2 commits agent-y=R
	// at rev 2. Writer 1's 200 summary MUST return rev 1 WITHOUT agent-y=R!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	rootX := filepath.Join(homeDir, "RootX")
	customR := filepath.Join(homeDir, "CustomR")
	if err := os.MkdirAll(rootX, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(customR, 0o750); err != nil {
		t.Fatal(err)
	}
	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
	})
	if _, err := svc.AssistantWorkspacesSummary(context.Background()); err != nil {
		t.Fatal(err)
	}

	concurrentCommitted := false
	svc.afterUpdateCommitBeforeSummary = func() {
		if concurrentCommitted {
			return
		}
		concurrentCommitted = true
		rev1 := int64(1)
		if _, w2Err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
			ExpectedRevision: &rev1,
			AgentID:          "agent-y",
			DisplayName:      "Y",
			SetCustomPath:    &customR,
		}); w2Err != nil {
			t.Errorf("concurrent writer failed: %v", w2Err)
		}
	}

	rev0 := int64(0)
	sum1, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		ExpectedRevision: &rev0,
		SetDefaultRoot:   &rootX,
	})
	if err != nil {
		t.Fatalf("Writer 1 PUT failed: %v", err)
	}
	if !concurrentCommitted {
		t.Fatalf("expected concurrent writer hook to execute")
	}
	if sum1.ConfigRevision != 1 {
		t.Fatalf("Writer 1 200 summary leaked concurrent writer revision! got rev=%d want 1", sum1.ConfigRevision)
	}
	for _, item := range sum1.Assistants {
		if item.AgentID == "agent-y" {
			t.Fatalf("Writer 1 200 summary leaked concurrent writer's agent-y: %+v", item)
		}
	}
	// Disk itself holds rev 2 with agent-y=R intact.
	latest, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if latest.ConfigRevision != 2 || len(latest.Assistants) != 1 || latest.Assistants[0].CustomPath != customR {
		t.Fatalf("expected disk state at rev 2 with agent-y=R, got %+v", latest)
	}
}

func TestReconcileCollisionsDoesNotStealLaterSortedAgentExistingFolder(t *testing.T) {
	// Round 6 P1-09: Agent A ("agent-a") has folder "Analyst", later-sorted
	// Agent B ("agent-b") already owns "Analyst-2". All 6 hash candidates for A
	// are occupied by custom paths, and another assistant sets customPath=T/Analyst.
	// Reconciliation MUST keep B bound to "Analyst-2" and allocate "Analyst-3" for A!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	rootT := filepath.Join(homeDir, "RootT")
	if err := os.MkdirAll(rootT, 0o750); err != nil {
		t.Fatal(err)
	}

	state := persistedAssistantWorkspaces{
		Version:     1,
		DefaultRoot: rootT,
		Assistants: map[string]persistedAssistantEntry{
			"agent-a": {FolderName: "Analyst", DisplayName: "Analyst"},
			"agent-b": {FolderName: "Analyst-2", DisplayName: "Analyst"},
			"agent-c": {FolderName: "Gamma", CustomPath: filepath.Join(rootT, "Analyst")},
		},
	}
	for hashLen := 6; hashLen <= 16; hashLen += 2 {
		h := stableShortAgentHash("agent-a", hashLen)
		state.Assistants[fmt.Sprintf("agent-h-%d", hashLen)] = persistedAssistantEntry{
			FolderName: fmt.Sprintf("Blocker%d", hashLen),
			CustomPath: filepath.Join(rootT, "Analyst-"+h),
		}
	}

	changed, err := reconcileFolderNameCollisionsLocked(&state, DefaultAssistantWorkspacesRoot(homeDir), defaultMaxFolderCollisionProbes)
	if err != nil {
		t.Fatalf("reconcileFolderNameCollisionsLocked: %v", err)
	}
	if !changed {
		t.Fatalf("expected agent-a collision to be reconciled")
	}
	if state.Assistants["agent-b"].FolderName != "Analyst-2" {
		t.Fatalf("reconciliation stole agent-b's existing folder! got %q want Analyst-2", state.Assistants["agent-b"].FolderName)
	}
	if state.Assistants["agent-a"].FolderName != "Analyst-3" {
		t.Fatalf("expected agent-a to skip Analyst-2 and get Analyst-3, got %q", state.Assistants["agent-a"].FolderName)
	}
}

func TestAcceptedTaggedOfflineEditStripsRevisionTagSoSecondManualEditImports(t *testing.T) {
	// Round 6 P2-02: Desktop writes X@1 with assistant_workspaces_config_revision=1.
	// User manually edits config.json offline to Y (leaving tag=1) -> Daemon accepts
	// Y (rev 2) and strips the stale tag via atomic mirror sync. User manually edits
	// offline a second time to Z -> Daemon accepts Z (rev 3) instead of ignoring it!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	cfgPath := writeTestComputerConfig(t, base, stateDir)
	rootX := filepath.Join(homeDir, "RootX")
	rootY := filepath.Join(homeDir, "RootY")
	rootZ := filepath.Join(homeDir, "RootZ")
	rootStale := filepath.Join(homeDir, "RootStale")
	for _, d := range []string{rootX, rootY, rootZ, rootStale} {
		if err := os.MkdirAll(d, 0o750); err != nil {
			t.Fatal(err)
		}
	}
	writeConfigMirror := func(root string, rev *int64) {
		raw, err := os.ReadFile(cfgPath)
		if err != nil {
			t.Fatal(err)
		}
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatal(err)
		}
		fields["assistant_workspaces_instance_id"] = "inst-p202"
		fields["default_assistant_workspace_root"] = root
		if rev != nil {
			fields["assistant_workspaces_config_revision"] = *rev
		} else {
			delete(fields, "assistant_workspaces_config_revision")
		}
		enc, _ := json.MarshalIndent(fields, "", "  ")
		if err := os.WriteFile(cfgPath, append(enc, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writeConfigMirror(rootX, nil)
	svc := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		ProtectedPaths:                []string{stateDir},
		AssistantWorkspacesInstanceID: "inst-p202",
	})
	// Establish rev 1 with rootX.
	rev0 := int64(0)
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		ExpectedRevision: &rev0,
		SetDefaultRoot:   &rootX,
	}); err != nil {
		t.Fatal(err)
	}

	// Simulate Desktop mirror tagged at rev=1, then user manually edits rootX -> rootY leaving tag=1.
	rev1 := int64(1)
	writeConfigMirror(rootY, &rev1)

	sumAfterY, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumAfterY.ConfigRevision != 2 || sumAfterY.EffectiveDefaultRoot != rootY {
		t.Fatalf("first manual offline edit Y not imported: rev=%d root=%q", sumAfterY.ConfigRevision, sumAfterY.EffectiveDefaultRoot)
	}
	// Verify tag was stripped from config.json!
	rawAfterY, _ := os.ReadFile(cfgPath)
	if strings.Contains(string(rawAfterY), "assistant_workspaces_config_revision") {
		t.Fatalf("expected accepted tagged offline edit to strip stale revision tag from config.json, got:\n%s", string(rawAfterY))
	}

	// User manually edits config.json a second time: rootY -> rootZ (no tag left!).
	rawNow, _ := os.ReadFile(cfgPath)
	var fieldsNow map[string]any
	_ = json.Unmarshal(rawNow, &fieldsNow)
	fieldsNow["default_assistant_workspace_root"] = rootZ
	encZ, _ := json.MarshalIndent(fieldsNow, "", "  ")
	if err := os.WriteFile(cfgPath, append(encZ, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	sumAfterZ, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumAfterZ.ConfigRevision != 3 || sumAfterZ.EffectiveDefaultRoot != rootZ {
		t.Fatalf("second manual offline edit Z was ignored! rev=%d root=%q", sumAfterZ.ConfigRevision, sumAfterZ.EffectiveDefaultRoot)
	}

	// Unaccepted stale mirror (rev=1 < 3) MUST still be ignored (P1-05 protection intact).
	writeConfigMirror(rootStale, &rev1)
	sumAfterStale, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if sumAfterStale.ConfigRevision != 3 || sumAfterStale.EffectiveDefaultRoot != rootZ {
		t.Fatalf("stale mirror rev=1 overwrote rev=3! rev=%d root=%q", sumAfterStale.ConfigRevision, sumAfterStale.EffectiveDefaultRoot)
	}
}

func TestMigrationMixedReadableAndUnreadableContextsAbortsBeforeCreatingDirOrRegistering(t *testing.T) {
	// Round 6 P2-05: Context 1 has a readable file (hasAnyFile = true), while
	// Context 2 fails pre-scan (unsafe symlink playground or unreadable directory).
	// Migration MUST abort with Status=failed BEFORE creating parent dir or
	// registering the assistant or bumping revision!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	ctx1 := filepath.Join(stateDir, "context-views", "ctx-readable", "workspace")
	ctx2 := filepath.Join(stateDir, "context-views", "ctx-unreadable", "workspace")
	writeBytes(t, filepath.Join(ctx1, "playground", "ok.txt"), 32)
	if err := os.MkdirAll(ctx2, 0o750); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(base, "outside-target")
	if err := os.MkdirAll(outside, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(ctx2, "playground")); err != nil {
		t.Skipf("symlink unavailable on this platform: %v", err)
	}

	svc := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		ProtectedPaths: []string{stateDir},
		AgentContexts: func(context.Context) ([]AgentContextSnapshot, error) {
			return []AgentContextSnapshot{
				{ExecutionContextKey: "k1", AgentID: "agent-mixed", WorkspacePath: ctx1},
				{ExecutionContextKey: "k2", AgentID: "agent-mixed", WorkspacePath: ctx2},
			}, nil
		},
	})
	before, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	res, err := svc.MigrateAssistantLegacyOutputs(context.Background(), AssistantWorkspaceMigrateRequest{
		AgentID:     "agent-mixed",
		DisplayName: "MixedBot",
	})
	if err != nil {
		t.Fatalf("unexpected hard error: %v", err)
	}
	if res.Status != MigrationStatusFailed || res.DestinationPath != "" || res.CopiedFiles != 0 {
		t.Fatalf("expected failed pre-scan abort with empty destination and 0 copied files, got %+v", res)
	}
	if len(res.ErrorCodes) == 0 {
		t.Fatalf("expected pre-scan error code to be surfaced, got %+v", res)
	}
	expectedParent := filepath.Join(DefaultAssistantWorkspacesRoot(homeDir), "MixedBot")
	if _, statErr := os.Stat(expectedParent); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("parent directory %q MUST NOT be created on mixed pre-scan failure (statErr=%v)", expectedParent, statErr)
	}
	after, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if after.ConfigRevision != before.ConfigRevision {
		t.Fatalf("ConfigRevision bumped despite pre-scan abort: before=%d after=%d", before.ConfigRevision, after.ConfigRevision)
	}
	for _, it := range after.Assistants {
		if it.AgentID == "agent-mixed" && it.Registered {
			t.Fatalf("assistant MUST remain unregistered after pre-scan abort: %+v", it)
		}
	}
}

func TestColdStartEmptyPlaceholderMirrorPreservesExistingDaemonState(t *testing.T) {
	// Round 7 Item 3 (P1 / P2-03 cold-start chain):
	// Instance B already has rootR + customB at Revision 3 in its isolated state.
	// After Instance A writes shared computer.json and Desktop cold-starts B
	// with no confirmed baseline / no same-instance mirror, Desktop writes an
	// explicit placeholder (`assistant_workspaces_mirror_placeholder: true`).
	// Daemon MUST keep rootR, customB, and Revision 3 untouched on GET, preserve
	// them across a failed PUT state-rename rollback, clear the placeholder flag
	// on the next successful PUT, and still honor genuine manual clears afterwards.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	cfgPath := filepath.Join(base, "computer.json")
	rootR := filepath.Join(homeDir, "RootBConfirmed")
	rootR2 := filepath.Join(homeDir, "RootBNext")
	customB := filepath.Join(homeDir, "CustomBPath")
	for _, dir := range []string{homeDir, stateDir, rootR, rootR2, customB} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeComputerJSON := func(extra map[string]any) {
		doc := map[string]any{
			"runner_id":        "r-b",
			"display_name":     "Computer B",
			"gateway":          map[string]any{"url": "wss://gw.example/v1", "token_env": "LINGER_TEST_TOKEN"},
			"state_directory":  stateDir,
			"workspace_grants": []any{},
		}
		for k, v := range extra {
			doc[k] = v
		}
		raw, _ := json.MarshalIndent(doc, "", "  ")
		if err := os.WriteFile(cfgPath, append(raw, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Seed Instance B to Revision 3 with rootR + customB.
	writeComputerJSON(map[string]any{
		"assistant_workspaces_instance_id": "inst-b",
	})
	svc := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		AssistantWorkspacesInstanceID: "inst-b",
	})
	if _, err := svc.AssistantWorkspacesSummary(context.Background()); err != nil {
		t.Fatal(err)
	}
	rev0 := int64(0)
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot:   &rootR,
		ExpectedRevision: &rev0,
	}); err != nil {
		t.Fatalf("set rootR rev0->1: %v", err)
	}
	rev1 := int64(1)
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:          "agent-b",
		DisplayName:      "Bravo",
		SetCustomPath:    &customB,
		ExpectedRevision: &rev1,
	}); err != nil {
		t.Fatalf("set customB rev1->2: %v", err)
	}
	rev2 := int64(2)
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:          "agent-c",
		DisplayName:      "Charlie",
		EnsureAgent:      true,
		ExpectedRevision: &rev2,
	}); err != nil {
		t.Fatalf("ensure agent-c rev2->3: %v", err)
	}

	// 2. Desktop cold-starts B after A wrote shared config.json, emitting an
	// empty placeholder mirror for inst-b with assistant_workspaces_mirror_placeholder: true.
	writeComputerJSON(map[string]any{
		"assistant_workspaces_instance_id":        "inst-b",
		"assistant_workspaces_mirror_placeholder": true,
	})
	// computerconfig.Load MUST accept the placeholder field cleanly.
	validToken := "sr1." + base64.RawURLEncoding.EncodeToString([]byte(`{"v":1,"runner_id":"r-b","tenant_owners":[{"tenant_id":"ten-b","owner_actor_id":"owner-b"}]}`)) + ".signature"
	loadedCfg, err := computerconfig.Load(cfgPath, map[string]string{"LINGER_TEST_TOKEN": validToken})
	if err != nil {
		t.Fatalf("computerconfig.Load rejected placeholder config: %v", err)
	}
	if !loadedCfg.AssistantWorkspacesMirrorPlaceholder {
		t.Fatalf("expected AssistantWorkspacesMirrorPlaceholder=true from Load")
	}

	// 3. First GET MUST NOT wipe rootR or customB or bump revision!
	sumCold, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("GET after placeholder cold start: %v", err)
	}
	if sumCold.ConfigRevision != 3 || sumCold.EffectiveDefaultRoot != rootR {
		t.Fatalf("placeholder wiped B root/rev! got rev=%d root=%q", sumCold.ConfigRevision, sumCold.EffectiveDefaultRoot)
	}
	var foundB *AssistantWorkspaceItem
	for i := range sumCold.Assistants {
		if sumCold.Assistants[i].AgentID == "agent-b" {
			foundB = &sumCold.Assistants[i]
		}
	}
	if foundB == nil || foundB.CustomPath != customB || !foundB.IsCustomOverride {
		t.Fatalf("placeholder wiped B customPath! got %+v", foundB)
	}

	// 4. Failed PUT rename rollback from placeholder MUST restore rootR/customB
	// (NOT an unmarked empty mirror that would wipe state on the next GET!).
	rev3 := int64(3)
	svc.injectStateRenameError = func() error { return errors.New("simulated rename failure") }
	_, renameErr := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot:   &rootR2,
		ExpectedRevision: &rev3,
	})
	svc.injectStateRenameError = nil
	if renameErr == nil {
		t.Fatalf("expected injected state rename error")
	}
	sumAfterRollback, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("GET after rollback: %v", err)
	}
	if sumAfterRollback.ConfigRevision != 3 || sumAfterRollback.EffectiveDefaultRoot != rootR {
		t.Fatalf("rollback from placeholder wiped state! got rev=%d root=%q", sumAfterRollback.ConfigRevision, sumAfterRollback.EffectiveDefaultRoot)
	}

	// 5. Real PUT succeeds, bumps rev 3 -> 4, clears placeholder flag, and a
	// genuine manual offline clear afterwards is still honored.
	writeComputerJSON(map[string]any{
		"assistant_workspaces_instance_id":        "inst-b",
		"assistant_workspaces_mirror_placeholder": true,
	})
	sumUpdated, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot:   &rootR2,
		ExpectedRevision: &rev3,
	})
	if err != nil {
		t.Fatalf("PUT rootR2: %v", err)
	}
	if sumUpdated.ConfigRevision != 4 || sumUpdated.EffectiveDefaultRoot != rootR2 {
		t.Fatalf("expected rev=4 root=%q, got rev=%d root=%q", rootR2, sumUpdated.ConfigRevision, sumUpdated.EffectiveDefaultRoot)
	}
	rawMirrored, _ := os.ReadFile(cfgPath)
	if strings.Contains(string(rawMirrored), "assistant_workspaces_mirror_placeholder") {
		t.Fatalf("UpdateAssistantWorkspaces MUST clear placeholder flag, got:\n%s", string(rawMirrored))
	}

	// Genuine manual offline edit (Desktop cold-start preserves unmarked empty
	// same-instance mirror without adding mirror_placeholder, Round 8 R8-1):
	// clears root & overrides and bumps rev ONCE (4 -> 5).
	writeComputerJSON(map[string]any{
		"assistant_workspaces_instance_id": "inst-b",
	})
	sumManualClear, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("GET after manual clear: %v", err)
	}
	if sumManualClear.ConfigRevision != 5 || sumManualClear.IsCustomDefaultRoot {
		t.Fatalf("manual offline clear MUST still work (rev=5, default root), got rev=%d isCustom=%v root=%q",
			sumManualClear.ConfigRevision, sumManualClear.IsCustomDefaultRoot, sumManualClear.EffectiveDefaultRoot)
	}
	for _, it := range sumManualClear.Assistants {
		if it.AgentID == "agent-b" && (it.IsCustomOverride || it.CustomPath != "") {
			t.Fatalf("manual offline clear MUST clear agent-b customPath, got %+v", it)
		}
	}
	// Reloading the exact same unmarked empty config on a subsequent boot MUST
	// bump revision ONLY ONCE (stays at rev=5).
	sumManualClearReload, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("second GET after manual clear: %v", err)
	}
	if sumManualClearReload.ConfigRevision != 5 {
		t.Fatalf("manual offline clear bumped revision more than once! got rev=%d", sumManualClearReload.ConfigRevision)
	}

	// Re-verify consecutive placeholder cold starts never bump revision.
	writeComputerJSON(map[string]any{
		"assistant_workspaces_instance_id":        "inst-b",
		"assistant_workspaces_mirror_placeholder": true,
	})
	sumPlaceholderReload1, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("placeholder reload 1: %v", err)
	}
	sumPlaceholderReload2, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("placeholder reload 2: %v", err)
	}
	if sumPlaceholderReload1.ConfigRevision != 5 || sumPlaceholderReload2.ConfigRevision != 5 {
		t.Fatalf("consecutive placeholder reloads bumped revision: r1=%d r2=%d",
			sumPlaceholderReload1.ConfigRevision, sumPlaceholderReload2.ConfigRevision)
	}
}

func TestDesktopManualClearOutputClearsConfirmedRootOnce(t *testing.T) {
	// Round 9 R9-1: Verify the exact Desktop-emitted config.json contract
	// (same-instance manual clear with NO default_assistant_workspace_root,
	// NO assistant_workspace_overrides, NO config_revision, NO placeholder)
	// resets confirmed root R@4 back to built-in default, clears overrides,
	// bumps revision 4 -> 5 on first load, and stays steady at 5 on second load.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	cfgPath := filepath.Join(base, "config.json")
	rootR := filepath.Join(homeDir, "ConfirmedRootR")
	customB := filepath.Join(homeDir, "ConfirmedCustomB")
	for _, d := range []string{homeDir, stateDir, rootR, customB} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeDesktopJSON := func(extra map[string]any) {
		doc := map[string]any{
			"runner_id":                        "comp-1",
			"display_name":                     "ConfirmedClearB",
			"gateway":                          map[string]any{"url": "wss://gw.example/v1", "token_env": "LINGER_TEST_TOKEN"},
			"state_directory":                  stateDir,
			"workspace_grants":                 []any{},
			"assistant_workspaces_instance_id": "inst-r9-b",
			"desktop":                          map[string]any{},
		}
		for k, v := range extra {
			doc[k] = v
		}
		raw, _ := json.MarshalIndent(doc, "", "  ")
		if err := os.WriteFile(cfgPath, append(raw, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writeDesktopJSON(nil)
	svc := NewService(Dependencies{
		StateDirectory:                stateDir,
		ConfigPath:                    cfgPath,
		HomeDirectory:                 homeDir,
		AssistantWorkspacesInstanceID: "inst-r9-b",
	})
	if _, err := svc.AssistantWorkspacesSummary(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Advance to Revision 4 with rootR and customB.
	rev := int64(0)
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		SetDefaultRoot:   &rootR,
		ExpectedRevision: &rev,
	}); err != nil {
		t.Fatal(err)
	}
	rev = 1
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:          "agent-b",
		DisplayName:      "Bravo",
		SetCustomPath:    &customB,
		ExpectedRevision: &rev,
	}); err != nil {
		t.Fatal(err)
	}
	rev = 2
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:          "agent-c",
		DisplayName:      "Charlie",
		EnsureAgent:      true,
		ExpectedRevision: &rev,
	}); err != nil {
		t.Fatal(err)
	}
	rev = 3
	if _, err := svc.UpdateAssistantWorkspaceConfig(context.Background(), AssistantWorkspaceConfigUpdateRequest{
		AgentID:          "agent-d",
		DisplayName:      "Delta",
		EnsureAgent:      true,
		ExpectedRevision: &rev,
	}); err != nil {
		t.Fatal(err)
	}

	// Desktop restarts after user manually cleared computer/config.json and
	// preserves the exact unmarked empty same-instance JSON contract.
	writeDesktopJSON(nil)
	sum1, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("first load after Desktop manual-clear output: %v", err)
	}
	if sum1.ConfigRevision != 5 || sum1.IsCustomDefaultRoot || sum1.EffectiveDefaultRoot != DefaultAssistantWorkspacesRoot(homeDir) {
		t.Fatalf("expected built-in default root at rev=5, got rev=%d isCustom=%v root=%q",
			sum1.ConfigRevision, sum1.IsCustomDefaultRoot, sum1.EffectiveDefaultRoot)
	}
	for _, it := range sum1.Assistants {
		if it.AgentID == "agent-b" && (it.IsCustomOverride || it.CustomPath != "") {
			t.Fatalf("expected agent-b customPath cleared, got %+v", it)
		}
	}

	// Second load with the exact same file MUST remain at Revision 5!
	sum2, err := svc.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("second load after Desktop manual-clear output: %v", err)
	}
	if sum2.ConfigRevision != 5 {
		t.Fatalf("expected revision to stay 5 on second load, got %d", sum2.ConfigRevision)
	}
}
