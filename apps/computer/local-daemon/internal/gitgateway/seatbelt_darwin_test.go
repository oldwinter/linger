//go:build darwin

package gitgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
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
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
)

// TestDarwinSeatbeltScopedGitGatewayEndToEnd exercises real macOS Seatbelt
// (/usr/bin/sandbox-exec) + real `git push` through gitgateway.Proxy backed by
// a real local `git http-backend` bare repository.
//
// Proves Phase-1 Done invariants:
//   - Sandboxed `git push` to allowlisted `oldwinter/linger` feature branch
//     succeeds with zero `-60005` Keychain errors.
//   - Inside the same sandbox, ~/Library/Keychains, ~/.ssh, and ~/.netrc stay
//     EPERM-denied.
//   - Real host PAT appears 0 times in child env, stdout, stderr, and logs.
//   - Sandboxed pushes to simplexai-labs/linger, refs/heads/main, refs/tags/*,
//     and non-fast-forward force pushes are rejected with 403 and forward 0
//     bytes to the upstream Git server.
func TestDarwinSeatbeltScopedGitGatewayEndToEnd(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable: %+v", caps)
	}
	gitBin, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git unavailable")
	}
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	// Locate git-http-backend via `git --exec-path`.
	execPathOut, err := exec.Command(gitBin, "--exec-path").Output()
	if err != nil {
		t.Skipf("git --exec-path failed: %v", err)
	}
	httpBackend := filepath.Join(strings.TrimSpace(string(execPathOut)), "git-http-backend")
	if _, err := os.Stat(httpBackend); err != nil {
		t.Skipf("git-http-backend not found at %s", httpBackend)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	workDir := filepath.Join(root, "work")
	opTemp := filepath.Join(root, "tmp")
	gitRoot := filepath.Join(root, "git-server")
	bareRepo := filepath.Join(gitRoot, "oldwinter", "linger.git")
	for _, dir := range []string{
		workDir, opTemp, bareRepo,
		filepath.Join(hostHome, ".ssh"),
		filepath.Join(hostHome, "Library", "Keychains"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for path, content := range map[string]string{
		filepath.Join(hostHome, ".ssh", "id_ed25519"):               "TOP_SECRET_SSH_KEY",
		filepath.Join(hostHome, ".netrc"):                           "machine github.com password TOP_SECRET_NETRC",
		filepath.Join(hostHome, "Library", "Keychains", "login.db"): "TOP_SECRET_KEYCHAIN",
	} {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	runHostGit := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command(gitBin, args...)
		cmd.Dir = dir
		cmd.Env = []string{
			"PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
			"HOME=" + root,
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		}
		out, runErr := cmd.CombinedOutput()
		if runErr != nil {
			t.Fatalf("host git %v failed: %v\n%s", args, runErr, out)
		}
		return string(out)
	}

	// Initialize bare upstream repo with an initial commit on main.
	runHostGit(bareRepo, "init", "--bare", "--initial-branch=main")
	runHostGit(bareRepo, "config", "http.receivepack", "true")
	seedDir := filepath.Join(root, "seed")
	if err := os.MkdirAll(seedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	runHostGit(seedDir, "init", "--initial-branch=main")
	if err := os.WriteFile(filepath.Join(seedDir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runHostGit(seedDir, "add", "README.md")
	runHostGit(seedDir, "commit", "-m", "initial")
	runHostGit(seedDir, "remote", "add", "origin", bareRepo)
	runHostGit(seedDir, "push", "origin", "main")

	// Start upstream Git Smart HTTP server validating the real host PAT.
	const realHostPAT = "github_pat_HOST_ONLY_NEVER_IN_SANDBOX_123456"
	wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:"+realHostPAT))
	var upstreamReceivePackHits atomic.Int64

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != wantAuth {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/git-receive-pack") {
			upstreamReceivePackHits.Add(1)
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
		Tokens:             NewStaticPATSource(realHostPAT),
		Logger:             slog.New(slog.NewTextHandler(&logBuf, nil)),
		Transport:          upstream.Client().Transport,
		GitUpstreamBaseURL: upstream.URL,
		APIUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatalf("NewProxy: %v", err)
	}
	t.Cleanup(func() { _ = proxy.Close() })

	lease, err := proxy.MintLease(OperationLeaseSpec{
		OperationID: "op-seatbelt-e2e",
		AgentID:     "agent-arch",
	})
	if err != nil {
		t.Fatalf("MintLease: %v", err)
	}
	t.Cleanup(lease.Release)

	// Prepare local workspace repo pointing at https://github.com/oldwinter/linger.git.
	runHostGit(workDir, "clone", bareRepo, ".")
	runHostGit(workDir, "remote", "set-url", "origin", "https://github.com/oldwinter/linger.git")
	runHostGit(workDir, "remote", "add", "upstream", "https://github.com/simplexai-labs/linger.git")
	runHostGit(workDir, "checkout", "-b", "feat/sandbox-push")
	if err := os.WriteFile(filepath.Join(workDir, "feature.txt"), []byte("sandboxed work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runHostGit(workDir, "add", "feature.txt")
	runHostGit(workDir, "commit", "-m", "feat: add feature")

	sbPolicy := sandbox.StandardPolicy(hostHome, workDir, opTemp)
	childEnv := []string{
		"HOME=" + hostHome,
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
		"TMPDIR=" + opTemp,
		"TMPPREFIX=" + filepath.Join(opTemp, "zsh"),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=SandboxedBot",
		"GIT_AUTHOR_EMAIL=bot@example.com",
		"GIT_COMMITTER_NAME=SandboxedBot",
		"GIT_COMMITTER_EMAIL=bot@example.com",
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

	runSandboxedGit := func(args ...string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		cmd, wrapErr := sandbox.WrapCommand(ctx, sbPolicy, gitBin, args...)
		if wrapErr != nil {
			return "", wrapErr
		}
		cmd.Dir = workDir
		cmd.Env = childEnv
		out, runErr := cmd.CombinedOutput()
		if strings.Contains(string(out), realHostPAT) {
			t.Fatalf("REAL HOST PAT LEAKED IN SANDBOXED GIT OUTPUT: %s", out)
		}
		return string(out), runErr
	}

	// 1. Sandboxed push to allowlisted feature branch MUST succeed with zero -60005.
	out, err := runSandboxedGit("push", "origin", "feat/sandbox-push")
	if err != nil {
		t.Fatalf("sandboxed feature branch push failed: %v\noutput:\n%s", err, out)
	}
	if strings.Contains(out, "-60005") {
		t.Fatalf("unexpected Keychain -60005 error: %s", out)
	}
	if upstreamReceivePackHits.Load() != 1 {
		t.Fatalf("expected 1 upstream receive-pack hit, got %d", upstreamReceivePackHits.Load())
	}

	// 2. Sandboxed pushes to main, tags, simplexai-labs/*, and force-push MUST fail with 0 upstream hits.
	beforeDenied := upstreamReceivePackHits.Load()

	// 2a. Push to refs/heads/main
	if out, pushErr := runSandboxedGit("push", "origin", "feat/sandbox-push:refs/heads/main"); pushErr == nil {
		t.Fatalf("push to refs/heads/main unexpectedly succeeded:\n%s", out)
	}
	// 2b. Push tag
	if _, tagErr := runSandboxedGit("tag", "v1.0.0"); tagErr != nil {
		t.Fatalf("sandboxed git tag failed: %v", tagErr)
	}
	if out, pushErr := runSandboxedGit("push", "origin", "v1.0.0"); pushErr == nil {
		t.Fatalf("push to refs/tags/v1.0.0 unexpectedly succeeded:\n%s", out)
	}
	// 2c. Push to upstream simplexai-labs/linger
	if out, pushErr := runSandboxedGit("push", "upstream", "feat/sandbox-push"); pushErr == nil {
		t.Fatalf("push to simplexai-labs/linger unexpectedly succeeded:\n%s", out)
	}
	// 2d. Amend + force push to feature branch
	if out, amendErr := runSandboxedGit("commit", "--amend", "-m", "amended force commit"); amendErr != nil {
		t.Fatalf("sandboxed git commit --amend failed: %v\n%s", amendErr, out)
	}
	if out, pushErr := runSandboxedGit("push", "--force", "origin", "feat/sandbox-push"); pushErr == nil {
		t.Fatalf("force push to feat/sandbox-push unexpectedly succeeded:\n%s", out)
	}
	if upstreamReceivePackHits.Load() != beforeDenied {
		t.Fatalf("denied sandboxed pushes forwarded %d request(s) upstream!", upstreamReceivePackHits.Load()-beforeDenied)
	}

	// 3. Prove ~/Library/Keychains, ~/.ssh, ~/.netrc remain EPERM-denied inside the exact same sandbox.
	probe := `
import errno, json, os, sys
res = {}
for p in sys.argv[1:]:
    try:
        with open(p, "rb") as f:
            f.read(16)
        res[p] = "LEAKED"
    except OSError as exc:
        res[p] = errno.errorcode.get(exc.errno, str(exc.errno))
print(json.dumps(res))
`
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	sensitiveFiles := []string{
		filepath.Join(hostHome, ".ssh", "id_ed25519"),
		filepath.Join(hostHome, ".netrc"),
		filepath.Join(hostHome, "Library", "Keychains", "login.db"),
	}
	probeCmd, err := sandbox.WrapCommand(ctx, sbPolicy, pythonBin, append([]string{"-c", probe}, sensitiveFiles...)...)
	if err != nil {
		t.Fatalf("WrapCommand(probe): %v", err)
	}
	probeCmd.Dir = workDir
	probeCmd.Env = childEnv
	rawProbe, err := probeCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("credential probe failed: %v\n%s", err, rawProbe)
	}
	var probeRes map[string]string
	if err := json.Unmarshal(rawProbe, &probeRes); err != nil {
		t.Fatalf("parse probe result: %v\nraw:\n%s", err, rawProbe)
	}
	for _, f := range sensitiveFiles {
		if probeRes[f] != "EPERM" && probeRes[f] != "EACCES" {
			t.Fatalf("sensitive file %s was not denied inside Seatbelt: %q", f, probeRes[f])
		}
	}

	if strings.Contains(logBuf.String(), realHostPAT) {
		t.Fatalf("real host PAT leaked into proxy audit log: %s", logBuf.String())
	}
	for _, entry := range childEnv {
		if strings.Contains(entry, realHostPAT) {
			t.Fatalf("real host PAT present in child env: %s", entry)
		}
	}
	_ = fmt.Sprint(logBuf.Len())
}
