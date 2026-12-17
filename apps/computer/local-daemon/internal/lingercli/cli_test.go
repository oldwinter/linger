package lingercli

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	ctrl "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localvault"
)

type stubControlCaller struct {
	handler http.Handler
}

func (s *stubControlCaller) Call(ctx context.Context, method, requestPath string, payload any) (ControlResponse, error) {
	var body bytes.Buffer
	if payload != nil {
		if err := json.NewEncoder(&body).Encode(payload); err != nil {
			return ControlResponse{}, err
		}
	}
	req := httptest.NewRequest(method, "http://control"+requestPath, &body)
	req = req.WithContext(ctx)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	s.handler.ServeHTTP(rec, req)
	return ControlResponse{
		Status: rec.Code,
		Body:   rec.Body.Bytes(),
	}, nil
}

func TestShouldDispatchArgv0(t *testing.T) {
	cases := map[string]bool{
		"linger":                      true,
		"/usr/local/bin/linger":       true,
		"lingerx":                     true,
		"C:\\Linger\\bin\\linger.exe": true,
		"lingerx.EXE":                 true,
		"linger-computer-daemon":      false,
		"/Applications/Linger/daemon": false,
	}
	for input, want := range cases {
		if got := ShouldDispatchArgv0(input); got != want {
			t.Fatalf("ShouldDispatchArgv0(%q) = %v, want %v", input, got, want)
		}
	}
}

func TestJSONArgumentErrors(t *testing.T) {
	for _, tc := range []struct {
		args string
		code string
	}{
		{"vault search notes --limit -5 --json", "INVALID_ARGS"},
		{"--json vault search notes --limit -5", "INVALID_ARGS"},
		{"vault --json search notes --limit -5", "INVALID_ARGS"},
		{"vault search notes --json --limit -5", "INVALID_ARGS"},
		{"vault list --unknown --json", "INVALID_FLAG"},
		{"vault status first second --json", "INVALID_ARGS"},
		{"vault reindex --unknown --json", "INVALID_FLAG"},
		{"vault mount first second --json", "INVALID_ARGS"},
		{"vault unmount --unknown --json", "INVALID_FLAG"},
		{"vault bogus --json", "INVALID_ARGS"},
		{"agents bogus --json", "INVALID_ARGS"},
		{"agents list --unknown --json", "INVALID_FLAG"},
		{"agents list --query --json --unknown --json", "INVALID_FLAG"},
		{"ask helper hello --timeout 0 --json", "INVALID_ARGS"},
		{"airgap status --unknown --json", "INVALID_FLAG"},
		{"airgap bogus --json", "INVALID_ARGS"},
		{"open first second --json", "INVALID_ARGS"},
		{"open --limit --json", "INVALID_FLAG"},
		{"bogus --json", "UNKNOWN_COMMAND"},
		{"--json bogus", "UNKNOWN_COMMAND"},
	} {
		t.Run(tc.args, func(t *testing.T) {
			var out, stderr bytes.Buffer
			rt := &Runtime{Stdout: &out, Stderr: &stderr}
			exit := Run(context.Background(), strings.Fields(tc.args), rt)
			var response struct {
				OK    *bool `json:"ok"`
				Error struct {
					Code    string `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if err := json.Unmarshal(out.Bytes(), &response); err != nil || exit == 0 || stderr.Len() != 0 ||
				response.OK == nil || *response.OK || response.Error.Code != tc.code || response.Error.Message == "" {
				t.Fatalf("exit=%d stdout=%q stderr=%q, want JSON error %s", exit, out.String(), stderr.String(), tc.code)
			}
		})
	}
}

func TestJSONAsValueOrAfterTerminatorKeepsTextErrors(t *testing.T) {
	for _, args := range []string{
		"agents list --query --json --unknown",
		"agents list --unknown -q --json",
		"vault search notes --limit --json",
		"vault mount --label --json",
		"ask helper hello --timeout --json",
		"open --unknown -- --json",
		"bogus -- --json",
		"-- --json",
		"vault -- --json",
		"agents -- --json",
		"airgap -- --json",
		"vault search notes --limit -5",
	} {
		t.Run(args, func(t *testing.T) {
			var out, stderr bytes.Buffer
			rt := &Runtime{Stdout: &out, Stderr: &stderr}
			exit := Run(context.Background(), strings.Fields(args), rt)
			if exit == 0 || out.Len() != 0 || stderr.Len() == 0 {
				t.Fatalf("exit=%d stdout=%q stderr=%q, want plain error", exit, out.String(), stderr.String())
			}
		})
	}
}

func TestOpenCommandBuildsSafeURIs(t *testing.T) {
	var opened []string
	var stdout, stderr bytes.Buffer
	rt := &Runtime{
		Stdout: &stdout,
		Stderr: &stderr,
		OpenURI: func(_ context.Context, uri string) error {
			opened = append(opened, uri)
			return nil
		},
	}

	if code := Run(context.Background(), []string{"open", "--json"}, rt); code != 0 {
		t.Fatalf("open failed (%d): %s", code, stderr.String())
	}
	if len(opened) != 1 || opened[0] != "linger://open" {
		t.Fatalf("expected linger://open, got %v", opened)
	}

	stdout.Reset()
	if code := Run(context.Background(), []string{"open", "research helper", "--json"}, rt); code != 0 {
		t.Fatalf("open agent failed (%d): %s", code, stderr.String())
	}
	if len(opened) != 2 || opened[1] != "linger://agent/research%20helper" {
		t.Fatalf("expected escaped agent URI, got %v", opened)
	}

	// Reject control characters
	stdout.Reset()
	stderr.Reset()
	if code := Run(context.Background(), []string{"open", "bad\nagent"}, rt); code == 0 {
		t.Fatal("expected control-char agent name to be rejected")
	}
}

func TestVaultCLIEndToEndWithLocalVaultService(t *testing.T) {
	ctx := context.Background()
	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "NotesVault")
	if err := os.MkdirAll(filepath.Join(vaultDir, ".obsidian"), 0o755); err != nil {
		t.Fatal(err)
	}
	noteBody := "---\ntitle: Architecture\ntags: [design, rag]\n---\n# Knowledge Base\n\n\u77e5\u8bc6\u5e93\u68c0\u7d22\u5f15\u64ce\u652f\u6301 Obsidian Vault\u3002\n"
	if err := os.WriteFile(filepath.Join(vaultDir, "Arch.md"), []byte(noteBody), 0o644); err != nil {
		t.Fatal(err)
	}

	svc, err := localvault.NewService(localvault.ServiceOptions{StateDirectory: stateDir})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()

	control := &stubControlCaller{handler: svc.HTTPHandler()}

	runCmd := func(args ...string) (int, string, string) {
		var out, errBuf bytes.Buffer
		rt := &Runtime{Stdout: &out, Stderr: &errBuf, Control: control}
		code := Run(ctx, args, rt)
		return code, out.String(), errBuf.String()
	}

	// 1. Mount
	code, out, errOut := runCmd("vault", "mount", vaultDir, "--json")
	if code != 0 {
		t.Fatalf("vault mount failed (%d): %s %s", code, out, errOut)
	}
	var mountResp struct {
		OK    bool                   `json:"ok"`
		Vault localvault.VaultStatus `json:"vault"`
	}
	if err := json.Unmarshal([]byte(out), &mountResp); err != nil || !mountResp.OK || !mountResp.Vault.IsObsidianVault {
		t.Fatalf("unexpected mount json: %s", out)
	}
	vaultID := mountResp.Vault.VaultID

	// 2. List (text & JSON)
	code, out, _ = runCmd("vault", "list")
	if code != 0 || !strings.Contains(out, vaultID) || !strings.Contains(out, "NotesVault") {
		t.Fatalf("unexpected vault list text: %s", out)
	}

	// 3. Status by vault name
	code, out, _ = runCmd("vault", "status", "NotesVault", "--json")
	if code != 0 || !strings.Contains(out, `"note_count": 1`) {
		t.Fatalf("unexpected vault status json (%d): %s", code, out)
	}

	// 4. Search CJK query
	code, out, _ = runCmd("vault", "search", "\u77e5\u8bc6\u5e93\u68c0\u7d22", "--vault", "NotesVault", "--json")
	if code != 0 || !strings.Contains(out, "Arch.md") {
		t.Fatalf("expected CJK search hit in Arch.md (%d): %s", code, out)
	}

	// 5. Reindex
	code, out, _ = runCmd("vault", "reindex", vaultID)
	if code != 0 || !strings.Contains(out, "Reindexed") {
		t.Fatalf("unexpected reindex output (%d): %s", code, out)
	}

	// 6. Unmount
	code, out, _ = runCmd("vault", "unmount", vaultID, "--json")
	if code != 0 || !strings.Contains(out, `"unmounted": true`) {
		t.Fatalf("unexpected unmount output (%d): %s", code, out)
	}
}

func TestAirgapCLIAlignedWithItem126(t *testing.T) {
	ctx := context.Background()

	// Case 1: Daemon does not yet implement /airgap (404) -> graceful friendly message
	mux404 := http.NewServeMux()
	var out, errBuf bytes.Buffer
	rt404 := &Runtime{Stdout: &out, Stderr: &errBuf, Control: &stubControlCaller{handler: mux404}}
	if code := Run(ctx, []string{"airgap", "status", "--json"}, rt404); code == 0 {
		t.Fatal("expected non-zero exit when /airgap returns 404")
	}
	if !strings.Contains(out.String(), `"AIRGAP_UNAVAILABLE"`) {
		t.Fatalf("expected AIRGAP_UNAVAILABLE JSON, got: %s", out.String())
	}

	// Case 2: Daemon implements GET/PUT /airgap
	var enabled atomic.Bool
	var lastSource string
	mux := http.NewServeMux()
	mux.HandleFunc("/airgap", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{"enabled": enabled.Load()})
		case http.MethodPut:
			var body struct {
				Enabled bool   `json:"enabled"`
				Source  string `json:"source"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			enabled.Store(body.Enabled)
			lastSource = body.Source
			_ = json.NewEncoder(w).Encode(map[string]any{"enabled": body.Enabled, "source": body.Source})
		}
	})

	runAirgap := func(args ...string) (int, string) {
		var o, e bytes.Buffer
		rt := &Runtime{Stdout: &o, Stderr: &e, Control: &stubControlCaller{handler: mux}}
		return Run(ctx, args, rt), o.String() + e.String()
	}

	if code, text := runAirgap("airgap", "on"); code != 0 || !strings.Contains(text, "ON") || lastSource != "cli" {
		t.Fatalf("airgap on failed (%d): %s source=%q", code, text, lastSource)
	}
	if code, text := runAirgap("airgap", "status", "--json"); code != 0 || !strings.Contains(text, `"enabled": true`) {
		t.Fatalf("airgap status failed (%d): %s", code, text)
	}
	if code, text := runAirgap("airgap", "off", "--json"); code != 0 || !strings.Contains(text, `"enabled": false`) {
		t.Fatalf("airgap off failed (%d): %s", code, text)
	}
}

func TestAgentsAndAskCLIWithLocalIdentityHMACAndLogoutRevocation(t *testing.T) {
	ctx := context.Background()
	rawKey := make([]byte, 32)
	if _, err := rand.Read(rawKey); err != nil {
		t.Fatal(err)
	}
	encodedKey := base64.StdEncoding.EncodeToString(rawKey)

	var logoutCount atomic.Int32
	var postedMessage string
	var serverURL string

	mux := http.NewServeMux()
	mux.HandleFunc("/v0/local/identity", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Nonce string `json:"nonce"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"proof": computeLocalIdentityProof(rawKey, req.Nonce, serverURL),
		})
	})
	mux.HandleFunc("/v0/local/session", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Nonce     string `json:"nonce"`
			Timestamp int64  `json:"timestamp"`
			Proof     string `json:"proof"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		expected := computeLocalSessionProof(rawKey, req.Nonce, req.Timestamp, serverURL)
		if req.Proof != expected {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "teamhub_session", Value: "ephemeral-token", Path: "/"})
		_ = json.NewEncoder(w).Encode(map[string]any{
			"identity": map[string]any{
				"actors": []map[string]string{{"tenant_id": "ten_1"}},
			},
		})
	})
	mux.HandleFunc("/v0/auth/logout", func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Cookie"), "teamhub_session=ephemeral-token") {
			logoutCount.Add(1)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/v0/tenants/ten_1/agents", func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("Cookie"), "teamhub_session=ephemeral-token") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"items": []map[string]any{
				{
					"actor":          map[string]any{"id": "act_notes", "display_name": "Notes Helper", "handle": "notes"},
					"agent_type":     "pi",
					"helper_purpose": "on_demand_qa",
					"direct_room_id": "room_dm_1",
					"status":         "active",
				},
			},
			"page": map[string]any{},
		})
	})
	mux.HandleFunc("/v0/rooms/room_dm_1/messages", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPost:
			if r.Header.Get("Idempotency-Key") == "" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var body struct {
				RawMessage string `json:"raw_message"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			postedMessage = body.RawMessage
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "msg_user_1", "room_seq": 10})
		case http.MethodGet:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{"id": "msg_user_1", "room_seq": 10, "message_kind": "conversation", "author": map[string]string{"id": "act_human"}, "raw_message": postedMessage},
					{"id": "msg_agent_1", "room_seq": 11, "message_kind": "conversation", "author": map[string]string{"id": "act_notes"}, "raw_message": "Answer citing Arch.md"},
				},
			})
		}
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()
	serverURL = ts.URL

	// Set up a mounted vault for --vault + --file validation
	stateDir := t.TempDir()
	vaultDir := filepath.Join(t.TempDir(), "MyVault")
	if err := os.MkdirAll(filepath.Join(vaultDir, "Notes"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(vaultDir, "Notes", "Plan.md"), []byte("# Plan"), 0o644); err != nil {
		t.Fatal(err)
	}
	svc, err := localvault.NewService(localvault.ServiceOptions{StateDirectory: stateDir})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	mounted, err := svc.Mount(ctx, localvault.MountRequest{RootPath: vaultDir, Label: "MyVault"})
	if err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"LINGER_SERVER_URL":         serverURL,
		"LINGER_LOCAL_IDENTITY_KEY": encodedKey,
	}

	// 1. linger agents list --json
	var out, errBuf bytes.Buffer
	rt := &Runtime{Stdout: &out, Stderr: &errBuf, Env: env, HTTPClient: ts.Client(), Control: &stubControlCaller{handler: svc.HTTPHandler()}}
	if code := Run(ctx, []string{"agents", "list", "--json"}, rt); code != 0 {
		t.Fatalf("agents list failed (%d): %s %s", code, out.String(), errBuf.String())
	}
	if !strings.Contains(out.String(), `"act_notes"`) {
		t.Fatalf("expected act_notes in output: %s", out.String())
	}
	if logoutCount.Load() != 1 {
		t.Fatalf("expected ephemeral session to be revoked via /v0/auth/logout, got %d", logoutCount.Load())
	}

	// 2. Red-Team: linger ask with --file but NO --vault MUST fail closed
	out.Reset()
	errBuf.Reset()
	if code := Run(ctx, []string{"ask", "notes", "read secret", "--file", "/etc/passwd"}, rt); code == 0 {
		t.Fatal("expected --file without --vault to fail closed")
	}

	// 3. Red-Team: linger ask with traversal --file MUST fail closed
	out.Reset()
	errBuf.Reset()
	if code := Run(ctx, []string{"ask", "notes", "read secret", "--vault", mounted.VaultID, "--file", "../../etc/passwd"}, rt); code == 0 {
		t.Fatal("expected traversal --file to fail closed")
	}

	// 4. Valid linger ask with verified --vault & --file
	out.Reset()
	errBuf.Reset()
	if code := Run(ctx, []string{"ask", "notes", "Summarize plan", "--vault", "MyVault", "--file", "Notes/Plan.md", "--json"}, rt); code != 0 {
		t.Fatalf("ask failed (%d): %s %s", code, out.String(), errBuf.String())
	}
	if !strings.Contains(out.String(), `"Answer citing Arch.md"`) {
		t.Fatalf("expected agent reply in output: %s", out.String())
	}
	if !strings.Contains(postedMessage, "path=Notes/Plan.md") || !strings.Contains(postedMessage, mounted.VaultID) {
		t.Fatalf("expected verified vault reference in posted message, got: %q", postedMessage)
	}
	if logoutCount.Load() != 2 {
		t.Fatalf("expected second ephemeral session to be revoked via /v0/auth/logout, got %d", logoutCount.Load())
	}
}

// P1-9 regression: hasControlEndpoint must detect Unix long-path sockets resolved via ctrl.SocketPath.
func TestHasControlEndpointDetectsLongPathUnixSocket(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix long-path socket placement test")
	}
	longDir := filepath.Join(t.TempDir(), strings.Repeat("deep-state-directory-", 6), "computer", "state")
	if err := os.MkdirAll(longDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sockPath, err := ctrl.SocketPath(longDir)
	if err != nil {
		t.Fatalf("ctrl.SocketPath: %v", err)
	}
	if filepath.Dir(sockPath) == longDir {
		t.Fatalf("expected >100-byte state dir to resolve into /tmp/sx-c-..., got %q", sockPath)
	}
	if err := os.MkdirAll(filepath.Dir(sockPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sockPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Remove(sockPath)
		_ = os.Remove(filepath.Dir(sockPath))
	})

	if !hasControlEndpoint(longDir) {
		t.Fatalf("expected hasControlEndpoint(%q) to detect long-path socket at %q", longDir, sockPath)
	}
}

func TestResolveAgentRefStripsLeadingAtOnBothSidesAndAlignsAgentsTable(t *testing.T) {
	t.Parallel()

	atResearch := "@research"
	atActor := "@actor_anotherme_54438948e0a8bbe757bb334f6daadd29"
	plainNotes := "notes"
	purpose := "on_demand_qa"
	status := "active"
	agents := []tenantAgentItem{
		{
			Actor: struct {
				ID          string  `json:"id"`
				DisplayName string  `json:"display_name"`
				Handle      *string `json:"handle,omitempty"`
			}{
				ID:          "actor_anotherme_54438948e0a8bbe757bb334f6daadd29",
				DisplayName: "Linger",
				Handle:      &atActor,
			},
			Status: &status,
		},
		{
			Actor: struct {
				ID          string  `json:"id"`
				DisplayName string  `json:"display_name"`
				Handle      *string `json:"handle,omitempty"`
			}{
				ID:          "actor_research_1234567890abcdef",
				DisplayName: "Research Helper",
				Handle:      &atResearch,
			},
			HelperPurpose: &purpose,
			Status:        &status,
		},
		{
			Actor: struct {
				ID          string  `json:"id"`
				DisplayName string  `json:"display_name"`
				Handle      *string `json:"handle,omitempty"`
			}{
				ID:          "actor_notes",
				DisplayName: "Notes",
				Handle:      &plainNotes,
			},
			Status: &status,
		},
	}

	// Both with and without leading '@' resolve TeamHub's @-prefixed actor.handle (#1564).
	for _, tc := range []struct {
		ref    string
		wantID string
	}{
		{"@research", "actor_research_1234567890abcdef"},
		{"research", "actor_research_1234567890abcdef"},
		{"@RESEARCH", "actor_research_1234567890abcdef"},
		{"@actor_anotherme_54438948e0a8bbe757bb334f6daadd29", "actor_anotherme_54438948e0a8bbe757bb334f6daadd29"},
		{"actor_anotherme_54438948e0a8bbe757bb334f6daadd29", "actor_anotherme_54438948e0a8bbe757bb334f6daadd29"},
		{"@notes", "actor_notes"},
		{"notes", "actor_notes"},
	} {
		got, err := resolveAgentRef(agents, tc.ref)
		if err != nil {
			t.Fatalf("resolveAgentRef(%q) failed: %v", tc.ref, err)
		}
		if got.Actor.ID != tc.wantID {
			t.Fatalf("resolveAgentRef(%q) = %q, want %q", tc.ref, got.Actor.ID, tc.wantID)
		}
	}
	if _, err := resolveAgentRef(agents, "@"); err == nil {
		t.Fatal("expected bare '@' reference to fail cleanly")
	}

	// Verify `linger agents list` aligns long ID and HANDLE columns cleanly via tabwriter (#1564).
	rawKey := make([]byte, 32)
	if _, err := rand.Read(rawKey); err != nil {
		t.Fatal(err)
	}
	encodedKey := base64.StdEncoding.EncodeToString(rawKey)
	var serverURL string
	mux := http.NewServeMux()
	mux.HandleFunc("/v0/local/identity", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Nonce string `json:"nonce"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"proof": computeLocalIdentityProof(rawKey, req.Nonce, serverURL),
		})
	})
	mux.HandleFunc("/v0/local/session", func(w http.ResponseWriter, _ *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "teamhub_session", Value: "tok", Path: "/"})
		_ = json.NewEncoder(w).Encode(map[string]any{
			"identity": map[string]any{
				"actors": []map[string]string{{"tenant_id": "ten_1"}},
			},
		})
	})
	mux.HandleFunc("/v0/auth/logout", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/v0/tenants/ten_1/agents", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"items": agents, "page": map[string]any{}})
	})
	ts := httptest.NewServer(mux)
	defer ts.Close()
	serverURL = ts.URL

	var out, errBuf bytes.Buffer
	rt := &Runtime{
		Stdout:     &out,
		Stderr:     &errBuf,
		Env:        map[string]string{"LINGER_SERVER_URL": ts.URL, "LINGER_LOCAL_IDENTITY_KEY": encodedKey},
		HTTPClient: ts.Client(),
	}
	if code := Run(context.Background(), []string{"agents", "list"}, rt); code != 0 {
		t.Fatalf("agents list table failed (%d): %s %s", code, out.String(), errBuf.String())
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("expected header + 3 agent rows, got %d lines:\n%s", len(lines), out.String())
	}
	headerHandleCol := strings.Index(lines[0], "HANDLE")
	headerPurposeCol := strings.Index(lines[0], "PURPOSE")
	headerStatusCol := strings.Index(lines[0], "STATUS")
	headerNameCol := strings.Index(lines[0], "NAME")
	for rowIdx, line := range lines[1:] {
		if got := strings.Index(line, "@"); rowIdx < 2 && got != headerHandleCol {
			t.Fatalf("row %d HANDLE column misaligned (got col %d, header col %d):\n%s", rowIdx, got, headerHandleCol, out.String())
		}
		if got := strings.Index(line, "active"); got != headerStatusCol {
			t.Fatalf("row %d STATUS column misaligned (got col %d, header col %d):\n%s", rowIdx, got, headerStatusCol, out.String())
		}
		if headerPurposeCol <= headerHandleCol || headerNameCol <= headerStatusCol {
			t.Fatalf("unexpected column header offsets:\n%s", out.String())
		}
	}
}

func TestDoubleDashTerminatorHelpAndValueFlags(t *testing.T) {
	ctx := context.Background()

	// Bug C: `linger --json help <cmd>` and `linger help --json <cmd>` print <cmd> usage.
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--json", "help", "vault"}, "linger vault search"},
		{[]string{"help", "--json", "agents"}, "linger agents list"},
		{[]string{"--json", "--help", "open"}, "linger open [agent]"},
	} {
		var out, errBuf bytes.Buffer
		rt := &Runtime{Stdout: &out, Stderr: &errBuf}
		if code := Run(ctx, tc.args, rt); code != 0 || !strings.Contains(out.String(), tc.want) || errBuf.Len() != 0 {
			t.Fatalf("Run(%v) = %d stdout=%q stderr=%q, want %q", tc.args, code, out.String(), errBuf.String(), tc.want)
		}
	}

	// Bug A: `--json` before `--` still emits JSON error, while `-- --json` emits text error.
	{
		var out, errBuf bytes.Buffer
		rt := &Runtime{Stdout: &out, Stderr: &errBuf}
		code := Run(ctx, []string{"--json", "--", "foo"}, rt)
		if code != 2 || !strings.Contains(out.String(), `"UNKNOWN_COMMAND"`) || errBuf.Len() != 0 {
			t.Fatalf("Run(--json -- foo) = %d stdout=%q stderr=%q, want JSON UNKNOWN_COMMAND", code, out.String(), errBuf.String())
		}
	}
	{
		var out, errBuf bytes.Buffer
		rt := &Runtime{Stdout: &out, Stderr: &errBuf}
		code := Run(ctx, []string{"--", "--json"}, rt)
		if code != 2 || out.Len() != 0 || !strings.Contains(errBuf.String(), "Unknown command") {
			t.Fatalf("Run(-- --json) = %d stdout=%q stderr=%q, want plain stderr rc=2", code, out.String(), errBuf.String())
		}
	}

	// Bug B: `--` terminates option scanning across open, ask, vault, airgap, agents.
	{
		var out, errBuf bytes.Buffer
		rt := &Runtime{Stdout: &out, Stderr: &errBuf}
		if code := Run(ctx, []string{"open", "--print-url", "--", "-agent"}, rt); code != 0 || strings.TrimSpace(out.String()) != "linger://agent/-agent" {
			t.Fatalf("open -- -agent = %d stdout=%q stderr=%q", code, out.String(), errBuf.String())
		}
	}
	{
		var opened string
		var out, errBuf bytes.Buffer
		rt := &Runtime{
			Stdout: &out,
			Stderr: &errBuf,
			OpenURI: func(_ context.Context, uri string) error {
				opened = uri
				return nil
			},
		}
		if code := Run(ctx, []string{"ask", "--open", "helper", "--", "-prompt"}, rt); code != 0 || opened != "linger://ask?agent=helper&q=-prompt" {
			t.Fatalf("ask helper -- -prompt = %d opened=%q stdout=%q stderr=%q", code, opened, out.String(), errBuf.String())
		}
	}
	{
		var gotSearch localvault.SearchRequest
		mux := http.NewServeMux()
		mux.HandleFunc("/vaults/search", func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&gotSearch)
			_ = json.NewEncoder(w).Encode(localvault.SearchResponse{Query: gotSearch.Query})
		})
		mux.HandleFunc("/airgap", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"enabled": false})
		})
		mux.HandleFunc("/vaults", func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"items": []localvault.VaultStatus{}})
		})

		var out, errBuf bytes.Buffer
		rt := &Runtime{Stdout: &out, Stderr: &errBuf, Control: &stubControlCaller{handler: mux}}
		if code := Run(ctx, []string{"vault", "search", "--", "-foo"}, rt); code != 0 || gotSearch.Query != "-foo" {
			t.Fatalf("vault search -- -foo = %d query=%q stdout=%q stderr=%q", code, gotSearch.Query, out.String(), errBuf.String())
		}
		// Other vault subcommands also accept `--` without treating it as an unknown flag.
		for _, subArgs := range [][]string{
			{"vault", "status", "--", "-dash-vault"},
			{"vault", "reindex", "--", "-dash-vault"},
			{"vault", "unmount", "--", "-dash-vault"},
		} {
			out.Reset()
			errBuf.Reset()
			if code := Run(ctx, subArgs, rt); code == 0 || !strings.Contains(errBuf.String(), `mounted vault "-dash-vault" not found`) {
				t.Fatalf("Run(%v) = %d stdout=%q stderr=%q, want vault lookup for -dash-vault", subArgs, code, out.String(), errBuf.String())
			}
		}
		out.Reset()
		errBuf.Reset()
		if code := Run(ctx, []string{"vault", "list", "--"}, rt); code != 0 {
			t.Fatalf("vault list -- = %d stdout=%q stderr=%q", code, out.String(), errBuf.String())
		}

		// Bug D on vault search: `--tag --help` passes `--help` as the tag value, not help.
		gotSearch = localvault.SearchRequest{}
		out.Reset()
		errBuf.Reset()
		if code := Run(ctx, []string{"vault", "search", "--tag", "--help"}, rt); code != 0 || len(gotSearch.Tags) != 1 || gotSearch.Tags[0] != "--help" {
			t.Fatalf("vault search --tag --help = %d tags=%v stdout=%q stderr=%q", code, gotSearch.Tags, out.String(), errBuf.String())
		}

		// `airgap status --` succeeds cleanly while `airgap status -- extra` rejects extra arg.
		out.Reset()
		errBuf.Reset()
		if code := Run(ctx, []string{"airgap", "status", "--"}, rt); code != 0 {
			t.Fatalf("airgap status -- = %d stdout=%q stderr=%q", code, out.String(), errBuf.String())
		}
		out.Reset()
		errBuf.Reset()
		if code := Run(ctx, []string{"airgap", "status", "--", "extra"}, rt); code == 0 || !strings.Contains(errBuf.String(), "unexpected argument") {
			t.Fatalf("airgap status -- extra = %d stdout=%q stderr=%q", code, out.String(), errBuf.String())
		}
	}

	// Bug D: `linger agents list --query --help` treats `--help` as value of `--query`, not help.
	{
		rawKey := make([]byte, 32)
		if _, err := rand.Read(rawKey); err != nil {
			t.Fatal(err)
		}
		encodedKey := base64.StdEncoding.EncodeToString(rawKey)
		var serverURL string
		var queries []string
		mux := http.NewServeMux()
		mux.HandleFunc("/v0/local/identity", func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Nonce string `json:"nonce"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"proof": computeLocalIdentityProof(rawKey, req.Nonce, serverURL),
			})
		})
		mux.HandleFunc("/v0/local/session", func(w http.ResponseWriter, _ *http.Request) {
			http.SetCookie(w, &http.Cookie{Name: "teamhub_session", Value: "tok", Path: "/"})
			_ = json.NewEncoder(w).Encode(map[string]any{
				"identity": map[string]any{"actors": []map[string]string{{"tenant_id": "ten_1"}}},
			})
		})
		mux.HandleFunc("/v0/auth/logout", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})
		mux.HandleFunc("/v0/tenants/ten_1/agents", func(w http.ResponseWriter, r *http.Request) {
			queries = append(queries, r.URL.Query().Get("q"))
			_ = json.NewEncoder(w).Encode(map[string]any{"items": []any{}, "page": map[string]any{}})
		})
		ts := httptest.NewServer(mux)
		defer ts.Close()
		serverURL = ts.URL

		env := map[string]string{"LINGER_SERVER_URL": ts.URL, "LINGER_LOCAL_IDENTITY_KEY": encodedKey}
		for _, tc := range []struct {
			args []string
			want string
		}{
			{[]string{"agents", "list", "--query", "--help"}, "--help"},
			{[]string{"agents", "list", "-q", "-h"}, "-h"},
		} {
			var out, errBuf bytes.Buffer
			rt := &Runtime{Stdout: &out, Stderr: &errBuf, Env: env, HTTPClient: ts.Client()}
			if code := Run(ctx, tc.args, rt); code != 0 || strings.Contains(out.String(), "Usage:") {
				t.Fatalf("Run(%v) = %d stdout=%q stderr=%q, expected API call not usage", tc.args, code, out.String(), errBuf.String())
			}
		}
		if len(queries) != 2 || queries[0] != "--help" || queries[1] != "-h" {
			t.Fatalf("expected API queries [--help -h], got %v", queries)
		}
	}
}
