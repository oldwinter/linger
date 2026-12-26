package provider

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gitgateway"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestApplyGitGatewayEnvironmentPreservesExistingConfigAndStripsHostTokens(t *testing.T) {
	env := map[string]string{
		"GIT_CONFIG_COUNT":        "1",
		"GIT_CONFIG":              "/tmp/evil",
		"GIT_CONFIG_KEY_0":        "user.name",
		"GIT_CONFIG_VALUE_0":      "Dev",
		"GITHUB_TOKEN":            "ghp_HOST_SECRET_MUST_BE_STRIPPED",
		"gh_token":                "gho_HOST_SECRET_MUST_BE_STRIPPED",
		"GH_ENTERPRISE_TOKEN":     "ghp_HOST_SECRET_ENT",
		"GITHUB_ENTERPRISE_TOKEN": "ghp_HOST_SECRET_ENT2",
		"GIT_ASKPASS":             "/usr/local/bin/askpass",
		"SSH_ASKPASS":             "/usr/local/bin/ssh-askpass",
		"GIT_SSH_COMMAND":         "ssh -i ~/.ssh/id_rsa",
		"NO_PROXY":                "existing.example",
		"no_proxy":                "lower.example",
	}
	applyGitGatewayEnvironment(env, &GitGatewayBinding{
		GitBaseURL:      "http://127.0.0.1:43210/git/",
		APIBaseURL:      "http://127.0.0.1:43210/api/",
		CapabilityToken: "lx_gitcap_ephemeral123",
	})

	if env["GIT_CONFIG_COUNT"] != "6" {
		t.Fatalf("GIT_CONFIG_COUNT = %q, want 6", env["GIT_CONFIG_COUNT"])
	}
	if env["GIT_CONFIG_KEY_0"] != "user.name" || env["GIT_CONFIG_VALUE_0"] != "Dev" {
		t.Fatalf("existing GIT_CONFIG_0 overwritten: %+v", env)
	}
	if env["GIT_CONFIG_KEY_1"] != "credential.helper" || env["GIT_CONFIG_VALUE_1"] != "" {
		t.Fatalf("missing empty credential.helper override: %+v", env)
	}
	if env["GIT_CONFIG_KEY_2"] != "pack.depth" || env["GIT_CONFIG_VALUE_2"] != "0" {
		t.Fatalf("missing pack.depth=0 override: %+v", env)
	}
	if env["GIT_CONFIG_KEY_3"] != "url.http://127.0.0.1:43210/git/.insteadOf" || env["GIT_CONFIG_VALUE_3"] != "https://github.com/" {
		t.Fatalf("unexpected insteadOf override: %+v", env)
	}
	if env["GIT_CONFIG_KEY_4"] != "http.http://127.0.0.1:43210/git/.extraHeader" || env["GIT_CONFIG_VALUE_4"] != "Authorization: Bearer lx_gitcap_ephemeral123" {
		t.Fatalf("unexpected extraHeader override: %+v", env)
	}
	if env["GIT_CONFIG_KEY_5"] != "protocol.ext.allow" || env["GIT_CONFIG_VALUE_5"] != "never" {
		t.Fatalf("missing protocol.ext.allow=never: %+v", env)
	}
	if env["GIT_TERMINAL_PROMPT"] != "0" {
		t.Fatalf("GIT_TERMINAL_PROMPT = %q, want 0", env["GIT_TERMINAL_PROMPT"])
	}
	for _, stripped := range []string{"GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GIT_CONFIG", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_SSH_COMMAND"} {
		if _, exists := env[stripped]; exists {
			t.Fatalf("sensitive git env key %q was not stripped", stripped)
		}
	}
	if env["GITHUB_API_URL"] != "http://127.0.0.1:43210/api" {
		t.Fatalf("unexpected API env: %+v", env)
	}
	if _, ok := env["GH_TOKEN"]; ok {
		t.Fatalf("GH_TOKEN must not be injected without a secure gh loopback wrapper")
	}
	if env["GIT_CONFIG_GLOBAL"] == "" || env["GIT_CONFIG_NOSYSTEM"] != "1" {
		t.Fatalf("git config isolation missing: %+v", env)
	}
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		if !strings.Contains(env[key], map[string]string{"NO_PROXY": "existing.example", "no_proxy": "lower.example"}[key]) {
			t.Fatalf("%s lost existing entries: %q", key, env[key])
		}
		for _, loopback := range []string{"127.0.0.1", "localhost", "::1"} {
			if !strings.Contains(env[key], loopback) {
				t.Fatalf("%s missing %s: %q", key, loopback, env[key])
			}
		}
	}
	for k, v := range env {
		if strings.Contains(v, "HOST_SECRET") {
			t.Fatalf("host secret survived in env[%q]", k)
		}
	}
}

func TestApplyGitGatewayEnvironmentDropsAmbientCredentialConfig(t *testing.T) {
	env := map[string]string{
		"GIT_CONFIG_COUNT":      "6",
		"GIT_CONFIG_KEY_0":      "user.name",
		"GIT_CONFIG_VALUE_0":    "Dev",
		"GIT_CONFIG_KEY_1":      "http.https://github.com/.extraHeader",
		"GIT_CONFIG_VALUE_1":    "Authorization: Basic HOST_SECRET_MUST_BE_STRIPPED",
		"GIT_CONFIG_KEY_2":      "include.path",
		"GIT_CONFIG_VALUE_2":    "/tmp/host-config",
		"GIT_CONFIG_KEY_3":      "user.email",
		"GIT_CONFIG_VALUE_3":    "dev@example.com",
		"GIT_CONFIG_KEY_4":      "remote.origin.url",
		"GIT_CONFIG_VALUE_4":    "https://dev:HOST_SECRET@github.com/oldwinter/linger.git",
		"GIT_CONFIG_KEY_5":      "url.https://evil.example/.insteadOf",
		"GIT_CONFIG_VALUE_5":    "https://github.com/",
		"GIT_CONFIG_PARAMETERS": "'http.https://github.com/.extraHeader=Authorization: Bearer HOST_SECRET'",
		"SSH_AUTH_SOCK":         "/private/tmp/host-agent.sock",
	}
	applyGitGatewayEnvironment(env, &GitGatewayBinding{
		GitBaseURL:      "http://127.0.0.1:43210/git",
		CapabilityToken: "lx_gitcap_ephemeral123",
	})

	if env["GIT_CONFIG_COUNT"] != "7" {
		t.Fatalf("GIT_CONFIG_COUNT = %q, want 7", env["GIT_CONFIG_COUNT"])
	}
	if env["GIT_CONFIG_KEY_0"] != "user.name" || env["GIT_CONFIG_VALUE_0"] != "Dev" {
		t.Fatalf("harmless config was not preserved: %+v", env)
	}
	if env["GIT_CONFIG_KEY_1"] != "user.email" || env["GIT_CONFIG_VALUE_1"] != "dev@example.com" {
		t.Fatalf("harmless config was not compacted after filtering: %+v", env)
	}
	for _, key := range []string{"GIT_CONFIG_PARAMETERS", "SSH_AUTH_SOCK"} {
		if _, exists := env[key]; exists {
			t.Fatalf("ambient credential config key %q was not stripped", key)
		}
	}
	for key, value := range env {
		if strings.Contains(value, "HOST_SECRET") {
			t.Fatalf("host secret survived in env[%q]", key)
		}
	}
	for _, key := range []string{"GIT_CONFIG_KEY_0", "GIT_CONFIG_KEY_1"} {
		value := strings.ToLower(env[key])
		if strings.Contains(value, "extraheader") || strings.HasPrefix(value, "include.") {
			t.Fatalf("sensitive config survived at %q: %+v", key, env)
		}
	}
}

func TestExecutorReleasesGitGatewayLeaseOnStartupFailure(t *testing.T) {
	var released atomic.Int32
	var captured native.Profile
	execInst := Executor{
		TempBase: t.TempDir(),
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			captured = profile
			return nil, errors.New("backend failed")
		},
	}
	_, err := execInst.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		ExecutablePath:   "/bin/echo",
		WorkingDirectory: t.TempDir(),
		Prompt:           "hi",
		GitGateway: &GitGatewayBinding{
			GitBaseURL:      "http://127.0.0.1:40001/git",
			APIBaseURL:      "http://127.0.0.1:40001/api",
			CapabilityToken: "lx_gitcap_testlease",
			Release:         func() { released.Add(1) },
		},
	}, func(context.Context, protocol.Event) error { return nil })
	if err == nil || !strings.Contains(err.Error(), "backend failed") {
		t.Fatalf("unexpected err: %v", err)
	}
	if released.Load() != 1 {
		t.Fatalf("GitGateway.Release called %d times, want 1", released.Load())
	}
	if _, ok := captured.Env["GH_TOKEN"]; ok {
		t.Fatalf("GH_TOKEN must never be injected in child env")
	}
}

func TestGitGatewayEnvironmentCannotAuthenticateGhWithCapabilityToken(t *testing.T) {
	env := map[string]string{
		"GH_TOKEN":       "host-token",
		"GITHUB_TOKEN":   "host-token",
		"GITHUB_API_URL": "https://api.github.com",
		"PATH":           os.Getenv("PATH"),
		"NO_PROXY":       "example.test",
		"no_proxy":       "example.test",
	}
	applyGitGatewayEnvironment(env, &GitGatewayBinding{
		GitBaseURL:      "http://127.0.0.1:43210/git",
		APIBaseURL:      "http://127.0.0.1:43210/api",
		CapabilityToken: "lx_gitcap_real-gh-check",
	})
	if _, ok := env["GH_TOKEN"]; ok {
		t.Fatal("gateway injected GH_TOKEN, which gh would send to api.github.com")
	}
	if _, ok := env["GITHUB_TOKEN"]; ok {
		t.Fatal("gateway retained GITHUB_TOKEN")
	}
	if gh, err := exec.LookPath("gh"); err == nil {
		// Exercise the installed gh binary with the exact sanitized environment.
		// --version is local-only and proves no credential is required or
		// implicitly supplied by this gateway setup.
		home := t.TempDir()
		cmd := exec.Command(gh, "--version")
		cmd.Env = []string{"PATH=" + env["PATH"], "HOME=" + home, "GH_CONFIG_DIR=" + t.TempDir(), "GITHUB_API_URL=" + env["GITHUB_API_URL"], "NO_PROXY=" + env["NO_PROXY"], "no_proxy=" + env["no_proxy"]}
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("sanitized gh --version failed: %v (%s)", err, output)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		status := exec.CommandContext(ctx, gh, "auth", "status", "--hostname", "api.github.com")
		status.Env = cmd.Env
		output, err := status.CombinedOutput()
		if err == nil {
			t.Fatalf("gh auth status unexpectedly succeeded without a token: %s", output)
		}
		if strings.Contains(string(output), "lx_gitcap_") {
			t.Fatalf("gh auth status output leaked capability token: %s", output)
		}
	}
}

func TestGitGatewayGlobalConfigSupportsGitAndCommitWithoutHostConfig(t *testing.T) {
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git is unavailable")
	}
	home := t.TempDir()
	global, err := os.CreateTemp(t.TempDir(), "global-gitconfig-")
	if err != nil {
		t.Fatal(err)
	}
	globalPath := global.Name()
	_ = global.Close()
	auth, err := os.CreateTemp(t.TempDir(), "gateway-auth-")
	if err != nil {
		t.Fatal(err)
	}
	authPath := auth.Name()
	_ = auth.Close()
	if err := os.WriteFile(authPath, []byte("Authorization: Bearer lx_gitcap_test\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"HOME": home, "PATH": os.Getenv("PATH")}
	applyGitGatewayEnvironment(env, &GitGatewayBinding{
		GitBaseURL:       "http://127.0.0.1:43210/git",
		APIBaseURL:       "http://127.0.0.1:43210/api",
		CapabilityToken:  "lx_gitcap_test",
		GlobalConfigPath: globalPath,
		AuthHeaderPath:   authPath,
	})
	commandEnv := make([]string, 0, len(env))
	for key, value := range env {
		commandEnv = append(commandEnv, key+"="+value)
	}
	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command(git, args...)
		cmd.Dir = dir
		cmd.Env = commandEnv
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, output)
		}
	}
	runGit("", "config", "--global", "--list")
	runGit("", "config", "--global", "user.name", "Linger Bot")
	runGit("", "config", "--global", "user.email", "bot@example.com")
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.Mkdir(repo, 0o700); err != nil {
		t.Fatal(err)
	}
	runGit(repo, "init")
	if err := os.WriteFile(filepath.Join(repo, "file.txt"), []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	runGit(repo, "add", "file.txt")
	runGit(repo, "commit", "-m", "initial")
	contents, err := os.ReadFile(globalPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(contents), "Linger Bot") || strings.Contains(string(contents), "extraHeader") {
		t.Fatalf("unsafe or missing global config contents: %q", contents)
	}
}

func TestMalformedGitGatewayBindingLeavesNeutralGitConfig(t *testing.T) {
	env := map[string]string{
		"GITHUB_TOKEN":        "host-secret",
		"GH_TOKEN":            "host-secret",
		"GIT_CONFIG":          "/tmp/evil",
		"GIT_CONFIG_GLOBAL":   "/tmp/host-config",
		"GIT_CONFIG_NOSYSTEM": "0",
	}
	applyGitGatewayEnvironment(env, &GitGatewayBinding{APIBaseURL: "http://127.0.0.1:1/api"})
	if env["GIT_CONFIG_GLOBAL"] != os.DevNull || env["GIT_CONFIG_NOSYSTEM"] != "1" || env["GIT_CONFIG_COUNT"] != "0" {
		t.Fatalf("malformed binding left non-neutral git config: %+v", env)
	}
	for _, key := range []string{"GITHUB_TOKEN", "GH_TOKEN", "GIT_CONFIG"} {
		if _, ok := env[key]; ok {
			t.Fatalf("malformed binding retained %s", key)
		}
	}
}

func TestGitGatewayUsageGuidanceDocumentsLoopbackAuthFile(t *testing.T) {
	got := appendGitGatewayUsageGuidance("inspect repository")
	for _, want := range []string{
		"$GITHUB_API_URL",
		"curl -fsS -H \"@$LINGER_GIT_GATEWAY_AUTH_HEADER_FILE\"",
		"GH_TOKEN and GITHUB_TOKEN are intentionally unavailable",
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("gateway guidance missing %q: %q", want, got)
		}
	}
}

func TestGitGatewayEnvironmentAuthenticatesCurlWithHeaderFile(t *testing.T) {
	curl, err := exec.LookPath("curl")
	if err != nil {
		t.Skip("curl is unavailable")
	}
	const realPAT = "github_pat_curl_upstream_only"
	var seenAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()
	proxy, err := gitgateway.NewProxy(gitgateway.ProxyOptions{
		Policy:             gitgateway.Policy{Enabled: true, AllowedRepos: []string{"oldwinter/linger"}},
		Tokens:             gitgateway.NewStaticPATSource(realPAT),
		Transport:          upstream.Client().Transport,
		APIUpstreamBaseURL: upstream.URL,
		GitUpstreamBaseURL: upstream.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	lease, err := proxy.MintLease(gitgateway.OperationLeaseSpec{OperationID: "curl-auth-test"})
	if err != nil {
		t.Fatal(err)
	}
	defer lease.Release()
	env := map[string]string{"PATH": os.Getenv("PATH")}
	applyGitGatewayEnvironment(env, &GitGatewayBinding{
		GitBaseURL: lease.GitBaseURL, APIBaseURL: lease.APIBaseURL,
		CapabilityToken: lease.CapabilityToken, GlobalConfigPath: lease.GlobalConfigPath,
		AuthHeaderPath: lease.AuthHeaderPath,
	})
	cmd := exec.Command(curl, "-fsS", "-H", "@"+env["LINGER_GIT_GATEWAY_AUTH_HEADER_FILE"], env["GITHUB_API_URL"]+"/repos/oldwinter/linger/pulls")
	cmd.Env = []string{"PATH=" + env["PATH"], "GITHUB_API_URL=" + env["GITHUB_API_URL"], "LINGER_GIT_GATEWAY_AUTH_HEADER_FILE=" + env["LINGER_GIT_GATEWAY_AUTH_HEADER_FILE"], "NO_PROXY=" + env["NO_PROXY"], "no_proxy=" + env["no_proxy"]}
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("curl gateway request failed: %v (%s)", err, output)
	}
	if seenAuth != "Bearer "+realPAT || strings.Contains(seenAuth, lease.CapabilityToken) {
		t.Fatalf("upstream auth = %q", seenAuth)
	}
}
