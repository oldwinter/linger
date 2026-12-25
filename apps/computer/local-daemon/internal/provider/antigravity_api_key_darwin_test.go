package provider

import (
	"bytes"
	"context"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityAPIKeyFallbackAndCooldown(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"} {
		t.Run(key, func(t *testing.T) {
			bin, work := t.TempDir(), t.TempDir()
			forward, forced := filepath.Join(bin, "agy"), filepath.Join(t.TempDir(), "agy")
			writeAntigravityTestFile(t, forward, "#!/bin/sh\nexec \"$TEST_AGY_BINARY\" \"$@\"\n")
			writeAntigravityTestFile(t, forced, `#!/bin/sh
if [ "$1" = --version ]; then echo "agy 1.6.4"; exit 0; fi
export AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1
if [ "$TEST_FILE_MODE" = file-quota ]; then exec "$TEST_AGY_BINARY" "$@"; fi
export NATIVE_AGY_FAKE="$TEST_FILE_MODE"
exec "$TEST_AGY_ROUTING_ACP" "$@"
`)
			record := filepath.Join(work, "requests")
			env := map[string]string{
				"HOME": t.TempDir(), "PATH": bin, "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin),
				"TEST_AGY_BINARY": exe, "TEST_AGY_ROUTING_ACP": fake, "TEST_AGY_RESPONSE": "midturn-quota-429-after-text",
				"TEST_AGY_FALLBACK": filepath.Join(work, "unexpected"), "AGY_FAKE_RECORD": record, key: "fixture",
			}
			const fileEmail = "file@example.com"
			login := filepath.Join(ws.AntigravityUserAppDataDir(env), "antigravity-oauth-token")
			signIn := func() { writeAntigravityTestFile(t, login, testAntigravityOAuthPayload(t, fileEmail, "test", "file")) }
			signIn()
			x := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(time.Now)}
			count := func(method string) int { data, _ := os.ReadFile(record); return bytes.Count(data, []byte(method)) }
			discover := func(mode, email string, auth int) OperationSpec {
				t.Helper()
				opts := DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: maps.Clone(env), TempBase: t.TempDir(), Timeout: 10 * time.Second}
				if mode != "" {
					opts.Environment["TEST_FILE_MODE"] = mode
					opts.ConfiguredPaths = map[string]string{"antigravity": forced}
					opts.ConfiguredPathSources = map[string]string{"antigravity": "config"}
				}
				before, prompts := count("authenticate"), count("session/prompt")
				d, err := Discover(t.Context(), opts)
				if err != nil || len(d.Diagnostics) != 1 || d.Diagnostics[0].Status != "ready" {
					t.Fatalf("discovery failed: %v", err)
				}
				v := d.Diagnostics[0]
				if v.AccountEmail != email || (v.AccountKeyHash == "") != (email == "") || !v.AccountIdentityKnown ||
					(v.AntigravityLoginSource == ws.AntigravityStorageAPIKey) != (auth == 1) {
					t.Errorf("%s: incorrect discovery identity", mode)
				}
				if count("session/prompt") != prompts || count("authenticate")-before != auth {
					t.Errorf("%s: unexpected prompt or API key selection in discovery", mode)
				}
				return OperationSpec{Provider: "antigravity", OperationKind: "run.start", Prompt: "test", Environment: opts.Environment,
					ExecutablePath: v.ExecutablePath, ExecutableOverride: v.ExecutableOverride, ExecutableOverrideSource: v.ExecutableOverrideSource,
					AntigravityLoginSource: v.AntigravityLoginSource, AccountKeyHash: v.AccountKeyHash, AccountEmail: v.AccountEmail, AccountIdentityKnown: v.AccountIdentityKnown,
					TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "fallback-" + key, TaskID: "task", WorkingDirectory: work}
			}
			run := func(s OperationSpec, email string, limited, blocked bool, auth int) {
				t.Helper()
				s.Model = "gemini-flash"
				if limited && !blocked {
					s.Model = "gemini-pro"
				}
				before, prompts := count("authenticate"), count("session/prompt")
				op, err := x.Start(t.Context(), s, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				r := <-op.Result
				wantPrompts := 1
				if blocked {
					wantPrompts = 0
				}
				if r.CooldownBlocked != blocked || count("session/prompt")-prompts != wantPrompts || count("authenticate")-before != auth {
					t.Fatalf("unexpected ACP calls or cooldown: blocked=%t code=%s", r.CooldownBlocked, r.FailureCode)
				}
				if limited {
					if r.FailureCode != "rate_limited" || r.QuotaLimit == nil || r.QuotaLimit.ModelBucket != "gemini" || r.AccountEmail != email || r.QuotaLimit.AccountEmail != email || !r.AccountIdentityKnown {
						t.Fatal("quota attributed to a different login")
					}
				} else if r.Status != "completed" {
					t.Fatalf("valid file login failed: %s", r.FailureCode)
				}
			}
			const host = "host@example.com"
			a := discover("", host, 0)
			t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(a.ScopeID) })
			run(a, host, true, false, 0)
			b := discover("token-file", fileEmail, 0)
			run(b, fileEmail, false, false, 0)

			// The same public file identity is still present, but ACP rejects its grant.
			api := discover("signed-out-quota", "", 1)
			run(api, "", true, false, 1)
			run(api, "", true, true, 0)
			// Discovery can be stale by the time a grant expires. A different
			// key has its own limit. On retry, ACP can authenticate but must
			// stop before session/prompt even with the old file diagnostic.
			stale := b
			stale.Environment = maps.Clone(b.Environment)
			stale.Environment["TEST_FILE_MODE"] = "signed-out-quota"
			stale.Environment[key] = "second-fixture"
			run(stale, "", true, false, 1)
			run(stale, "", true, true, 1)
			// The old catalog can include a model the fallback key cannot use.
			// Its active limit takes precedence over rejecting that model.
			stale.Model = "gemini-unavailable-tier"
			stale.ThinkingLevel = "high"
			configs, prompts := count("session/set_config_option"), count("session/prompt")
			op, err := x.Start(t.Context(), stale, func(context.Context, protocol.Event) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			if got := <-op.Result; !got.CooldownBlocked || got.ModelRejected || got.FailureCode != "rate_limited" ||
				configs != count("session/set_config_option") || prompts != count("session/prompt") {
				t.Fatalf("cooling fallback reached model selection: %s", got.FailureCode)
			}
			if err := os.Remove(login); err != nil {
				t.Fatal(err)
			}
			run(discover("token-file", "", 1), "", true, true, 0)
			signIn()
			run(discover("token-file", fileEmail, 0), fileEmail, false, false, 0)
			run(discover("file-quota", fileEmail, 0), fileEmail, true, false, 0)
			run(b, fileEmail, true, true, 0)
			run(a, host, true, true, 0)
		})
	}
}
