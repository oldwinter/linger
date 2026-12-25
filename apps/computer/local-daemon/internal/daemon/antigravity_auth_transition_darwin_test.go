package daemon

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// The linked test executable and the fake security command see the same login.
func init() {
	marker := os.Getenv("TEST_AGY_KEYCHAIN_LOGIN")
	if marker == "" || len(os.Args) < 2 {
		return
	}
	if os.Args[1] == "--version" {
		fmt.Println("agy 1.6.4")
		os.Exit(0)
	}
	mode := "signed-out"
	if _, err := os.Stat(marker); err == nil {
		mode = "midturn-quota-429-after-text"
	}
	fake := os.Getenv("TEST_AGY_TRANSITION_ACP")
	if os.Args[1] != "acp" || syscall.Exec(fake, append([]string{fake}, os.Args[1:]...), append(os.Environ(), "NATIVE_AGY_FAKE="+mode)) != nil {
		os.Exit(1)
	}
}

func TestAntigravityCredentialTransitions(t *testing.T) {
	fake := filepath.Join(t.TempDir(), "fake-acp")
	cmd := exec.CommandContext(t.Context(), "go", "test", "-trimpath", "-c", "-o", fake, "../provider/native")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build fake ACP: %v\n%s", err, out)
	}
	for _, key := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"} {
		for _, route := range []string{"monitor", "catalog", "native", "forward"} {
			t.Run(key+"/"+route, func(t *testing.T) {
				testAntigravityCredentialTransition(t, fake, key, route)
			})
		}
	}
}

func testAntigravityCredentialTransition(t *testing.T, fake, key, route string) {
	put := func(path, body string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	bin, work := t.TempDir(), t.TempDir()
	orca, agy := filepath.Join(bin, "orca"), filepath.Join(bin, "agy")
	login, expired, log := filepath.Join(work, "login"), filepath.Join(work, "expired"), filepath.Join(work, "requests")
	put(filepath.Join(bin, "security"), "#!/bin/sh\n[ -f \""+login+"\" ] || exit 44\n")
	put(orca, `#!/bin/sh
echo '{"ok":true,"result":{"activeAccountId":"host","accounts":[{"id":"host","subject":"host","email":"host@example.com"}],"currentAccount":{"subject":"host","email":"host@example.com","identityKnown":true}}}'
`)
	t.Setenv("PATH", bin)
	ws.InvalidateAntigravityOrcaIdentityCache()
	t.Cleanup(ws.InvalidateAntigravityOrcaIdentityCache)
	env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": orca, "TEST_AGY_TRANSITION_ACP": fake, "AGY_FAKE_RECORD": log, key: "fixture"}
	opts := provider.DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 10 * time.Second}
	keychain := route == "native" || route == "forward"
	fileLogin := func() {
		put(filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token"), `{"sub":"file","email":"file@example.com","access_token":"fixture","refresh_token":"grant"}`)
	}
	if keychain {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		program := agy
		if route == "forward" {
			program = filepath.Join(bin, "native")
			put(agy, "#!/bin/sh\nexec \""+program+"\" \"$@\"\n")
		}
		if err := os.Link(exe, program); err != nil {
			t.Fatal(err)
		}
		env["TEST_AGY_KEYCHAIN_LOGIN"] = login
	} else {
		put(login, "1")
		fileLogin()
		agy = filepath.Join(t.TempDir(), "agy")
		put(agy, `#!/bin/sh
if [ "$1" = --version ]; then echo "agy 1.6.4"; exit 0; fi
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 NATIVE_AGY_FAKE=token-file
if [ -f "$TEST_EXPIRED" ]; then export NATIVE_AGY_FAKE="$TEST_RESPONSE"; fi
exec "$TEST_AGY_TRANSITION_ACP" "$@"
`)
		env["TEST_EXPIRED"], env["TEST_RESPONSE"] = expired, "signed-out-quota"
		env["AGY_FAKE_EXTRA_MODELS"], env["AGY_FAKE_EXTRA_PAIRS"] = "claude-opus-4-6", "claude-opus-4-6"
		opts.ConfiguredPaths = map[string]string{"antigravity": agy}
		opts.ConfiguredPathSources = map[string]string{"antigravity": "config"}
	}
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	tracker := provider.NewQuotaCooldownTracker(clock)
	d := &Daemon{executor: provider.Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: tracker, Now: clock}}
	scope := "transition-" + key + "-" + route
	t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(scope) })
	count := func(method string) int { data, _ := os.ReadFile(log); return bytes.Count(data, []byte(method)) }
	var catalog provider.DiscoveryResult
	publish := func(next provider.DiscoveryResult) error {
		catalog = next
		d.ReconcileAntigravityDiscoveryBeforeCatalog(next.Diagnostics)
		d.ConfirmAntigravityObservedAccount(next.Diagnostics[0].AccountKeyHash)
		return nil
	}
	discover := func(source ws.AntigravityCredentialStorageMode) provider.OperationSpec {
		t.Helper()
		before := count("session/prompt")
		if len(catalog.Diagnostics) > 0 && route == "monitor" {
			ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
			defer cancel()
			refresh := make(chan struct{}, 1)
			refresh <- struct{}{}
			err := provider.MonitorRuntimeDiagnostics(ctx, provider.RuntimeMonitorOptions{
				Initial: catalog, Discovery: opts, Discover: provider.Discover, Refresh: refresh, RefreshInterval: time.Hour, FullRefreshEveryTicks: 4,
				QuotaCooldown: tracker, HasPendingAntigravityCredentialReconciliation: d.HasPendingAntigravityCredentialNotification,
				OnCredentialsChanged: func(string) { d.NotifyAntigravityCredentialsChanged() }, OnChanged: publish,
				AntigravityRefreshGeneration: func() uint64 { return 1 },
				OnAntigravityRefreshSettled: func(_ uint64, ready bool) {
					if ready {
						cancel()
					}
				},
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("monitor: %v", err)
			}
		} else {
			var next provider.DiscoveryResult
			var err error
			if len(catalog.Diagnostics) == 0 {
				next, err = provider.Discover(t.Context(), opts)
			} else {
				next, err = provider.RefreshRuntimeAuthentication(t.Context(), catalog, opts)
			}
			if err != nil || len(next.Diagnostics) != 1 {
				t.Fatalf("discovery: %v", err)
			}
			_ = publish(next)
		}
		v := catalog.Diagnostics[0]
		if !v.AccountIdentityKnown || (v.AccountEmail == "") != (source == ws.AntigravityStorageAPIKey) ||
			(v.AccountKeyHash == "") != (source == ws.AntigravityStorageAPIKey) {
			t.Fatal("discovery attributed the login to the wrong account")
		}
		if v.AntigravityFileRetry != (!keychain && source == ws.AntigravityStorageAPIKey) {
			t.Fatal("lost the wrapper's file retry signal")
		}
		if v.Status != "ready" || v.AntigravityLoginSource != source || count("session/prompt") != before {
			t.Fatalf("discovery: %s %s", v.Status, v.AntigravityLoginSource)
		}
		return provider.OperationSpec{Provider: "antigravity", OperationKind: "run.start", Model: "gemini-flash", Prompt: "test", Environment: maps.Clone(env), WorkingDirectory: work,
			TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: scope, TaskID: "task", ExecutablePath: agy, ExecutableOverride: v.ExecutableOverride,
			ExecutableOverrideSource: v.ExecutableOverrideSource, AccountKeyHash: v.AccountKeyHash, AccountEmail: v.AccountEmail,
			AccountIdentityKnown: v.AccountIdentityKnown, AntigravityLoginSource: v.AntigravityLoginSource,
			AntigravityFileRetry: v.AntigravityFileRetry, AntigravityFileLogin: v.AntigravityFileLogin}
	}
	reset := now.Add(122*time.Hour + 46*time.Minute + 56*time.Second)
	run := func(s provider.OperationSpec, email string, limited, blocked bool) {
		t.Helper()
		if limited && !blocked {
			s.Model = "gemini-pro"
		}
		before := count("session/prompt")
		op, err := d.executor.Start(t.Context(), s, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatal(err)
		}
		r := <-op.Result
		delta := count("session/prompt") - before
		if r.CooldownBlocked != blocked || blocked && delta != 0 || !blocked && delta != 1 {
			t.Errorf("blocked=%t prompts=%d code=%s", r.CooldownBlocked, delta, r.FailureCode)
		}
		if limited {
			if r.QuotaLimit == nil || r.FailureCode != "rate_limited" || r.QuotaLimit.ModelBucket != "gemini" ||
				r.AccountEmail != email || r.QuotaLimit.AccountEmail != email || !r.AccountIdentityKnown || !r.QuotaLimit.ResetsAt.Equal(reset) {
				t.Error("lost quota identity or reset")
			}
		} else if r.Status != "completed" {
			t.Errorf("eligible login failed: %s", r.FailureCode)
		}
	}
	if keychain {
		keyOnly := discover(ws.AntigravityStorageAPIKey)
		put(login, "1")
		if route == "forward" {
			// A previously absent script login is not evidence that it forces
			// file storage. A new, unused file must not override the Keychain.
			fileLogin()
		}
		ws.InvalidateAntigravityOrcaIdentityCache()
		run(keyOnly, "host@example.com", true, false)
		run(keyOnly, "host@example.com", true, true)
		run(discover(ws.AntigravityStorageKeychain), "host@example.com", true, true)
		if err := os.Remove(login); err != nil {
			t.Fatal(err)
		}
		ws.InvalidateAntigravityOrcaIdentityCache()
		run(keyOnly, "", false, false)
		run(discover(ws.AntigravityStorageAPIKey), "", false, false)
		put(login, "1")
		ws.InvalidateAntigravityOrcaIdentityCache()
		run(keyOnly, "host@example.com", true, true)
		return
	}
	file := discover(ws.AntigravityStorageFileStore)
	put(expired, "1")
	run(file, "", true, false)
	run(file, "", true, true)
	// A prestart can already have authenticated the key via session/list.
	warm := file
	warm.Environment = maps.Clone(file.Environment)
	warm.Environment["AGY_FAKE_CAPABILITIES"] = "full"
	warm.Environment["TEST_RESPONSE"] = "signed-out"
	auth, prompts := count("authenticate"), count("session/prompt")
	prep, err := d.executor.PrepareProvider(t.Context(), warm)
	if err != nil || !prep.PreparedParked || count("authenticate") != auth+1 || count("session/prompt") != prompts {
		t.Fatalf("prepare failed to park authenticated key: %v", err)
	}
	initCount, sessions := count("initialize"), count("session/new")
	run(warm, "", true, true)
	if count("initialize") != initCount || count("session/new") != sessions+1 || count("authenticate") != auth+1 {
		t.Error("preauthenticated key was not reused")
	}
	keyOnly := discover(ws.AntigravityStorageAPIKey)
	run(keyOnly, "", true, true)
	other := keyOnly
	other.Environment = maps.Clone(keyOnly.Environment)
	alias := "GOOGLE_API_KEY"
	if key == alias {
		alias = "GEMINI_API_KEY"
	}
	delete(other.Environment, key)
	other.Environment[alias], other.Environment["TEST_RESPONSE"] = env[key], "signed-out"
	run(other, "", true, true)
	other.Model = "claude-opus-4-6"
	run(other, "", false, false)
	other.Model = "gemini-flash"
	other.Environment[alias] = "different"
	run(other, "", false, false)
	if err := os.Remove(expired); err != nil {
		t.Fatal(err)
	}
	run(keyOnly, "", false, false)
	run(discover(ws.AntigravityStorageFileStore), "", false, false)
	put(expired, "1")
	env["TEST_RESPONSE"] = "signed-out"
	keyOnly = discover(ws.AntigravityStorageAPIKey)
	now = reset.Add(-time.Second)
	run(keyOnly, "", true, true)
	now = reset.Add(time.Second)
	run(keyOnly, "", false, false)
}
