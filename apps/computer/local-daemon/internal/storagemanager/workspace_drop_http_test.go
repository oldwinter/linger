package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestDropInboxMarkdownHTTP(t *testing.T) {
	const endpoint = "/v1/storage/assistant-workspaces/drop-inbox"
	deps := Dependencies{StateDirectory: t.TempDir(), HomeDirectory: t.TempDir(), AssistantWorkspacesInstanceID: "instance"}
	handler := NewService(deps).HTTPHandler()
	// Decode the wire fields independently to detect omitted JSON properties.
	type response struct {
		DropInboxStatus
		Markdown *string `json:"rules_markdown"`
		Active   *bool   `json:"watcher_active"`
	}
	request := func(method, path string, payload map[string]any, chunked bool, want int) response {
		t.Helper()
		var body []byte
		if payload != nil {
			var err error
			if body, err = json.Marshal(payload); err != nil {
				t.Fatal(err)
			}
		}
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		if chunked {
			req.ContentLength = -1
		}
		req.Header.Set("X-Linger-Assistant-Instance-ID", "instance")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s: got %d, want %d: %.160s", method, path, rec.Code, want, rec.Body.String())
		}
		var got response
		if want == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if got.Active == nil || *got.Active || got.WatcherRunning {
				t.Fatalf("unexpected watcher state: %.160s", rec.Body.String())
			}
			if got.RulesExists {
				raw, err := os.ReadFile(got.RulesPath)
				if err != nil || got.Markdown == nil || *got.Markdown != string(raw) {
					t.Fatalf("response does not match saved file: %v", err)
				}
			}
		}
		return got
	}
	put := func(fields map[string]any, want int) response {
		t.Helper()
		fields["agent_id"] = "agent"
		return request(http.MethodPut, endpoint, fields, false, want)
	}
	get := func() response {
		t.Helper()
		return request(http.MethodGet, endpoint+"?agent_id=agent", nil, false, http.StatusOK)
	}

	if got := get(); got.RulesExists || got.WorkspacePath != "" {
		t.Fatal("GET registered a workspace or created rules")
	}
	put(map[string]any{"enabled": true, "rules_markdown": "plain Markdown"}, 400)
	if got := get(); got.RulesExists || got.WorkspacePath != "" {
		t.Fatal("invalid save created a workspace")
	}
	if got := put(map[string]any{"scaffold_only": true}, http.StatusOK); !got.RulesExists || got.Enabled || *got.Markdown == "" {
		t.Fatal("missing default-off scaffold")
	}
	const markdown = "---\r\n# budget in USD\r\nenabled: true  # opt in\r\nmax_budget_usd: 0.125\r\noutput_format: 'json'\r\n---\r\n\r\n  First line  \r\n---\r\nNext line\r\n\r\n"
	saved := put(map[string]any{"enabled": true, "rules_markdown": markdown}, http.StatusOK)
	if !saved.Enabled || !saved.RulesExists || *saved.Markdown != markdown || saved.Rules.MaxBudgetUSD != 0.125 || saved.Rules.OutputFormat != "json" {
		t.Fatal("complete save changed the document or its parsed fields")
	}
	handler = NewService(deps).HTTPHandler()
	if got := get(); !got.RulesExists || *got.Markdown != markdown || got.Rules.MaxBudgetUSD != 0.125 {
		t.Fatal("reopening the service lost the saved document")
	}
	disabled := strings.Replace(markdown, "enabled: true", "enabled: false", 1)
	if got := put(map[string]any{"enabled": false}, http.StatusOK); got.Enabled || *got.Markdown != disabled || got.Rules.MaxBudgetUSD != 0.125 {
		t.Fatal("legacy toggle changed other content")
	}
	for _, tc := range []struct {
		name   string
		fields map[string]any
		code   int
	}{
		{"missing", map[string]any{}, 400},
		{"empty", map[string]any{"enabled": true, "rules_markdown": " \r\n "}, 400},
		{"null", map[string]any{"enabled": true, "rules_markdown": nil}, 400},
		{"wrong type", map[string]any{"rules_markdown": 1}, 400},
		{"mismatch", map[string]any{"enabled": false, "rules_markdown": markdown}, 400},
		{"combined scaffold", map[string]any{"scaffold_only": true, "rules_markdown": markdown}, 400},
		{"scaffold enabled true", map[string]any{"scaffold_only": true, "enabled": true}, 400},
		{"scaffold enabled false", map[string]any{"scaffold_only": true, "enabled": false}, 400},
		{"unterminated", map[string]any{"rules_markdown": "---\nenabled: true\n"}, 400},
		{"invalid YAML", map[string]any{"rules_markdown": "---\nenabled: [\n---\ntext"}, 400},
		{"unknown field", map[string]any{"rules_markdown": "---\nextra: 1\n---\ntext"}, 400},
		{"unknown JSON", map[string]any{"enabled": true, "other": true}, 400},
		{"oversize", map[string]any{"rules_markdown": strings.Repeat("a", maxDropRulesFileBytes+1)}, 413},
	} {
		t.Log(tc.name)
		put(tc.fields, tc.code)
		if raw, err := os.ReadFile(saved.RulesPath); err != nil || string(raw) != disabled {
			t.Fatalf("%s modified the original: %v", tc.name, err)
		}
	}

	// Each ampersand expands to six bytes under encoding/json.
	exact := markdown + strings.Repeat("&", maxDropRulesFileBytes-len(markdown))
	for _, chunked := range []bool{false, true} {
		got := request(http.MethodPut, endpoint, map[string]any{"agent_id": "agent", "rules_markdown": exact}, chunked, 200)
		if !got.Enabled || !got.RulesExists || *got.Markdown != exact {
			t.Fatal("failed to save a valid maximum-size document")
		}
		request(http.MethodPut, endpoint, map[string]any{"agent_id": "agent", "rules_markdown": strings.Repeat("&", maxDropRulesFileBytes+maxStorageRequestBodyBytes)}, chunked, 413)
		request(http.MethodPost, "/v1/storage/cleanup", map[string]any{"extra": strings.Repeat("a", maxStorageRequestBodyBytes)}, chunked, 413)
		if got := get(); !got.RulesExists || *got.Markdown != exact {
			t.Fatal("rejected payload changed the saved document")
		}
	}
}

func TestDropInboxWatcherActiveRequiresLiveTarget(t *testing.T) {
	w := NewWorkspaceDropWatcher(DropWatcherOptions{PollInterval: time.Hour, OnBatch: func(context.Context, DropBatchEvent) error { return nil }})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	w.Start(ctx)
	t.Cleanup(w.Stop)
	s := NewService(Dependencies{StateDirectory: t.TempDir(), HomeDirectory: t.TempDir(), DropWatcher: w})
	const route = "/v1/storage/assistant-workspaces/drop-inbox"
	check := func(method, path, body string, want bool) {
		t.Helper()
		rec := httptest.NewRecorder()
		s.HTTPHandler().ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
		var status struct {
			Active *bool `json:"watcher_active"`
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &status) != nil || status.Active == nil || *status.Active != want {
			t.Fatalf("want watcher_active=%t, got %d %.260s", want, rec.Code, rec.Body.String())
		}
	}
	check(http.MethodPut, route, `{"agent_id":"a","enabled":true}`, true)
	check(http.MethodGet, route+"?agent_id=a", "", true)
	check(http.MethodGet, route+"?agent_id=b", "", false)
	w.Unregister("a")
	check(http.MethodGet, route+"?agent_id=a", "", false)
	check(http.MethodPut, route, `{"agent_id":"a","enabled":true}`, true)
	cancel()
	check(http.MethodGet, route+"?agent_id=a", "", false)
	idle := NewWorkspaceDropWatcher(DropWatcherOptions{PollInterval: time.Hour})
	idle.Start(t.Context())
	t.Cleanup(idle.Stop)
	s = NewService(Dependencies{StateDirectory: t.TempDir(), HomeDirectory: t.TempDir(), DropWatcher: idle})
	check(http.MethodPut, route, `{"agent_id":"b","rules_markdown":"---\nenabled: true\n---\nOnly local test data."}`, false)
	check(http.MethodGet, route+"?agent_id=b", "", false)
}

func TestDropRulesRenderPreservesBudgetPrecision(t *testing.T) {
	rules := DefaultDropRules()
	rules.MaxBudgetUSD = 0.125
	got, err := ParseDropRules(RenderDropRulesMarkdown(rules))
	if err != nil || got != rules {
		t.Fatalf("render round trip: %+v, %v", got, err)
	}
}

func snapshotDirTree(t *testing.T, root string) []string {
	t.Helper()
	var entries []string
	err := filepath.WalkDir(root, func(path string, _ os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if rel != "." {
			entries = append(entries, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("WalkDir(%q): %v", root, err)
	}
	slices.Sort(entries)
	return entries
}

func TestDropInboxGetIsStrictlyReadOnlyOnFreshStateDir(t *testing.T) {
	for _, instanceID := range []string{"", "inst-readonly"} {
		t.Run("instance="+instanceID, func(t *testing.T) {
			stateDir := t.TempDir()
			homeDir := t.TempDir()
			svc := NewService(Dependencies{
				StateDirectory:                stateDir,
				HomeDirectory:                 homeDir,
				AssistantWorkspacesInstanceID: instanceID,
			})

			beforeState := snapshotDirTree(t, stateDir)
			beforeHome := snapshotDirTree(t, homeDir)

			req := httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces/drop-inbox?agent_id=agent-ro", nil)
			if instanceID != "" {
				req.Header.Set("X-Linger-Assistant-Instance-ID", instanceID)
			}
			rec := httptest.NewRecorder()
			svc.HTTPHandler().ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET status=%d body=%s", rec.Code, rec.Body.String())
			}

			afterState := snapshotDirTree(t, stateDir)
			afterHome := snapshotDirTree(t, homeDir)
			if !slices.Equal(beforeState, afterState) {
				t.Fatalf("GET mutated stateDir! before=%v after=%v", beforeState, afterState)
			}
			if !slices.Equal(beforeHome, afterHome) {
				t.Fatalf("GET mutated homeDir! before=%v after=%v", beforeHome, afterHome)
			}
		})
	}
}

func TestDropInboxGetMalformedRulesReturns400(t *testing.T) {
	svc := NewService(Dependencies{
		StateDirectory: t.TempDir(),
		HomeDirectory:  t.TempDir(),
	})
	status, err := svc.ConfigureAssistantDropInbox(context.Background(), DropInboxConfigUpdateRequest{
		AgentID:      "agent-bad-rules",
		ScaffoldOnly: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(status.RulesPath, []byte("---\nenabled: [\n---\nbroken\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	svc.HTTPHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/storage/assistant-workspaces/drop-inbox?agent_id=agent-bad-rules", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected HTTP 400 for malformed _RULES.md, got %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"invalid_drop_rules"`) {
		t.Fatalf("expected invalid_drop_rules error code, got %s", rec.Body.String())
	}
}

func TestDropWatcherRehydratesOnRestartAndResyncsOnWorkspaceMove(t *testing.T) {
	stateDir := t.TempDir()
	homeDir := t.TempDir()
	ctx := context.Background()

	// 1. Enable drop inbox for agent-move and verify active watcher.
	w1 := NewWorkspaceDropWatcher(DropWatcherOptions{
		PollInterval: time.Hour,
		OnBatch:      func(context.Context, DropBatchEvent) error { return nil },
	})
	svc1 := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		DropWatcher:    w1,
	})
	svc1.StartDropWatcher(ctx)
	t.Cleanup(svc1.StopDropWatcher)

	enabledTrue := true
	initial, err := svc1.ConfigureAssistantDropInbox(ctx, DropInboxConfigUpdateRequest{
		AgentID: "agent-move",
		Enabled: &enabledTrue,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !initial.Enabled || !initial.WatcherActive {
		t.Fatalf("expected active watcher after PUT enabled=true, got %+v", initial)
	}
	oldWorkspace := initial.WorkspacePath
	svc1.StopDropWatcher()

	// 2. Simulate daemon restart with a fresh watcher & service on the same stateDir.
	var mu sync.Mutex
	var dispatched []DropBatchEvent
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	w2 := NewWorkspaceDropWatcher(DropWatcherOptions{
		PollInterval:     time.Hour,
		OverrideDebounce: time.Second,
		Now: func() time.Time {
			mu.Lock()
			defer mu.Unlock()
			return now
		},
		OnBatch: func(_ context.Context, batch DropBatchEvent) error {
			mu.Lock()
			dispatched = append(dispatched, batch)
			mu.Unlock()
			return nil
		},
	})
	svc2 := NewService(Dependencies{
		StateDirectory: stateDir,
		HomeDirectory:  homeDir,
		DropWatcher:    w2,
	})
	svc2.StartDropWatcher(ctx)
	t.Cleanup(svc2.StopDropWatcher)

	rehydrated, err := svc2.AssistantDropInboxStatus(ctx, "agent-move")
	if err != nil {
		t.Fatal(err)
	}
	if !rehydrated.Enabled || !rehydrated.WatcherActive || rehydrated.WorkspacePath != oldWorkspace {
		t.Fatalf("expected startup rehydration for agent-move, got %+v", rehydrated)
	}

	advanceAndScan := func() {
		mu.Lock()
		now = now.Add(2 * time.Second)
		mu.Unlock()
		w2.ScanOnce(ctx)
	}

	// Verify rehydrated watcher actually dispatches drops in oldWorkspace.
	if err := os.WriteFile(filepath.Join(oldWorkspace, DropInboxDirName, "before-move.txt"), []byte("v1"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		advanceAndScan()
	}
	mu.Lock()
	if len(dispatched) != 1 || dispatched[0].WorkspaceDir != oldWorkspace {
		mu.Unlock()
		t.Fatalf("expected rehydrated dispatch from oldWorkspace, got %+v", dispatched)
	}
	mu.Unlock()

	// 3. Move agent-move to a new custom workspace that has enabled: true _RULES.md.
	newWorkspace := filepath.Join(homeDir, "custom-moved-workspace")
	newRules := DefaultDropRules()
	newRules.Enabled = true
	if _, err := EnsureDropInboxScaffold(newWorkspace, newRules); err != nil {
		t.Fatal(err)
	}
	if _, err := svc2.UpdateAssistantWorkspaceConfig(ctx, AssistantWorkspaceConfigUpdateRequest{
		AgentID:       "agent-move",
		SetCustomPath: &newWorkspace,
	}); err != nil {
		t.Fatalf("UpdateAssistantWorkspaceConfig move failed: %v", err)
	}

	// Dropping in oldWorkspace must no longer trigger; dropping in newWorkspace must trigger.
	if err := os.WriteFile(filepath.Join(oldWorkspace, DropInboxDirName, "stale-old.txt"), []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newWorkspace, DropInboxDirName, "fresh-new.txt"), []byte("fresh"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		advanceAndScan()
	}

	mu.Lock()
	defer mu.Unlock()
	if len(dispatched) != 2 {
		t.Fatalf("expected exactly 2 dispatches (1 before move + 1 from newWorkspace), got %d: %+v", len(dispatched), dispatched)
	}
	if dispatched[1].WorkspaceDir != filepath.Clean(newWorkspace) || len(dispatched[1].Files) != 1 || dispatched[1].Files[0].Name != "fresh-new.txt" {
		t.Fatalf("expected second dispatch strictly from newWorkspace/fresh-new.txt, got %+v", dispatched[1])
	}

	// 4. Move to a workspace without enabled _RULES.md -> watcher unregisters the stale target.
	disabledWorkspace := filepath.Join(homeDir, "custom-disabled-workspace")
	if _, err := svc2.UpdateAssistantWorkspaceConfig(ctx, AssistantWorkspaceConfigUpdateRequest{
		AgentID:       "agent-move",
		SetCustomPath: &disabledWorkspace,
	}); err != nil {
		t.Fatalf("UpdateAssistantWorkspaceConfig disabled move failed: %v", err)
	}
	if ids := w2.TargetIDs(); len(ids) != 0 {
		t.Fatalf("expected stale watcher unregistered after move to disabled workspace, got %v", ids)
	}
}
