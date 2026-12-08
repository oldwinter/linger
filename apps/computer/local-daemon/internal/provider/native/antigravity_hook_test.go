package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityHookEndpointWritesHooksConfigAndRoutesBySession(t *testing.T) {
	if AntigravityHookTimeout != 15*time.Second {
		t.Fatalf("AntigravityHookTimeout = %v, want 15s", AntigravityHookTimeout)
	}
	ep, err := newAntigravityHookEndpoint("/opt/linger/daemon's-bin", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	hooksPath := filepath.Join(ep.Dir(), ".agents", "hooks.json")
	raw, err := os.ReadFile(hooksPath)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]map[string][]map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("hooks.json is invalid JSON: %v", err)
	}
	entry := doc["linger-steer"]
	if len(entry["PreInvocation"]) != 1 || len(entry["Stop"]) != 1 {
		t.Fatalf("unexpected hooks.json structure: %s", raw)
	}
	if len(entry["PreToolUse"]) != 1 {
		t.Fatalf("unexpected PreToolUse structure: %s", raw)
	}
	if entry["PreToolUse"][0]["matcher"] != "run_command" {
		t.Fatalf("unexpected PreToolUse matcher: %v", entry["PreToolUse"][0])
	}
	nestedPreToolUse, _ := entry["PreToolUse"][0]["hooks"].([]any)
	if len(nestedPreToolUse) != 1 {
		t.Fatalf("unexpected PreToolUse hooks: %v", entry["PreToolUse"][0])
	}
	preToolUseCmd, _ := nestedPreToolUse[0].(map[string]any)["command"].(string)
	if !strings.Contains(preToolUseCmd, ep.URL()+"?event=PreToolUse") {
		t.Fatalf("PreToolUse hook command=%q missing ?event=PreToolUse", preToolUseCmd)
	}
	cmd, _ := entry["PreInvocation"][0]["command"].(string)
	if !strings.Contains(cmd, "antigravity-hook") || !strings.Contains(cmd, ep.URL()) || strings.Contains(cmd, "?event=PreToolUse") {
		t.Fatalf("hook command=%q unexpected for PreInvocation URL %q", cmd, ep.URL())
	}

	// Unregistered sessions fail open with {} for PreInvocation and fail closed with {"decision":"deny"} for PreToolUse.
	var out, errBuf bytes.Buffer
	code := AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"unknown","invocationNum":1}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("unregistered PreInvocation code=%d out=%q", code, out.String())
	}
	assertPreToolUseDenied := func(label string, gotCode int, rawOut string) {
		t.Helper()
		var resp AntigravityHookResponse
		if gotCode != 0 || json.Unmarshal([]byte(rawOut), &resp) != nil || resp.Decision != "deny" {
			t.Fatalf("%s: code=%d out=%q, want fail-closed decision=deny", label, gotCode, rawOut)
		}
	}
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"unknown","toolCall":{"name":"run_command"}}`), &out, &errBuf, ep.URL()+"?event=PreToolUse")
	assertPreToolUseDenied("unregistered PreToolUse", code, out.String())
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse"}`), &out, &errBuf, ep.URL()+"?event=PreToolUse")
	assertPreToolUseDenied("missing conversationId PreToolUse", code, out.String())

	// Registered session receives the event and returns injectSteps; empty PreToolUse decision fails closed to deny, while explicit allow succeeds.
	var seenReq AntigravityHookRequest
	returnEmpty := true
	unreg := ep.Register("sess-1", func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
		seenReq = req
		if req.HookEventName == "PreInvocation" {
			return AntigravityHookResponse{
				InjectSteps: []AntigravityInjectStep{{UserMessage: "change direction"}},
			}
		}
		if returnEmpty {
			return AntigravityHookResponse{}
		}
		return AntigravityHookResponse{Decision: "allow"}
	})
	defer unreg()

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"sess-1","invocationNum":2}`), &out, &errBuf, ep.URL())
	if code != 0 {
		t.Fatalf("registered hook exit code=%d", code)
	}
	if seenReq.ConversationID != "sess-1" || seenReq.InvocationNum != 2 || seenReq.HookEventName != "PreInvocation" {
		t.Fatalf("seenReq=%+v", seenReq)
	}
	var resp AntigravityHookResponse
	if err := json.Unmarshal(out.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response %q: %v", out.String(), err)
	}
	if len(resp.InjectSteps) != 1 || resp.InjectSteps[0].UserMessage != "change direction" {
		t.Fatalf("resp=%+v", resp)
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`), &out, &errBuf, ep.URL()+"?event=PreToolUse")
	assertPreToolUseDenied("empty PreToolUse handler response", code, out.String())

	returnEmpty = false
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`), &out, &errBuf, ep.URL()+"?event=PreToolUse")
	if code != 0 || strings.TrimSpace(out.String()) != `{"decision":"allow"}` {
		t.Fatalf("explicit allow PreToolUse failed: code=%d out=%q", code, out.String())
	}

	// After unregistering, Stop fails open with {} and PreToolUse fails closed with deny.
	unreg()
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"Stop","conversationId":"sess-1","fullyIdle":false}`), &out, &errBuf, ep.URL())
	if code != 0 || strings.TrimSpace(out.String()) != "{}" {
		t.Fatalf("after unregister code=%d out=%q", code, out.String())
	}
	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`), &out, &errBuf, ep.URL()+"?event=PreToolUse")
	assertPreToolUseDenied("after unregister PreToolUse", code, out.String())
}

func TestAntigravityRunHookPreToolUseFailsClosedAndSupportsDenyTools(t *testing.T) {
	assertDenied := func(t *testing.T, label string, code int, rawOut string) {
		t.Helper()
		var resp AntigravityHookResponse
		if code != 0 || json.Unmarshal([]byte(rawOut), &resp) != nil || resp.Decision != "deny" {
			t.Fatalf("%s: code=%d out=%q, want fail-closed decision=deny", label, code, rawOut)
		}
	}

	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	url := ep.URL()
	_ = ep.Close()

	var out, errBuf bytes.Buffer
	code := AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreInvocation","conversationId":"sess-1"}`), &out, &errBuf, url)
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("unreachable PreInvocation hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1"}`), &out, &errBuf, url)
	assertDenied(t, "unreachable PreToolUse hook", code, out.String())

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse"}`), &out, &errBuf, "https://example.com/not-loopback")
	assertDenied(t, "non-loopback PreToolUse hook", code, out.String())

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{}`), &out, &errBuf, "http://127.0.0.1:1/bad")
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("closed port non-PreToolUse hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{}`), &out, &errBuf, "https://example.com/not-loopback")
	if code != 0 || out.String() != "{}\n" {
		t.Fatalf("non-loopback non-PreToolUse hook code=%d out=%q", code, out.String())
	}

	out.Reset()
	code = AntigravityRunHook(strings.NewReader(`{"hookEventName":"PreToolUse","toolCall":{"name":"run_command"}}`), &out, &errBuf, antigravityHookDenyToolsArg)
	var denyResp AntigravityHookResponse
	if code != 0 || json.Unmarshal(out.Bytes(), &denyResp) != nil || denyResp.Decision != "deny" || denyResp.Reason == "" {
		t.Fatalf("deny-tools hook code=%d out=%q", code, out.String())
	}

	// --deny-tools-allow-finish allows only the structured-output `finish` tool
	// and fails closed on every other tool or malformed input.
	for _, tc := range []struct {
		name         string
		stdin        string
		wantDecision string
	}{
		{name: "allow_finish", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"finish"}}`, wantDecision: "allow"},
		{name: "allow_finish_case", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":" FINISH "}}`, wantDecision: "allow"},
		{name: "deny_run_command", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"run_command"}}`, wantDecision: "deny"},
		{name: "deny_read_file", stdin: `{"hookEventName":"PreToolUse","toolCall":{"name":"read_file"}}`, wantDecision: "deny"},
		{name: "deny_missing_tool", stdin: `{"hookEventName":"PreToolUse"}`, wantDecision: "deny"},
		{name: "deny_invalid_json", stdin: `{not-json`, wantDecision: "deny"},
		{name: "deny_oversized", stdin: strings.Repeat("x", maxAntigravityHookBytes+16), wantDecision: "deny"},
	} {
		t.Run("deny_tools_allow_finish_"+tc.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			gotCode := AntigravityRunHook(strings.NewReader(tc.stdin), &stdout, &stderr, antigravityHookDenyToolsAllowFinishArg)
			var resp AntigravityHookResponse
			if gotCode != 0 || json.Unmarshal(stdout.Bytes(), &resp) != nil || resp.Decision != tc.wantDecision {
				t.Fatalf("code=%d out=%q, want decision=%q", gotCode, stdout.String(), tc.wantDecision)
			}
		})
	}

	// PreToolUse URL fails closed with {"decision":"deny"} on oversized payload, malformed JSON, HTTP 500, and timeout.
	liveEP, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = liveEP.Close() })
	preToolUseURL := liveEP.URL() + "?event=PreToolUse"
	oversized := strings.Repeat("x", maxAntigravityHookBytes+16)

	for name, body := range map[string]string{
		"oversized":    oversized,
		"invalid_json": "{not-json",
	} {
		t.Run("run_hook_pretooluse_"+name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := AntigravityRunHook(strings.NewReader(body), &stdout, &stderr, preToolUseURL)
			assertDenied(t, "run_hook PreToolUse "+name, code, stdout.String())
		})
		t.Run("endpoint_serve_pretooluse_"+name, func(t *testing.T) {
			resp, postErr := http.Post(preToolUseURL, "application/json", strings.NewReader(body))
			if postErr != nil {
				t.Fatal(postErr)
			}
			defer resp.Body.Close()
			respBody, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("serve PreToolUse %s status=%d body=%q", name, resp.StatusCode, string(respBody))
			}
			assertDenied(t, "serve PreToolUse "+name, 0, string(respBody))
		})
	}

	t.Run("run_hook_pretooluse_http_500", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"decision":"allow"}`)
		}))
		defer srv.Close()
		var stdout, stderr bytes.Buffer
		code := AntigravityRunHook(
			strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`),
			&stdout, &stderr, srv.URL+"?event=PreToolUse",
		)
		assertDenied(t, "HTTP 500 PreToolUse", code, stdout.String())
	})

	t.Run("run_hook_pretooluse_timeout", func(t *testing.T) {
		prevTimeout := antigravityHookClientTimeout
		antigravityHookClientTimeout = 50 * time.Millisecond
		t.Cleanup(func() { antigravityHookClientTimeout = prevTimeout })

		unblock := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-unblock:
			case <-r.Context().Done():
			}
			_, _ = io.WriteString(w, `{"decision":"allow"}`)
		}))
		defer func() {
			close(unblock)
			srv.Close()
		}()

		var stdout, stderr bytes.Buffer
		code := AntigravityRunHook(
			strings.NewReader(`{"hookEventName":"PreToolUse","conversationId":"sess-1","toolCall":{"name":"run_command"}}`),
			&stdout, &stderr, srv.URL+"?event=PreToolUse",
		)
		assertDenied(t, "timeout PreToolUse", code, stdout.String())
	})
}

func TestAntigravitySharedHookEndpointCloseCleansTempDir(t *testing.T) {
	t.Cleanup(func() { _ = CloseAntigravitySharedHookEndpoint() })

	ep1, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatal(err)
	}
	dir1 := ep1.Dir()
	if _, err := os.Stat(filepath.Join(dir1, ".agents", "hooks.json")); err != nil {
		t.Fatalf("expected hooks.json in %q: %v", dir1, err)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("CloseAntigravitySharedHookEndpoint error: %v", err)
	}
	if _, err := os.Stat(dir1); !os.IsNotExist(err) {
		t.Fatalf("expected temp dir %q removed after close, stat err=%v", dir1, err)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("idempotent close error: %v", err)
	}

	ep2, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatalf("re-init error: %v", err)
	}
	if ep2.Dir() == dir1 {
		t.Fatalf("expected fresh temp dir after close, got %q again", dir1)
	}
}

func TestAntigravityHookEndpointCanonicalizesDir(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	resolved, err := filepath.EvalSymlinks(ep.Dir())
	if err != nil {
		t.Fatalf("EvalSymlinks(%q): %v", ep.Dir(), err)
	}
	if ep.Dir() != resolved {
		t.Fatalf("ep.Dir()=%q, want canonical symlink-resolved path %q", ep.Dir(), resolved)
	}
}

func TestAntigravityHookCommandForOS(t *testing.T) {
	const endpointURL = "http://127.0.0.1:54321/antigravity-hook/0123456789abcdef"

	winStandard := antigravityHookCommandForOS("windows", `C:\Program Files\Linger\linger-computer-daemon.exe`, endpointURL)
	wantWinStandard := `"C:\Program Files\Linger\linger-computer-daemon.exe" antigravity-hook ` + endpointURL
	if winStandard != wantWinStandard {
		t.Fatalf("windows standard command=%q, want %q", winStandard, wantWinStandard)
	}
	if strings.HasPrefix(winStandard, `"`) && strings.HasSuffix(winStandard, `"`) && strings.Count(winStandard, `"`) > 2 {
		t.Fatalf("windows standard command would have quotes stripped by cmd /c: %q", winStandard)
	}

	for _, specialExe := range []string{
		`C:\Program Files (x86)\Linger\linger-computer-daemon.exe`,
		`C:\Users\A&B\linger-computer-daemon.exe`,
	} {
		got := antigravityHookCommandForOS("windows", specialExe, endpointURL)
		want := `""` + specialExe + `" antigravity-hook "` + endpointURL + `""`
		if got != want {
			t.Fatalf("windows special exe (%q) command=%q, want %q", specialExe, got, want)
		}
	}

	posix := antigravityHookCommandForOS("darwin", "/opt/linger/daemon's-bin", endpointURL)
	wantPosix := `'/opt/linger/daemon'\''s-bin' antigravity-hook '` + endpointURL + `'`
	if posix != wantPosix {
		t.Fatalf("posix command=%q, want %q", posix, wantPosix)
	}
}

func TestAntigravityHookEndpointUsesOperationTempBaseAndCleansUp(t *testing.T) {
	opTempBase := filepath.Join(t.TempDir(), "daemon-state", "operation-tmp")
	ep, err := newAntigravityHookEndpoint("/bin/daemon", opTempBase)
	if err != nil {
		t.Fatal(err)
	}
	expectedBase := opTempBase
	if resolved, err := filepath.EvalSymlinks(opTempBase); err == nil && resolved != "" {
		expectedBase = resolved
	}
	hookDir := ep.Dir()
	opTempDir := filepath.Dir(hookDir)
	if !strings.HasPrefix(opTempDir, expectedBase+string(os.PathSeparator)) {
		_ = ep.Close()
		t.Fatalf("hook endpoint dir %q is not under operation-tmp base %q", hookDir, expectedBase)
	}
	if err := privatefs.CheckPath(hookDir, "directory", true); err != nil {
		_ = ep.Close()
		t.Fatalf("hookDir not private: %v", err)
	}
	if err := privatefs.CheckPath(filepath.Join(hookDir, ".agents", "hooks.json"), "file", true); err != nil {
		_ = ep.Close()
		t.Fatalf("hooks.json not private: %v", err)
	}
	if removed, _, err := localworkspace.PruneOperationTemps(opTempBase, nil); err != nil || removed != 0 {
		_ = ep.Close()
		t.Fatalf("prune removed active hook endpoint dir: removed=%d err=%v", removed, err)
	}
	if err := ep.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if _, err := os.Stat(opTempDir); !os.IsNotExist(err) {
		t.Fatalf("hook operation temp dir survived Close: %v", err)
	}

	// Shared singleton respects ConfigureAntigravityHookTempBase.
	t.Cleanup(func() {
		_ = CloseAntigravitySharedHookEndpoint()
		ConfigureAntigravityHookTempBase("")
	})
	_ = CloseAntigravitySharedHookEndpoint()
	ConfigureAntigravityHookTempBase(opTempBase)
	shared, err := AntigravitySharedHookEndpoint()
	if err != nil {
		t.Fatalf("AntigravitySharedHookEndpoint: %v", err)
	}
	sharedOpDir := filepath.Dir(shared.Dir())
	if !strings.HasPrefix(sharedOpDir, expectedBase+string(os.PathSeparator)) {
		t.Fatalf("shared hook dir %q is not under configured base %q", shared.Dir(), expectedBase)
	}
	if err := CloseAntigravitySharedHookEndpoint(); err != nil {
		t.Fatalf("CloseAntigravitySharedHookEndpoint: %v", err)
	}
	if _, err := os.Stat(sharedOpDir); !os.IsNotExist(err) {
		t.Fatalf("shared hook dir survived close: %v", err)
	}
}

func TestAntigravityHookEndpointCloseJoinsRemoveRootError(t *testing.T) {
	sentinel := os.ErrPermission
	ep := &AntigravityHookEndpoint{
		dir:        t.TempDir(),
		removeRoot: func() error { return sentinel },
	}
	if err := ep.Close(); !errors.Is(err, sentinel) {
		t.Fatalf("Close() = %v, want joined %v", err, sentinel)
	}
}

func TestAntigravityHooksDocumentIncludesPreToolUseOnAllPlatformsAndWildcardForSweep(t *testing.T) {
	exe := `C:\Program Files (x86)\Linger\linger-computer-daemon.exe`

	for _, tc := range []struct {
		goos    string
		exe     string
		matcher string
		want    string
	}{
		{goos: "windows", exe: exe, matcher: "", want: "run_command"},
		{goos: "windows", exe: exe, matcher: "*", want: "*"},
		{goos: "darwin", exe: "/opt/linger/daemon", matcher: "", want: "run_command"},
		{goos: "darwin", exe: "/opt/linger/daemon", matcher: "*", want: "*"},
		{goos: "linux", exe: "/opt/linger/daemon", matcher: "", want: "run_command"},
		{goos: "linux", exe: "/opt/linger/daemon", matcher: "*", want: "*"},
	} {
		doc := antigravityHooksDocumentForMatcher(tc.goos, tc.exe, "http://127.0.0.1:12345/hook", tc.matcher)
		group := doc["linger-steer"].(map[string]any)
		if _, ok := group["PreInvocation"]; !ok {
			t.Fatalf("%s missing PreInvocation", tc.goos)
		}
		if _, ok := group["Stop"]; !ok {
			t.Fatalf("%s missing Stop", tc.goos)
		}
		preToolUse, ok := group["PreToolUse"].([]any)
		if !ok || len(preToolUse) != 1 {
			t.Fatalf("%s hooks document missing PreToolUse: %v", tc.goos, group)
		}
		entry := preToolUse[0].(map[string]any)
		if entry["matcher"] != tc.want {
			t.Fatalf("%s matcher = %v, want %q", tc.goos, entry["matcher"], tc.want)
		}
		nested := entry["hooks"].([]any)
		cmd, _ := nested[0].(map[string]any)["command"].(string)
		if !strings.Contains(cmd, "http://127.0.0.1:12345/hook?event=PreToolUse") {
			t.Fatalf("%s PreToolUse command = %q", tc.goos, cmd)
		}
	}

	// Read-only sweep shared endpoint writes matcher="*" and is sealed read-only.
	t.Cleanup(func() { _ = CloseAntigravitySharedHookEndpoint() })
	roEP, err := AntigravityReadOnlySweepHookEndpoint()
	if err != nil {
		t.Fatalf("AntigravityReadOnlySweepHookEndpoint: %v", err)
	}
	hooksPath := filepath.Join(roEP.Dir(), ".agents", "hooks.json")
	raw, err := os.ReadFile(hooksPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"matcher": "*"`) {
		t.Fatalf("read-only sweep hooks.json missing wildcard matcher: %s", raw)
	}
	// Sealed hooks.json must reject direct writes (both Unix 0400 and Windows read-only DACL).
	if writeErr := os.WriteFile(hooksPath, []byte(`{}`), 0o600); writeErr == nil {
		t.Fatalf("expected sealed hooks.json %q to reject writes", hooksPath)
	}
}

func TestAntigravityHookEndpointMatchesChildConversationsAndSuppressesDuplicateUnmatched(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	var logBuf bytes.Buffer
	var logMu sync.Mutex
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&lockedTestWriter{mu: &logMu, buf: &logBuf}, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	root := t.TempDir()
	storeRoot := filepath.Join(root, "runtime-home", "gemini", "antigravity-cli")
	if err := os.MkdirAll(storeRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	workspaceA := filepath.Join(root, "ws-a")
	workspaceB := filepath.Join(root, "ws-b")
	for _, dir := range []string{workspaceA, workspaceB} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	var parentEvents, childEvents []string
	var evMu sync.Mutex
	unregParent := ep.RegisterWithScope(
		"Parent-Sess-1",
		func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
			evMu.Lock()
			parentEvents = append(parentEvents, req.HookEventName+":"+req.ConversationID)
			evMu.Unlock()
			if req.HookEventName == "PreToolUse" {
				return AntigravityHookResponse{Decision: "allow"}
			}
			if req.HookEventName == "PreInvocation" {
				return AntigravityHookResponse{InjectSteps: []AntigravityInjectStep{{UserMessage: "parent-steer"}}}
			}
			return AntigravityHookResponse{Decision: "continue", Reason: "parent-stop-hook"}
		},
		antigravityHookScope{
			isolatedStoreRoot: storeRoot,
			workspaceDir:      workspaceA,
			childHandler: func(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
				evMu.Lock()
				childEvents = append(childEvents, req.HookEventName+":"+req.ConversationID)
				evMu.Unlock()
				if req.HookEventName == "PreToolUse" {
					if req.ToolCall != nil && req.ToolCall.Args["CommandLine"] == "blocked" {
						return AntigravityHookResponse{Decision: "deny", Reason: "policy blocked"}
					}
					return AntigravityHookResponse{Decision: "allow"}
				}
				return AntigravityHookResponse{}
			},
		},
	)
	defer unregParent()

	runHook := func(payload map[string]any, isPreToolUse bool) AntigravityHookResponse {
		t.Helper()
		raw, marshalErr := json.Marshal(payload)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		target := ep.URL()
		if isPreToolUse {
			target += "?event=PreToolUse"
		}
		var out, errBuf bytes.Buffer
		if code := AntigravityRunHook(bytes.NewReader(raw), &out, &errBuf, target); code != 0 {
			t.Fatalf("AntigravityRunHook code=%d out=%q", code, out.String())
		}
		var resp AntigravityHookResponse
		if unmarshalErr := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); unmarshalErr != nil {
			t.Fatalf("invalid JSON response %q: %v", out.String(), unmarshalErr)
		}
		return resp
	}

	// 1. Direct parent match normalizes UUID casing and delivers steer/StopHook.
	resp := runHook(map[string]any{"hookEventName": "PreInvocation", "conversationId": "parent-sess-1"}, false)
	if len(resp.InjectSteps) != 1 || resp.InjectSteps[0].UserMessage != "parent-steer" {
		t.Fatalf("parent PreInvocation resp=%+v", resp)
	}

	// 2. Child conversation matched via isolated storeRoot (even before transcript file exists on disk).
	childTranscript := filepath.Join(storeRoot, "brain", "child-store-1", ".system_generated", "logs", "transcript.jsonl")
	resp = runHook(map[string]any{
		"hookEventName":  "PreInvocation",
		"conversationId": "child-store-1",
		"transcriptPath": childTranscript,
	}, false)
	if len(resp.InjectSteps) != 0 {
		t.Fatalf("child PreInvocation must not receive parent steers: %+v", resp)
	}
	// Cached child binding routes subsequent PreToolUse (enforcing policy) and Stop without consuming parent StopHook.
	resp = runHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "child-store-1",
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "go test ./..."}},
	}, true)
	if resp.Decision != "allow" {
		t.Fatalf("child allowed PreToolUse resp=%+v, want allow", resp)
	}
	resp = runHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "child-store-1",
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "blocked"}},
	}, true)
	if resp.Decision != "deny" {
		t.Fatalf("child denied PreToolUse resp=%+v, want deny", resp)
	}
	resp = runHook(map[string]any{"hookEventName": "Stop", "conversationId": "child-store-1"}, false)
	if resp.Decision != "" {
		t.Fatalf("child Stop must not invoke parent StopHook: %+v", resp)
	}

	// 3. Child conversation matched via explicit parentConversationId (including grandchild chaining).
	resp = runHook(map[string]any{
		"hookEventName":        "PreToolUse",
		"conversationId":       "child-by-parent",
		"parentConversationId": "parent-sess-1",
		"toolCall":             map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "echo ok"}},
	}, true)
	if resp.Decision != "allow" {
		t.Fatalf("parentConversationId child resp=%+v, want allow", resp)
	}
	resp = runHook(map[string]any{
		"hookEventName":        "PreToolUse",
		"conversationId":       "grandchild-by-parent",
		"parentConversationId": "child-by-parent",
		"toolCall":             map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "echo ok"}},
	}, true)
	if resp.Decision != "allow" {
		t.Fatalf("grandchild resp=%+v, want allow", resp)
	}

	// 4. Child conversation matched via unique workspace directory (ignoring shared hook dir).
	resp = runHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "child-by-ws",
		"workspacePaths": []string{ep.Dir(), workspaceA},
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "pwd"}},
	}, true)
	if resp.Decision != "allow" {
		t.Fatalf("unique workspace child resp=%+v, want allow", resp)
	}

	// 5. Ambiguous workspace (two active turns sharing workspaceA) must fail closed on PreToolUse.
	unregOther := ep.RegisterWithScope("other-sess", func(_ context.Context, _ AntigravityHookRequest) AntigravityHookResponse {
		return AntigravityHookResponse{Decision: "allow"}
	}, antigravityHookScope{workspaceDir: workspaceA})
	resp = runHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "ambiguous-child",
		"cwd":            workspaceA,
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "ls"}},
	}, true)
	if resp.Decision != "deny" {
		t.Fatalf("ambiguous workspace PreToolUse must fail closed, got %+v", resp)
	}
	unregOther()

	// 6. Unregistering parent detaches cached child bindings (fail-closed) and logs late hooks at Debug (no WARN).
	unregParent()
	resp = runHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "child-store-1",
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "ls"}},
	}, true)
	if resp.Decision != "deny" {
		t.Fatalf("detached child PreToolUse must fail closed, got %+v", resp)
	}
	_ = runHook(map[string]any{"hookEventName": "Stop", "conversationId": "child-store-1"}, false)

	// 7. Repeated unmatched hooks for the same unknown conversation warn once (no log flood).
	for range 5 {
		_ = runHook(map[string]any{"hookEventName": "PreInvocation", "conversationId": "stray-conv-99"}, false)
	}

	logMu.Lock()
	logs := logBuf.String()
	logMu.Unlock()
	if !strings.Contains(logs, "antigravity.hook.matched") {
		t.Fatalf("expected antigravity.hook.matched INFO log:\n%s", logs)
	}
	if strings.Contains(logs, "conversation_id=child-store-1") && strings.Contains(logs, "antigravity.hook.unmatched") {
		for _, line := range strings.Split(logs, "\n") {
			if strings.Contains(line, "antigravity.hook.unmatched") && strings.Contains(line, "child-store-1") {
				t.Fatalf("late hook after unregister logged WARN: %s", line)
			}
		}
	}
	if got := strings.Count(logs, "conversation_id=stray-conv-99"); got != 1 {
		t.Fatalf("stray-conv-99 WARN count=%d, want 1 (deduplicated):\n%s", got, logs)
	}
	evMu.Lock()
	defer evMu.Unlock()
	if len(parentEvents) != 1 || len(childEvents) != 7 {
		t.Fatalf("parentEvents=%v childEvents=%v", parentEvents, childEvents)
	}
}

type lockedTestWriter struct {
	mu  *sync.Mutex
	buf *bytes.Buffer
}

func (w *lockedTestWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}

func TestAntigravityTurnChildHookPolicyIsolation(t *testing.T) {
	ep, err := newAntigravityHookEndpoint("/bin/daemon", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ep.Close() })

	runtimeHome := t.TempDir()
	workspaceDir := t.TempDir()
	storeRoot := localworkspace.AntigravityAppDataDir(runtimeHome)
	if err := os.MkdirAll(storeRoot, 0o700); err != nil {
		t.Fatal(err)
	}

	stopHookCalls := 0
	turn := &antigravityTurn{
		runCtx: t.Context(),
		proc:   &acpProcess{sessionID: "parent-turn-1"},
		spec: RunSpec{
			Dir:           workspaceDir,
			RuntimeHome:   runtimeHome,
			ShellTextHook: "/bin/daemon",
			StopHook: func(context.Context, StopHookRequest) StopHookDecision {
				stopHookCalls++
				return StopHookDecision{Action: "block", Reason: "keep going"}
			},
		},
		phase: "running",
		tools: map[string]BackgroundTool{},
		steers: []*antigravitySteer{{
			text: "steer parent only",
			done: make(chan error, 1),
		}},
	}
	unreg := ep.RegisterWithScope("parent-turn-1", turn.onHook, antigravityHookScope{
		isolatedStoreRoot: storeRoot,
		workspaceDir:      workspaceDir,
		childHandler:      turn.onChildHook,
	})
	defer unreg()

	postHook := func(payload map[string]any, isPreToolUse bool) AntigravityHookResponse {
		t.Helper()
		raw, _ := json.Marshal(payload)
		target := ep.URL()
		if isPreToolUse {
			target += "?event=PreToolUse"
		}
		var out, errBuf bytes.Buffer
		if code := AntigravityRunHook(bytes.NewReader(raw), &out, &errBuf, target); code != 0 {
			t.Fatalf("AntigravityRunHook exit=%d out=%q", code, out.String())
		}
		var resp AntigravityHookResponse
		if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); err != nil {
			t.Fatalf("unmarshal %q: %v", out.String(), err)
		}
		return resp
	}

	childTranscript := filepath.Join(storeRoot, "brain", "subagent-1", ".system_generated", "logs", "transcript.jsonl")
	// Child PreInvocation must not drain parent's queued steer.
	if resp := postHook(map[string]any{
		"hookEventName":  "PreInvocation",
		"conversationId": "subagent-1",
		"transcriptPath": childTranscript,
	}, false); len(resp.InjectSteps) != 0 {
		t.Fatalf("child PreInvocation stole parent steer: %+v", resp)
	}
	if len(turn.steers) != 1 {
		t.Fatalf("parent steers len=%d, want 1", len(turn.steers))
	}
	// Child PreToolUse allows benign commands and enforces ShellTextHook on POSIX.
	if resp := postHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "subagent-1",
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "go version"}},
	}, true); resp.Decision != "allow" {
		t.Fatalf("child safe run_command=%+v, want allow", resp)
	}
	if runtime.GOOS != "windows" {
		if resp := postHook(map[string]any{
			"hookEventName":  "PreToolUse",
			"conversationId": "subagent-1",
			"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": `teamhub message send --content "$180"`}},
		}, true); resp.Decision != "deny" {
			t.Fatalf("child shell-rewritten run_command=%+v, want deny", resp)
		}
	}
	// Read-only sweep mode denies mutating commands from child conversations too.
	turn.spec.PermissionReviewer = &permission.Reviewer{
		Mode: permission.PolicyModeReadOnlySweep,
		Environment: permission.Environment{
			Workspace:  workspaceDir,
			PolicyMode: permission.PolicyModeReadOnlySweep,
		},
	}
	if resp := postHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "subagent-1",
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "rm -rf /tmp/should-block"}},
	}, true); resp.Decision != "deny" {
		t.Fatalf("child read_only_sweep mutating command=%+v, want deny", resp)
	}
	turn.spec.PermissionReviewer = nil
	// Child Stop must not trigger parent's StopHook.
	fullyIdle := true
	if resp := postHook(map[string]any{
		"hookEventName":  "Stop",
		"conversationId": "subagent-1",
		"fullyIdle":      fullyIdle,
	}, false); resp.Decision != "" || stopHookCalls != 0 {
		t.Fatalf("child Stop triggered parent StopHook: resp=%+v calls=%d", resp, stopHookCalls)
	}
	// Parent PreInvocation still receives its own steer.
	if resp := postHook(map[string]any{
		"hookEventName":  "PreInvocation",
		"conversationId": "parent-turn-1",
	}, false); len(resp.InjectSteps) != 1 || resp.InjectSteps[0].UserMessage != "steer parent only" {
		t.Fatalf("parent PreInvocation did not receive steer: %+v", resp)
	}
	// Compaction turn denies child PreToolUse too.
	turn.compaction = true
	if resp := postHook(map[string]any{
		"hookEventName":  "PreToolUse",
		"conversationId": "subagent-1",
		"toolCall":       map[string]any{"name": "run_command", "args": map[string]any{"CommandLine": "go version"}},
	}, true); resp.Decision != "deny" {
		t.Fatalf("compaction child PreToolUse=%+v, want deny", resp)
	}
}
