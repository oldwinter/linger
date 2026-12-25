package provider

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityProbeSeparatesStoreFromAccount(t *testing.T) {
	bin := t.TempDir()
	helper, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	orca := mockAntigravityKeychain(t, bin)
	writeAntigravityTestFile(t, filepath.Join(bin, "agy"), "#!/bin/sh\nexec \"$HELPER\" \"$@\"\n")
	env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": orca, "HELPER": helper, testAgyProtocolHelperEnv: filepath.Join(t.TempDir(), "probe.json")}
	dir := ws.AntigravityUserAppDataDir(env)
	writeAntigravityTestFile(t, filepath.Join(dir, "settings.json"), "{}")
	logins := []string{"antigravity-oauth-token", "antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"}
	for _, name := range logins {
		writeAntigravityTestFile(t, filepath.Join(dir, name), testAntigravityOAuthPayload(t, "file@example.com", "access", "refresh"))
	}
	opts := DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second}
	noSeed := func(t *testing.T) {
		t.Helper()
		data, err := os.ReadFile(env[testAgyProtocolHelperEnv])
		var meta struct{ AppDataEntries []string }
		if err != nil || json.Unmarshal(data, &meta) != nil || !slices.Contains(meta.AppDataEntries, "settings.json") {
			t.Fatal("no probe metadata")
		}
		for _, name := range logins {
			if slices.Contains(meta.AppDataEntries, name) {
				t.Errorf("probe received stale %s", name)
			}
		}
		if err := os.Remove(env[testAgyProtocolHelperEnv]); err != nil {
			t.Fatal(err)
		}
	}
	if _, state, active := ws.ReadAntigravityHostActivePublicIdentityState(env); !active || state != ws.AntigravityIdentityKnown {
		t.Fatal("expected initial mock account")
	}
	writeAntigravityTestFile(t, orca, "#!/bin/sh\nexit 1\n")
	for _, tc := range []struct {
		name, security string
		want           ws.AntigravityCredentialStorageMode
	}{
		{"unavailable", "1", ""}, {"account-unknown", "0", ws.AntigravityStorageKeychain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit "+tc.security+"\n")
			ws.InvalidateAntigravityOrcaIdentityCache()
			probe, err := native.ProbeAntigravity(t.Context(), native.NewInvocation(helper, nil).WithEnvironment(env), t.TempDir())
			if err != nil || !probe.AccountIdentityInconclusive || probe.LoginSource != tc.want || probe.AccountIdentityKnown || probe.AccountKeyHash != "" || probe.AccountEmail != "" {
				t.Errorf("wrong native probe source %q or account", probe.LoginSource)
			}
			noSeed(t)
			result, err := Discover(t.Context(), opts)
			if err != nil || len(result.Diagnostics) != 1 || result.Diagnostics[0].Status != "ready" {
				t.Fatalf("discovery failed: %v", err)
			}
			noSeed(t)
			check := func(path string, d RuntimeDiagnostic) {
				if !d.AccountIdentityInconclusive || d.AntigravityLoginSource != tc.want || d.AntigravityFileRetry || d.AccountIdentityKnown || d.AccountEmail != "" || d.AccountKeyHash != "" {
					t.Errorf("%s used stale identity or wrong store %q", path, d.AntigravityLoginSource)
				}
			}
			check("forwarder", result.Diagnostics[0])
			if tc.want == "" {
				return
			}
			prev := result.Diagnostics[0]
			prev.AntigravityLoginSource = ws.AntigravityStorageFileStore
			prev.AccountIdentityInconclusive, prev.AccountIdentityKnown = false, true
			prev.AccountEmail, prev.AccountKeyHash = "file@example.com", "file"
			before := DiscoveryResult{Diagnostics: []RuntimeDiagnostic{prev}}
			before.Installations = InstallationsFromDiagnostics(before.Diagnostics)
			kept := retainReadyRuntimesDuringTransientFailures(before, before, result, map[string]int{}, false)
			check("retention", kept.Diagnostics[0])
			next, err := refreshRuntimeAuthentication(t.Context(), before, opts, true)
			if err != nil {
				t.Fatal(err)
			}
			check("refresh", next.Diagnostics[0])
			noSeed(t)
		})
	}
}

func TestAntigravityFileLimitAfterLoginRefresh(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	for _, name := range []string{"opaque-unified", "opaque-legacy", "native-after-key", "native-after-unknown"} {
		t.Run(name, func(t *testing.T) {
			bin := t.TempDir()
			agy := filepath.Join(bin, "agy")
			file := "antigravity-oauth-token"
			grant := "opaque-grant"
			env := map[string]string{"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin), "FAKE": fake}
			if name == "opaque-legacy" {
				writeAntigravityTestFile(t, filepath.Join(bin, "security"), "#!/bin/sh\nexit 44\n")
			} else {
				env["GEMINI_API_KEY"] = "test-key"
				if name == "opaque-unified" {
					file += "-unified"
				} else {
					env["ORCA_CLI_COMMAND"] = filepath.Join(bin, "missing")
					grant = testAntigravityOAuthPayload(t, "file@example.com", "access", "refresh")
				}
			}
			env["LOGIN"] = file
			path := filepath.Join(ws.AntigravityUserAppDataDir(env), file)
			writeAntigravityTestFile(t, path, grant)
			writeAntigravityTestFile(t, agy, `#!/bin/sh
if [ "$1" = --version ]; then echo 'agy 1.6.4'; exit 0; fi
export NATIVE_AGY_FAKE=signed-out
for arg in "$@"; do
    if [ "$prev" = --gemini-dir ] && [ -f "$arg/antigravity-cli/$LOGIN" ] && [ "$EXPIRED" != 1 ]; then
        export NATIVE_AGY_FAKE=turn
    fi
    prev=$arg
done
exec "$FAKE" "$@"
`)
			spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Environment: env, WorkingDirectory: t.TempDir(), Model: "gemini-pro", TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope"}
			discover := func(expired bool) {
				t.Helper()
				if expired {
					env["EXPIRED"] = "1"
				}
				res, err := Discover(t.Context(), DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 8 * time.Second})
				delete(env, "EXPIRED")
				if err != nil || len(res.Diagnostics) != 1 || res.Diagnostics[0].Status != "ready" {
					t.Fatalf("discovery failed: %v", err)
				}
				d := res.Diagnostics[0]
				if expired && (d.AntigravityLoginSource != ws.AntigravityStorageAPIKey || !d.AntigravityFileRetry) || !expired && d.AntigravityLoginSource != ws.AntigravityStorageFileStore {
					t.Fatalf("wrong login %q", d.AntigravityLoginSource)
				}
				spec.ExecutablePath, spec.ExecutableOverride = d.ExecutablePath, d.ExecutableOverride
				spec.AntigravityFileLogin = d.AntigravityFileLogin
				spec.AntigravityLoginSource, spec.AntigravityFileRetry = d.AntigravityLoginSource, d.AntigravityFileRetry
				spec.AccountEmail, spec.AccountKeyHash, spec.AccountIdentityKnown = d.AccountEmail, d.AccountKeyHash, d.AccountIdentityKnown
			}
			replacing := name == "native-after-key" || name == "native-after-unknown"
			discover(name == "native-after-key")
			if name == "native-after-unknown" {
				spec.AntigravityLoginSource, spec.AntigravityFileRetry = "", false
			}

			now := time.Now()
			clock := func() time.Time { return now }
			calls := 0
			x := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(clock), Now: clock,
				NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
					return fakeFailoverRuntime{onStart: func(_ context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
						if profile.AntigravityFileWrapper != (prompt != "native") {
							t.Error("incorrect resident login mode")
						}
						if run.AntigravityQuotaBlocked(false) {
							return finishedRun(native.Outcome{Status: "failed", FailureCode: "rate_limited"}), nil
						}
						_, err := os.Stat(filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), file))
						if prompt == "native" && !os.IsNotExist(err) || prompt != "native" && err != nil {
							t.Error("incorrect file projection")
						}
						calls++
						if prompt == "native" {
							return finishedRun(native.Outcome{Status: "failed", FailureCode: "provider_error"}), nil
						}
						if prompt == "limit" {
							return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}), nil
						}
						return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
					}}, nil
				}}
			run := func(prompt string) Result {
				t.Helper()
				spec.TaskID, spec.Prompt = prompt, prompt
				op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return <-op.Result
			}
			if r := run("limit"); r.CooldownBlocked || r.FailureCode != "rate_limited" || calls != 1 {
				t.Fatal("missing initial file limit")
			}
			if replacing {
				writeAntigravityTestFile(t, agy, "\xcf\xfa\xed\xfe")
				if r := run("native"); r.CooldownBlocked || r.Status != "failed" || r.FailureCode != "provider_error" || r.AccountEmail != "" || calls != 2 {
					t.Fatalf("native replacement inherited file identity or limit, prompts=%d", calls)
				}
				return
			}
			x.QuotaCooldown.InvalidateAntigravityOAuth()
			discover(name == "opaque-unified")
			if r := run("retry"); !r.CooldownBlocked || r.AccountEmail != "" || calls != 1 {
				t.Fatalf("missed active file limit after refresh, prompts=%d", calls)
			}
			now = now.Add(2*time.Hour + time.Second)
			if r := run("expired"); r.Status != "completed" || calls != 2 {
				t.Fatal("file login did not recover at expiry")
			}
		})
	}
}
