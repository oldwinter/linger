package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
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
