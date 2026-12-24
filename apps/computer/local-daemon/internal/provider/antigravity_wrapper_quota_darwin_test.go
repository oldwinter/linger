package provider

import (
	"context"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityFileWrapperWithHostKeychain(t *testing.T) {
	home := t.TempDir()
	bin := filepath.Join(home, "bin")
	write := func(path, content string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// Keep both metadata probes inside the test. security uses the process PATH.
	write(filepath.Join(bin, "security"), "#!/bin/sh\nexit 0\n")
	orca := filepath.Join(bin, "orca")
	write(orca, `#!/bin/sh
echo '{"ok":true,"result":{"activeAccountId":"host","accounts":[{"id":"host","email":"host@example.com","subject":"host"}],"currentAccount":{"email":"host@example.com","subject":"host","identityKnown":true}}}'
`)
	t.Setenv("PATH", bin)
	t.Cleanup(ws.InvalidateAntigravityOrcaIdentityCache)
	helper, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	agy := filepath.Join(bin, "agy")
	const wrapper = `#!/bin/sh
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
for arg in "$@"; do
    if [ "$prev" = "--gemini-dir" ] && [ ! -f "$arg/antigravity-cli/$TEST_LOGIN_FILE" ]; then
        export LINGER_TEST_AGY_PROTOCOL_MODE=auth-required
    fi
    prev=$arg
done
exec "$TEST_AGY_HELPER" "$@"
`
	outside := filepath.Join(home, "custom", "agy")
	write(agy, wrapper)
	write(outside, wrapper)
	env := map[string]string{"HOME": home, "PATH": bin, "ORCA_CLI_COMMAND": orca, "TEST_AGY_HELPER": helper, testAgyProtocolHelperEnv: filepath.Join(home, "probe.json")}
	const fileEmail = "file@example.com"
	const token = "antigravity-oauth-token"
	const unified = "antigravity-oauth-token-unified"
	env["TEST_LOGIN_FILE"] = token
	write(filepath.Join(ws.AntigravityUserAppDataDir(env), token), testAntigravityOAuthPayload(t, fileEmail, "test", "file"))
	host, state, active := ws.ReadAntigravityHostActivePublicIdentityState(env)
	if !active || state != ws.AntigravityIdentityKnown || host.Email != "host@example.com" {
		t.Fatal("fake Keychain not active")
	}
	file, ok := ws.ReadAntigravityLocalPublicIdentity(env)
	if !ok || file.Email != fileEmail {
		t.Fatal("missing file identity")
	}

	t.Run("native-keychain", func(t *testing.T) {
		// A native probe must never be able to fall back to the stale file login.
		for _, name := range []string{"antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session", "settings.json"} {
			write(filepath.Join(ws.AntigravityUserAppDataDir(env), name), "{}")
		}
		probe, err := native.ProbeAntigravity(t.Context(), native.NewInvocation(helper, nil).WithEnvironment(env), t.TempDir())
		if err != nil || probe.AccountKeyHash != host.AccountKeyHash {
			t.Fatalf("wrong Keychain probe identity: %v", err)
		}
		data, err := os.ReadFile(env[testAgyProtocolHelperEnv])
		var meta struct{ AppDataEntries []string }
		if err != nil || json.Unmarshal(data, &meta) != nil || !slices.Contains(meta.AppDataEntries, "settings.json") {
			t.Fatal("missing native probe settings")
		}
		for _, name := range []string{token, "antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"} {
			if slices.Contains(meta.AppDataEntries, name) {
				t.Errorf("native probe received %s", name)
			}
		}
	})

	t.Run("standalone-model-probe", func(t *testing.T) {
		probe, err := native.ProbeAntigravity(t.Context(), native.NewInvocation(agy, nil).WithEnvironment(env), t.TempDir())
		if err != nil || probe.AuthenticationRequired || probe.AccountKeyHash != file.AccountKeyHash {
			t.Fatalf("standalone probe lost the file login: %v", err)
		}
	})
	for _, tc := range []struct{ name, configured, source, login string }{
		{"path", "", "", token},
		{"configured-path", agy, "config", token},
		{"environment", agy, "env", token},
		{"outside-path", outside, "config", token},
		{"path-unified", "", "", unified},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := maps.Clone(env)
			if tc.login == unified {
				env["HOME"] = t.TempDir()
				env["TEST_LOGIN_FILE"] = unified
				dir := ws.AntigravityUserAppDataDir(env)
				write(filepath.Join(dir, unified), testAntigravityOAuthPayload(t, fileEmail, "test", "file"))
				write(filepath.Join(dir, unified+"-session"), "")
			}
			result, err := Discover(t.Context(), DiscoveryOptions{
				Runtimes: []string{"antigravity"}, ConfiguredPaths: map[string]string{"antigravity": tc.configured},
				ConfiguredPathSources: map[string]string{"antigravity": tc.source}, Environment: env, TempBase: t.TempDir(), Timeout: 5 * time.Second,
			})
			if err != nil || len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" {
				t.Fatalf("wrapper discovery failed: %v", err)
			}
			diag := result.Diagnostics[0]
			if diag.AccountKeyHash != file.AccountKeyHash || diag.AccountEmail != fileEmail {
				t.Error("discovery reported the wrong wrapper account")
			}
			spec := OperationSpec{
				Provider: "antigravity", OperationKind: "run.start", Model: "gemini-pro", Environment: env,
				ExecutablePath: diag.ExecutablePath, ExecutableOverride: diag.ExecutableOverride, ExecutableOverrideSource: diag.ExecutableOverrideSource,
				AccountIdentityKnown: diag.AccountIdentityKnown, AccountKeyHash: diag.AccountKeyHash, AccountEmail: diag.AccountEmail,
				TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", TaskID: "task", WorkingDirectory: t.TempDir(),
			}
			calls := 0
			executor := Executor{
				RuntimeHomeRoot: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(time.Now),
				AntigravityCredentialFingerprint: func(map[string]string) string { return "probe" },
				NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
					return fakeFailoverRuntime{onStart: func(_ context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
						calls++
						_, err := os.Stat(filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), tc.login))
						if os.IsNotExist(err) {
							return finishedRun(native.Outcome{Status: "failed", Error: "Authentication required", FailureCode: "authentication_required"}), nil
						}
						if err != nil {
							return nil, err
						}
						if prompt == "exhausted" {
							return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 49h."}), nil
						}
						return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
					}}, nil
				},
			}
			start := func(prompt string) Result {
				t.Helper()
				spec.Prompt = prompt
				execution, err := executor.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return <-execution.Result
			}
			if res := start("available"); res.Status != "completed" {
				t.Fatalf("ready wrapper lost its login: %s", res.FailureCode)
			}
			if res := start("exhausted"); res.FailureCode != "rate_limited" || res.AccountEmail != fileEmail || res.CooldownBlocked {
				t.Fatal("wrong file limit attribution")
			}
			if res := start("retry"); !res.CooldownBlocked || calls != 2 || res.AccountEmail != fileEmail {
				t.Fatal("file cooldown was not enforced")
			}
			if _, _, blocked := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, "probe", host.AccountKeyHash); blocked {
				t.Fatal("wrapper quota blocked the Keychain account")
			}
		})
	}
}
