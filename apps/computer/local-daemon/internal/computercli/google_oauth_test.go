package computercli

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/googleoauth"
)

func TestGoogleOAuthCLICommands(t *testing.T) {
	home := t.TempDir()
	configPath := filepath.Join(home, "computer.json")
	clientID := "555666777888-cli.apps.googleusercontent.com"
	clientSecret := strings.Join([]string{"cli", "sec", "001"}, "-")
	accessTok := strings.Join([]string{"cli", "acc", "001"}, "-")
	refreshTok := strings.Join([]string{"cli", "ref", "001"}, "-")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"access_token":"`+accessTok+`","refresh_token":"`+refreshTok+`","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/gmail.readonly"}`)
		case "/revoke":
			w.WriteHeader(http.StatusOK)
		case "/gmail/v1/users/me/profile":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"emailAddress":"cli-user@example.test","messagesTotal":5}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	ep, err := googleoauth.TestEndpoints(googleoauth.Endpoints{
		AuthURL:   srv.URL + "/auth",
		TokenURL:  srv.URL + "/token",
		RevokeURL: srv.URL + "/revoke",
		GmailBase: srv.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}

	makeDeps := func(stdin io.Reader, browserHook func(string) error) (deps, *bytes.Buffer, *bytes.Buffer) {
		var stdout, stderr bytes.Buffer
		return deps{
			homeDirectory: home,
			goos:          "darwin",
			stdin:         stdin,
			stdout:        &stdout,
			stderr:        &stderr,
			environment:   map[string]string{},
			googleOAuthManager: func(storeDir string) (*googleoauth.Manager, error) {
				store := googleoauth.NewFileStore(storeDir, googleoauth.WithPrivateFSOnly())
				return googleoauth.NewManager(store, googleoauth.WithEndpoints(ep))
			},
			openGoogleBrowser: browserHook,
		}, &stdout, &stderr
	}

	// 1. Secret argument on command line must be rejected.
	d, _, stderr := makeDeps(nil, nil)
	if code := Run(context.Background(), []string{"google", "connect", "--client-secret", "nope"}, d); code == 0 || !strings.Contains(stderr.String(), "--client-secret-stdin") {
		t.Fatalf("expected --client-secret rejection, exit=%d stderr=%s", code, stderr.String())
	}

	// 2. Scopes listing works in JSON mode.
	d, stdout, stderr := makeDeps(nil, nil)
	if code := Run(context.Background(), []string{"google", "scopes", "--config", configPath, "--json"}, d); code != 0 {
		t.Fatalf("google scopes exit=%d stderr=%s", code, stderr.String())
	}
	var scopesResp googleScopesReport
	if err := json.Unmarshal(stdout.Bytes(), &scopesResp); err != nil {
		t.Fatalf("decode scopes JSON: %v", err)
	}
	if len(scopesResp.Available) != 6 {
		t.Fatalf("available scopes = %d, want 6", len(scopesResp.Available))
	}

	// 3. Connect saves secret via stdin and completes loopback flow without launching a real browser.
	d, stdout, stderr = makeDeps(strings.NewReader(clientSecret+"\n"), func(authURL string) error {
		parsed, parseErr := url.Parse(authURL)
		if parseErr != nil {
			return parseErr
		}
		redirectURI := parsed.Query().Get("redirect_uri")
		state := parsed.Query().Get("state")
		go func() {
			resp, getErr := http.Get(redirectURI + "?state=" + url.QueryEscape(state) + "&code=cli-code-1")
			if getErr == nil {
				_ = resp.Body.Close()
			}
		}()
		return nil
	})
	code := Run(context.Background(), []string{
		"google", "connect",
		"--config", configPath,
		"--client-id", clientID,
		"--client-secret-stdin",
		"--scopes", "gmail.readonly",
		"--timeout", "10",
		"--json",
	}, d)
	if code != 0 {
		t.Fatalf("google connect exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), clientSecret) || strings.Contains(stdout.String(), accessTok) || strings.Contains(stdout.String(), refreshTok) {
		t.Fatalf("google connect output leaked secret: %s", stdout.String())
	}
	var connectedStatus googleoauth.StatusReport
	if err := json.Unmarshal(stdout.Bytes(), &connectedStatus); err != nil {
		t.Fatalf("decode connect JSON: %v", err)
	}
	if !connectedStatus.Connected || connectedStatus.AccountEmail != "cli-user@example.test" {
		t.Fatalf("unexpected connect status: %+v", connectedStatus)
	}

	// 4. Status reflects connected state and never leaks secrets.
	d, stdout, stderr = makeDeps(nil, nil)
	if code := Run(context.Background(), []string{"google", "status", "--config", configPath, "--json"}, d); code != 0 {
		t.Fatalf("google status exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), clientSecret) || strings.Contains(stdout.String(), accessTok) {
		t.Fatalf("google status output leaked secret: %s", stdout.String())
	}

	// 5. Disconnect revokes remotely and clears local state.
	d, stdout, stderr = makeDeps(nil, nil)
	if code := Run(context.Background(), []string{"google", "disconnect", "--config", configPath, "--json"}, d); code != 0 {
		t.Fatalf("google disconnect exit=%d stderr=%s", code, stderr.String())
	}
	var disc googleoauth.DisconnectResult
	if err := json.Unmarshal(stdout.Bytes(), &disc); err != nil {
		t.Fatalf("decode disconnect JSON: %v", err)
	}
	if !disc.Disconnected || !disc.RemoteRevoked {
		t.Fatalf("unexpected disconnect result: %+v", disc)
	}
}
