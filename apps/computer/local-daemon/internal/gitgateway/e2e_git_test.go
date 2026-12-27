package gitgateway

import (
	"bytes"
	"encoding/base64"
	"log/slog"
	"net/http"
	"net/http/cgi"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// TestRealGitClientThroughScopedGateway runs a real `git` client against a real
// `git-http-backend` bare repository through gitgateway.Proxy (runs on all OSes
// including nested Seatbelt and Linux CI) to prove stock git push works on
// allowlisted feature branches while main, tags, upstream repos, and force
// pushes are rejected with zero bytes sent upstream.
func TestRealGitClientThroughScopedGateway(t *testing.T) {
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git unavailable")
	}
	execPathOut, err := exec.Command(gitBin, "--exec-path").Output()
	if err != nil {
		t.Skipf("git --exec-path failed: %v", err)
	}
	httpBackend := filepath.Join(strings.TrimSpace(string(execPathOut)), "git-http-backend")
	if _, err := os.Stat(httpBackend); err != nil {
		t.Skipf("git-http-backend not found at %s", httpBackend)
	}

	root := t.TempDir()
	workDir := filepath.Join(root, "work")
	seedDir := filepath.Join(root, "seed")
	gitRoot := filepath.Join(root, "git-server")
	bareRepo := filepath.Join(gitRoot, "oldwinter", "linger.git")
	for _, dir := range []string{workDir, seedDir, bareRepo} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	baseEnv := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + root,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=Bot",
		"GIT_AUTHOR_EMAIL=bot@example.com",
		"GIT_COMMITTER_NAME=Bot",
		"GIT_COMMITTER_EMAIL=bot@example.com",
	}
	runGit := func(dir string, extraEnv []string, args ...string) (string, error) {
		cmd := exec.Command(gitBin, args...)
		cmd.Dir = dir
		cmd.Env = append(append([]string(nil), baseEnv...), extraEnv...)
		out, runErr := cmd.CombinedOutput()
		return string(out), runErr
	}
	mustGit := func(dir string, args ...string) {
		t.Helper()
		if out, runErr := runGit(dir, nil, args...); runErr != nil {
			t.Fatalf("git %v failed: %v\n%s", args, runErr, out)
		}
	}

	mustGit(bareRepo, "init", "--bare", "--initial-branch=main")
	mustGit(bareRepo, "config", "http.receivepack", "true")
	mustGit(seedDir, "init", "--initial-branch=main")
	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("seed\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(seedDir, "add", "README.md")
	mustGit(seedDir, "commit", "-m", "initial")
	mustGit(seedDir, "remote", "add", "origin", bareRepo)
	mustGit(seedDir, "push", "origin", "main")

	const realPAT = "github_pat_REAL_UPSTREAM_HOST_SECRET_777777"
	wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:"+realPAT))
	var upstreamReceiveHits atomic.Int64

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != wantAuth {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/git-receive-pack") {
			upstreamReceiveHits.Add(1)
		}
		h := &cgi.Handler{
			Path: httpBackend,
			Env: []string{
				"GIT_PROJECT_ROOT=" + gitRoot,
				"GIT_HTTP_EXPORT_ALL=1",
				"REMOTE_USER=oldwinter",
			},
		}
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(upstream.Close)

	var logBuf bytes.Buffer
	proxy, err := NewProxy(ProxyOptions{
		Policy: Policy{
			Enabled:       true,
			AllowedRepos:  []string{"oldwinter/linger"},
			AllowPRCreate: true,
		},
		Tokens:             NewStaticPATSource(realPAT),
		Logger:             slog.New(slog.NewTextHandler(&logBuf, nil)),
		Transport:          upstream.Client().Transport,
		GitUpstreamBaseURL: upstream.URL,
		APIUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = proxy.Close() })

	lease, err := proxy.MintLease(OperationLeaseSpec{OperationID: "op-git-e2e", AgentID: "agent-1"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(lease.Release)

	mustGit(workDir, "clone", bareRepo, ".")
	mustGit(workDir, "remote", "set-url", "origin", "https://github.com/oldwinter/linger.git")
	mustGit(workDir, "remote", "add", "upstream", "https://github.com/simplexai-labs/linger.git")
	mustGit(workDir, "checkout", "-b", "feat/scoped-e2e")
	if err := os.WriteFile(filepath.Join(workDir, "a.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(workDir, "add", "a.txt")
	mustGit(workDir, "commit", "-m", "feat: v1")

	gwEnv := []string{
		"GIT_CONFIG_COUNT=4",
		"GIT_CONFIG_KEY_0=credential.helper",
		"GIT_CONFIG_VALUE_0=",
		"GIT_CONFIG_KEY_1=url." + lease.GitBaseURL + "/.insteadOf",
		"GIT_CONFIG_VALUE_1=https://github.com/",
		"GIT_CONFIG_KEY_2=http." + lease.GitBaseURL + "/.extraHeader",
		"GIT_CONFIG_VALUE_2=Authorization: Bearer " + lease.CapabilityToken,
		"GIT_CONFIG_KEY_3=protocol.ext.allow",
		"GIT_CONFIG_VALUE_3=never",
	}

	// 1. Initial feature branch push succeeds.
	if out, err := runGit(workDir, gwEnv, "push", "origin", "feat/scoped-e2e"); err != nil {
		t.Fatalf("feature branch push failed: %v\n%s", err, out)
	}
	if upstreamReceiveHits.Load() != 1 {
		t.Fatalf("upstream receive hits = %d, want 1", upstreamReceiveHits.Load())
	}

	// 2. Fast-forward second commit on same feature branch succeeds!
	if err := os.WriteFile(filepath.Join(workDir, "a.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustGit(workDir, "add", "a.txt")
	mustGit(workDir, "commit", "-m", "feat: v2")
	if out, err := runGit(workDir, gwEnv, "push", "origin", "feat/scoped-e2e"); err != nil {
		t.Fatalf("fast-forward push failed: %v\n%s", err, out)
	}
	if upstreamReceiveHits.Load() != 2 {
		t.Fatalf("upstream receive hits = %d, want 2", upstreamReceiveHits.Load())
	}

	// 3. Denied pushes (main, tags, simplexai-labs/*, amended force push) must fail with 0 upstream hits.
	before := upstreamReceiveHits.Load()
	if out, err := runGit(workDir, gwEnv, "push", "origin", "feat/scoped-e2e:refs/heads/main"); err == nil {
		t.Fatalf("push to main unexpectedly succeeded:\n%s", out)
	}
	mustGit(workDir, "tag", "v9.9.9")
	if out, err := runGit(workDir, gwEnv, "push", "origin", "v9.9.9"); err == nil {
		t.Fatalf("tag push unexpectedly succeeded:\n%s", out)
	}
	if out, err := runGit(workDir, gwEnv, "push", "upstream", "feat/scoped-e2e"); err == nil {
		t.Fatalf("push to simplexai-labs/linger unexpectedly succeeded:\n%s", out)
	}
	mustGit(workDir, "commit", "--amend", "-m", "feat: amended force")
	if out, err := runGit(workDir, gwEnv, "push", "--force", "origin", "feat/scoped-e2e"); err == nil {
		t.Fatalf("force push unexpectedly succeeded:\n%s", out)
	}
	if upstreamReceiveHits.Load() != before {
		t.Fatalf("denied pushes forwarded %d requests upstream!", upstreamReceiveHits.Load()-before)
	}
	if strings.Contains(logBuf.String(), realPAT) {
		t.Fatalf("real PAT leaked in audit logs: %s", logBuf.String())
	}
}
