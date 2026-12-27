package corebridge

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startWorkspaceTestRuntime(t *testing.T) *Runtime {
	t.Helper()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		Platform: "android",
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	return rt
}

func dispatchWorkspaceRaw(t *testing.T, rt *Runtime, typ string, payload any) (ActionResponse, json.RawMessage, error) {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		var mErr error
		rawPayload, mErr = json.Marshal(payload)
		if mErr != nil {
			t.Fatalf("marshal %s payload: %v", typ, mErr)
		}
	}
	req, _ := json.Marshal(ActionRequest{ID: typ, Type: typ, Payload: rawPayload})
	out, dErr := rt.Dispatch(req)
	var env struct {
		V       int             `json:"v"`
		ID      string          `json:"id,omitempty"`
		OK      bool            `json:"ok"`
		Rev     uint64          `json:"rev"`
		Code    string          `json:"code,omitempty"`
		Message string          `json:"message,omitempty"`
		Data    json.RawMessage `json:"data,omitempty"`
	}
	if err := json.Unmarshal(out, &env); err != nil {
		t.Fatalf("%s: unmarshal envelope: %v (%s)", typ, err, string(out))
	}
	resp := ActionResponse{
		V:       env.V,
		ID:      env.ID,
		OK:      env.OK,
		Rev:     env.Rev,
		Code:    env.Code,
		Message: env.Message,
	}
	return resp, env.Data, dErr
}

func pairCompanionRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer(true): %v", err)
	}
	t.Cleanup(srv.Close)

	rt := startWorkspaceTestRuntime(t)
	probeResp, probeData, err := dispatchWorkspaceRaw(t, rt, "pair.probePin", map[string]any{"base_url": srv.URL})
	if err != nil || !probeResp.OK {
		t.Fatalf("pair.probePin: %v (%+v)", err, probeResp)
	}
	var probe struct {
		ObservedFingerprint string `json:"observed_fingerprint"`
	}
	if err := json.Unmarshal(probeData, &probe); err != nil {
		t.Fatalf("decode probe: %v", err)
	}
	pairResp, _, err := dispatchWorkspaceRaw(t, rt, "pair.withPin", map[string]any{
		"base_url":     srv.URL,
		"pin":          srv.PairPIN,
		"confirmed_fp": probe.ObservedFingerprint,
	})
	if err != nil || !pairResp.OK {
		t.Fatalf("pair.withPin: %v (%+v)", err, pairResp)
	}
	return rt, srv
}

func TestWorkspaceActionsCompanionServer(t *testing.T) {
	t.Parallel()
	rt, _ := pairCompanionRuntime(t)

	// 1. workspace.list
	resp, rawData, err := dispatchWorkspaceRaw(t, rt, "workspace.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("workspace.list failed: %v (%+v)", err, resp)
	}
	var listDTO WorkspaceListDTO
	if err := json.Unmarshal(rawData, &listDTO); err != nil {
		t.Fatalf("decode listDTO: %v", err)
	}
	if listDTO.Demo {
		t.Fatalf("expected live companion list to have demo=false")
	}
	if len(listDTO.Workspaces) < 2 || listDTO.Workspaces[0].ID != "ws_linger_main" {
		t.Fatalf("unexpected workspaces: %+v", listDTO.Workspaces)
	}

	// 2. workspace.tree (root, subdir, search query, traversal, missing ws)
	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         "",
		"query":        "",
	})
	if err != nil || !resp.OK {
		t.Fatalf("workspace.tree root failed: %v (%+v)", err, resp)
	}
	var rootTree api.WorkspaceTreeResponse
	if err := json.Unmarshal(rawData, &rootTree); err != nil {
		t.Fatalf("decode rootTree: %v", err)
	}
	if len(rootTree.Entries) != 3 {
		t.Fatalf("expected 3 root entries, got %+v", rootTree.Entries)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         "mobile",
	})
	if err != nil || !resp.OK {
		t.Fatalf("workspace.tree mobile failed: %v (%+v)", err, resp)
	}
	var subTree api.WorkspaceTreeResponse
	if err := json.Unmarshal(rawData, &subTree); err != nil {
		t.Fatalf("decode subTree: %v", err)
	}
	if subTree.Path != "mobile" || len(subTree.Entries) != 1 || subTree.Entries[0].Name != "main.go" {
		t.Fatalf("unexpected mobile tree: %+v", subTree)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         "",
		"query":        "readme",
	})
	if err != nil || !resp.OK {
		t.Fatalf("workspace.tree query failed: %v (%+v)", err, resp)
	}
	var queryTree api.WorkspaceTreeResponse
	if err := json.Unmarshal(rawData, &queryTree); err != nil {
		t.Fatalf("decode queryTree: %v", err)
	}
	if len(queryTree.Entries) != 1 || queryTree.Entries[0].Name != "README.md" {
		t.Fatalf("expected README.md query hit, got %+v", queryTree.Entries)
	}

	resp, _, err = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         "../secrets",
	})
	if err == nil || resp.OK || resp.Code != "INVALID_PATH" {
		t.Fatalf("expected INVALID_PATH for traversal, got err=%v resp=%+v", err, resp)
	}

	// 3. workspace.file (text file, nested file, sensitive blocked, validation)
	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         "mobile/main.go",
	})
	if err != nil || !resp.OK {
		t.Fatalf("workspace.file failed: %v (%+v)", err, resp)
	}
	var fileRes api.WorkspaceFileResponse
	if err := json.Unmarshal(rawData, &fileRes); err != nil {
		t.Fatalf("decode fileRes: %v", err)
	}
	if fileRes.Language != "go" || !strings.Contains(fileRes.Content, "package main") {
		t.Fatalf("unexpected fileRes: %+v", fileRes)
	}

	resp, _, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         ".env",
	})
	if err == nil || resp.OK || resp.Code != "SENSITIVE_FILE_BLOCKED" {
		t.Fatalf("expected SENSITIVE_FILE_BLOCKED for .env, got err=%v resp=%+v", err, resp)
	}

	resp, _, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_linger_main",
		"path":         "   ",
	})
	if err == nil || resp.OK || resp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for blank path, got err=%v resp=%+v", err, resp)
	}

	// 4. workspace.git (overview, per-file staged diff, sensitive diff blocked)
	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
		"workspace_id": "ws_linger_main",
		"diff_path":    "",
		"staged":       false,
	})
	if err != nil || !resp.OK {
		t.Fatalf("workspace.git overview failed: %v (%+v)", err, resp)
	}
	var gitRes api.WorkspaceGitResponse
	if err := json.Unmarshal(rawData, &gitRes); err != nil {
		t.Fatalf("decode gitRes: %v", err)
	}
	if !gitRes.IsGit || gitRes.Branch != "feat/mobile-vnext" || len(gitRes.Files) != 2 || len(gitRes.Commits) < 2 {
		t.Fatalf("unexpected gitRes: %+v", gitRes)
	}
	if !strings.Contains(gitRes.Diff, "@@") {
		t.Fatalf("expected unified diff hunks, got %q", gitRes.Diff)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
		"workspace_id": "ws_linger_main",
		"diff_path":    "README.md",
		"staged":       true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("workspace.git staged file diff failed: %v (%+v)", err, resp)
	}
	var stagedDiff api.WorkspaceGitResponse
	if err := json.Unmarshal(rawData, &stagedDiff); err != nil {
		t.Fatalf("decode stagedDiff: %v", err)
	}
	if stagedDiff.DiffPath != "README.md" || !stagedDiff.Staged {
		t.Fatalf("expected diff_path=README.md staged=true, got %+v", stagedDiff)
	}

	resp, _, err = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
		"workspace_id": "ws_linger_main",
		"diff_path":    ".env",
		"staged":       false,
	})
	if err == nil || resp.OK || resp.Code != "SENSITIVE_FILE_BLOCKED" {
		t.Fatalf("expected SENSITIVE_FILE_BLOCKED for .env diff, got err=%v resp=%+v", err, resp)
	}
}

func TestWorkspaceActionsUnavailableOnDirectTeamHubAndDisconnected(t *testing.T) {
	t.Parallel()
	// Disconnected runtime -> NOT_CONNECTED
	disconnected := startWorkspaceTestRuntime(t)
	for _, tc := range []struct {
		typ     string
		payload any
	}{
		{"workspace.list", nil},
		{"workspace.tree", map[string]any{"workspace_id": "ws_1"}},
		{"workspace.file", map[string]any{"workspace_id": "ws_1", "path": "README.md"}},
		{"workspace.git", map[string]any{"workspace_id": "ws_1"}},
	} {
		resp, _, err := dispatchWorkspaceRaw(t, disconnected, tc.typ, tc.payload)
		if err == nil || resp.OK || resp.Code != "NOT_CONNECTED" {
			t.Fatalf("disconnected %s: expected NOT_CONNECTED, got err=%v resp=%+v", tc.typ, err, resp)
		}
	}

	// Direct TeamHub host (non-Companion) -> COMPANION_REQUIRED
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer(false): %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	rt := startWorkspaceTestRuntime(t)
	loginResp, _, err := dispatchWorkspaceRaw(t, rt, "auth.loginDirect", map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	if err != nil || !loginResp.OK {
		t.Fatalf("auth.loginDirect failed: %v (%+v)", err, loginResp)
	}

	for _, tc := range []struct {
		typ     string
		payload any
	}{
		{"workspace.list", nil},
		{"workspace.tree", map[string]any{"workspace_id": "ws_1"}},
		{"workspace.file", map[string]any{"workspace_id": "ws_1", "path": "README.md"}},
		{"workspace.git", map[string]any{"workspace_id": "ws_1"}},
	} {
		resp, _, err := dispatchWorkspaceRaw(t, rt, tc.typ, tc.payload)
		if err == nil || resp.OK || resp.Code != "COMPANION_REQUIRED" {
			t.Fatalf("direct host %s: expected COMPANION_REQUIRED, got err=%v resp=%+v", tc.typ, err, resp)
		}
	}
}

func TestWorkspaceActionsDemoModeAndConcurrency(t *testing.T) {
	t.Parallel()
	rt := startWorkspaceTestRuntime(t)
	resp, _, err := dispatchWorkspaceRaw(t, rt, "demo.enable", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo.enable failed: %v (%+v)", err, resp)
	}

	// 1. workspace.list returns demo workspaces
	resp, rawData, err := dispatchWorkspaceRaw(t, rt, "workspace.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.list failed: %v (%+v)", err, resp)
	}
	var listDTO WorkspaceListDTO
	if err := json.Unmarshal(rawData, &listDTO); err != nil {
		t.Fatalf("decode demo list: %v", err)
	}
	if !listDTO.Demo || len(listDTO.Workspaces) < 3 {
		t.Fatalf("expected >= 3 demo workspaces with demo=true, got %+v", listDTO)
	}

	// 2. workspace.tree supports nested navigation + recursive query filter
	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
		"workspace_id": "ws_demo_linger",
		"path":         "mobile/corebridge",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.tree subdir failed: %v (%+v)", err, resp)
	}
	var subTree api.WorkspaceTreeResponse
	if err := json.Unmarshal(rawData, &subTree); err != nil {
		t.Fatalf("decode subTree: %v", err)
	}
	if subTree.ParentPath != "mobile" || len(subTree.Entries) != 1 || subTree.Entries[0].Name != "workspace_actions.go" {
		t.Fatalf("unexpected demo subTree: %+v", subTree)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
		"workspace_id": "ws_demo_linger",
		"path":         "",
		"query":        "WorkspaceScreen",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.tree search failed: %v (%+v)", err, resp)
	}
	var searchTree api.WorkspaceTreeResponse
	if err := json.Unmarshal(rawData, &searchTree); err != nil {
		t.Fatalf("decode searchTree: %v", err)
	}
	if len(searchTree.Entries) != 1 || searchTree.Entries[0].Path != "mobile/android/WorkspaceScreen.kt" {
		t.Fatalf("expected recursive demo search match, got %+v", searchTree.Entries)
	}

	// 3. workspace.file supports markdown, binary, truncated, and sensitive block
	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_demo_linger",
		"path":         "docs/architecture.md",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.file markdown failed: %v (%+v)", err, resp)
	}
	var mdFile api.WorkspaceFileResponse
	if err := json.Unmarshal(rawData, &mdFile); err != nil {
		t.Fatalf("decode mdFile: %v", err)
	}
	if mdFile.Language != "markdown" || mdFile.IsBinary || !strings.Contains(mdFile.Content, "# Hybrid v2") {
		t.Fatalf("unexpected mdFile: %+v", mdFile)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_demo_linger",
		"path":         "docs/preview-diagram.png",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.file binary failed: %v (%+v)", err, resp)
	}
	var binFile api.WorkspaceFileResponse
	if err := json.Unmarshal(rawData, &binFile); err != nil {
		t.Fatalf("decode binFile: %v", err)
	}
	if !binFile.IsBinary || binFile.SizeBytes <= 0 {
		t.Fatalf("expected binary file metadata, got %+v", binFile)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_demo_linger",
		"path":         "mobile/build-trace.log",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.file truncated failed: %v (%+v)", err, resp)
	}
	var truncFile api.WorkspaceFileResponse
	if err := json.Unmarshal(rawData, &truncFile); err != nil {
		t.Fatalf("decode truncFile: %v", err)
	}
	if !truncFile.Truncated {
		t.Fatalf("expected truncated=true on build-trace.log, got %+v", truncFile)
	}

	resp, _, err = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
		"workspace_id": "ws_demo_linger",
		"path":         ".env",
	})
	if err == nil || resp.OK || resp.Code != "SENSITIVE_FILE_BLOCKED" {
		t.Fatalf("expected demo .env blocked, got err=%v resp=%+v", err, resp)
	}

	// 4. workspace.git supports working vs staged diffs, commits, clean repo, and non-git repo
	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
		"workspace_id": "ws_demo_linger",
		"diff_path":    "mobile/corebridge/workspace_actions.go",
		"staged":       false,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.git working diff failed: %v (%+v)", err, resp)
	}
	var workingGit api.WorkspaceGitResponse
	if err := json.Unmarshal(rawData, &workingGit); err != nil {
		t.Fatalf("decode workingGit: %v", err)
	}
	if !workingGit.IsGit || len(workingGit.Files) < 4 || len(workingGit.Commits) < 4 || !strings.Contains(workingGit.Diff, "+	case \"workspace.tree\":") {
		t.Fatalf("unexpected workingGit: %+v", workingGit)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
		"workspace_id": "ws_demo_linger",
		"diff_path":    "mobile/android/WorkspaceScreen.kt",
		"staged":       true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo workspace.git staged diff failed: %v (%+v)", err, resp)
	}
	var stagedGit api.WorkspaceGitResponse
	if err := json.Unmarshal(rawData, &stagedGit); err != nil {
		t.Fatalf("decode stagedGit: %v", err)
	}
	if !stagedGit.Staged || !strings.Contains(stagedGit.Diff, "+fun WorkspaceHeaderTitle") {
		t.Fatalf("unexpected stagedGit: %+v", stagedGit)
	}

	resp, rawData, err = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
		"workspace_id": "ws_demo_notes",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo non-git workspace.git failed: %v (%+v)", err, resp)
	}
	var nonGit api.WorkspaceGitResponse
	if err := json.Unmarshal(rawData, &nonGit); err != nil {
		t.Fatalf("decode nonGit: %v", err)
	}
	if nonGit.IsGit || len(nonGit.Files) != 0 || len(nonGit.Commits) != 0 {
		t.Fatalf("expected non-git workspace empty git response, got %+v", nonGit)
	}

	// 5. Concurrent race test across all 4 actions
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, _, _ = dispatchWorkspaceRaw(t, rt, "workspace.list", nil)
			_, _, _ = dispatchWorkspaceRaw(t, rt, "workspace.tree", map[string]any{
				"workspace_id": "ws_demo_linger",
				"path":         "mobile",
				"query":        "",
			})
			_, _, _ = dispatchWorkspaceRaw(t, rt, "workspace.file", map[string]any{
				"workspace_id": "ws_demo_linger",
				"path":         "README.md",
			})
			_, _, _ = dispatchWorkspaceRaw(t, rt, "workspace.git", map[string]any{
				"workspace_id": "ws_demo_linger",
				"staged":       idx%2 == 0,
			})
		}(i)
	}
	wg.Wait()
}

func TestClassifyWorkspaceAPIError(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		err       error
		checkUnav bool
		wantCode  string
	}{
		{
			name:      "list 404 maps to WORKSPACE_UNAVAILABLE",
			err:       &api.APIError{StatusCode: http.StatusNotFound, Code: "NOT_FOUND", Message: "missing"},
			checkUnav: true,
			wantCode:  "WORKSPACE_UNAVAILABLE",
		},
		{
			name:      "list 501 maps to WORKSPACE_UNAVAILABLE",
			err:       &api.APIError{StatusCode: http.StatusNotImplemented, Message: "unsupported"},
			checkUnav: true,
			wantCode:  "WORKSPACE_UNAVAILABLE",
		},
		{
			name:      "file 403 sensitive maps to SENSITIVE_FILE_BLOCKED",
			err:       &api.APIError{StatusCode: http.StatusForbidden, Code: "SENSITIVE_FILE_BLOCKED", Message: "blocked"},
			checkUnav: false,
			wantCode:  "SENSITIVE_FILE_BLOCKED",
		},
		{
			name:      "file 404 keeps NOT_FOUND",
			err:       &api.APIError{StatusCode: http.StatusNotFound, Message: "not found"},
			checkUnav: false,
			wantCode:  "NOT_FOUND",
		},
		{
			name:      "tree 400 maps to INVALID_PATH",
			err:       &api.APIError{StatusCode: http.StatusBadRequest, Code: "INVALID_PATH", Message: "bad path"},
			checkUnav: false,
			wantCode:  "INVALID_PATH",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotCode, gotErr := classifyWorkspaceAPIError(tc.err, tc.checkUnav)
			if gotCode != tc.wantCode {
				t.Fatalf("got code %q, want %q (err=%v)", gotCode, tc.wantCode, gotErr)
			}
			if gotErr == nil {
				t.Fatalf("expected non-nil error")
			}
		})
	}
}
