package provider

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// The forwarding script and the native entry point use this same binary.
// Inspect the isolated login before handing ACP to the standard test CLI.
func init() {
	fake := os.Getenv("TEST_AGY_ROUTING_ACP")
	if fake == "" || len(os.Args) < 2 {
		return
	}
	if os.Args[1] == "--version" {
		fmt.Println("agy 1.6.4")
		os.Exit(0)
	}
	if os.Args[1] != "acp" {
		os.Exit(2)
	}
	dir := ""
	for i, arg := range os.Args {
		if arg == "--gemini-dir" && i+1 < len(os.Args) {
			dir = filepath.Join(os.Args[i+1], "antigravity-cli")
		}
	}
	if !filepath.IsAbs(dir) {
		os.Exit(2)
	}
	has := func(name string) bool { _, err := os.Stat(filepath.Join(dir, name)); return err == nil }
	hasLogin := has("antigravity-oauth-token") || has("antigravity-oauth-token-unified") && has("antigravity-oauth-token-unified-session")
	env := map[string]string{"HOME": os.Getenv("HOME"), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": os.Getenv("AGY_CLI_FORCE_FILE_TOKEN_STORAGE")}
	keychain, _ := ws.AntigravityKeychainEligibility("darwin", env, dir)
	mode := os.Getenv("TEST_AGY_RESPONSE")
	if !keychain && !hasLogin {
		mode = "signed-out"
	}
	if keychain && hasLogin {
		if err := os.WriteFile(os.Getenv("TEST_AGY_FALLBACK"), []byte("unexpected login"), 0600); err != nil {
			os.Exit(2)
		}
	}
	if err := syscall.Exec(fake, append([]string{fake}, os.Args[1:]...), append(os.Environ(), "NATIVE_AGY_FAKE="+mode)); err != nil {
		os.Exit(2)
	}
}

func TestAntigravityLoginSourceAndCooldown(t *testing.T) {
	fake := buildAntigravityFakeBinary(t)
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const legacy = "antigravity-oauth-token"
	const unified = legacy + "-unified"
	for _, tc := range []struct {
		name, store         string
		forward, configured bool
	}{
		{"forward", legacy, true, false},
		{"configured-forward", "both", true, true},
		{"native", unified, false, false},
		{"native-legacy", legacy, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin, work := t.TempDir(), t.TempDir()
			agy := filepath.Join(bin, "agy")
			requests := filepath.Join(work, "requests")
			env := map[string]string{
				"PATH": bin, "HOME": t.TempDir(), "ORCA_CLI_COMMAND": mockAntigravityKeychain(t, bin),
				"TEST_AGY_ROUTING_ACP":  fake,
				"TEST_AGY_BINARY":       exe,
				"TEST_AGY_RESPONSE":     "midturn-quota-429-after-text",
				"TEST_AGY_FALLBACK":     filepath.Join(work, "fallback"),
				"AGY_FAKE_RECORD":       requests,
				"AGY_FAKE_EXTRA_MODELS": "claude-opus-4-6",
				"AGY_FAKE_EXTRA_PAIRS":  "claude-opus-4-6",
			}
			nativeCLI := func() {
				t.Helper()
				if err := os.Link(exe, agy+".new"); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(agy+".new", agy); err != nil {
					t.Fatal(err)
				}
			}
			if tc.forward {
				writeAntigravityTestFile(t, agy, "#!/bin/sh\nexec \"$TEST_AGY_BINARY\" \"$@\"\n")
			} else {
				nativeCLI()
			}
			source := ws.AntigravityUserAppDataDir(env)
			store := func(email string) {
				t.Helper()
				login := testAntigravityOAuthPayload(t, email, "test", "fixture")
				if tc.store != unified {
					writeAntigravityTestFile(t, filepath.Join(source, legacy), login)
				}
				if tc.store != legacy {
					writeAntigravityTestFile(t, filepath.Join(source, unified), login)
					writeAntigravityTestFile(t, filepath.Join(source, unified+"-session"), "{}")
				}
			}
			store("file@example.com")
			host, state, active := ws.ReadAntigravityHostActivePublicIdentityState(env)
			if !active || state != ws.AntigravityIdentityKnown {
				t.Fatal("missing fake Keychain")
			}
			options := DiscoveryOptions{Runtimes: []string{"antigravity"}, Environment: env, TempBase: t.TempDir(), Timeout: 10 * time.Second}
			if tc.configured {
				options.ConfiguredPaths = map[string]string{"antigravity": agy}
				options.ConfiguredPathSources = map[string]string{"antigravity": "config"}
			}
			now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
			clock := func() time.Time { return now }
			x := Executor{RuntimeHomeRoot: t.TempDir(), TempBase: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(clock), Now: clock}
			spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Prompt: "test", Environment: env,
				TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "routing-" + tc.name, TaskID: "task", WorkingDirectory: work}
			t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(spec.ScopeID) })
			discover := func() {
				t.Helper()
				d, err := Discover(t.Context(), options)
				if err != nil || len(d.Diagnostics) != 1 {
					t.Fatalf("discovery failed: %v", err)
				}
				v := d.Diagnostics[0]
				if v.Status != "ready" || v.ExecutableOverride != "" || !v.AccountIdentityKnown {
					t.Fatalf("unexpected discovery: %s", v.Status)
				}
				if v.AccountKeyHash != host.AccountKeyHash || v.AntigravityLoginSource != ws.AntigravityStorageKeychain {
					t.Error("discovery misattributed the Keychain login")
				}
				spec.ExecutablePath = v.ExecutablePath
				spec.AntigravityLoginSource = v.AntigravityLoginSource
				spec.AccountKeyHash, spec.AccountEmail, spec.AccountIdentityKnown = v.AccountKeyHash, v.AccountEmail, v.AccountIdentityKnown
			}
			count := func() int { data, _ := os.ReadFile(requests); return bytes.Count(data, []byte("session/prompt")) }
			run := func(model string, blocked bool) Result {
				t.Helper()
				before := count()
				spec.Model = model
				op, err := x.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				result := <-op.Result
				delta := count() - before
				if result.CooldownBlocked != blocked || blocked && delta != 0 || !blocked && delta != 1 {
					t.Fatalf("%s: blocked=%t prompts=%d", model, result.CooldownBlocked, delta)
				}
				if blocked && result.AccountEmail != host.Email {
					t.Fatal("cooldown charged to another login")
				}
				return result
			}
			checkScope := func() string {
				t.Helper()
				scope := ws.AntigravityAccountIdentityFingerprint(env)
				checked, inc := ws.AntigravityAccountIdentityFingerprintChecked(env)
				_, session := ws.AntigravitySessionFingerprints(env)
				if scope == "" || inc || scope != checked || scope != session {
					t.Fatal("monitor and execution disagree on the active login")
				}
				return scope
			}
			scope := checkScope()
			discover()
			if count() != 0 {
				t.Fatal("discovery sent a prompt")
			}
			result := run("gemini-pro", false)
			if result.FailureCode != "rate_limited" || result.AccountEmail != host.Email || result.QuotaLimit == nil || result.QuotaLimit.ModelBucket != "gemini" {
				t.Fatal("incorrect Keychain 429 attribution")
			}
			reset := result.QuotaLimit.ResetsAt
			if reset.Sub(now) != 122*time.Hour+46*time.Minute+56*time.Second {
				t.Fatal("lost provider reset")
			}
			env["TEST_AGY_RESPONSE"] = "turn"
			run("gemini-flash", true)
			if run("claude-opus-4-6", false).Status != "completed" {
				t.Fatal("other model bucket blocked")
			}
			spec.Model = "gemini-pro"
			if file, ok := ws.ReadAntigravityLocalPublicIdentity(env); !ok {
				t.Fatal("missing test login")
			} else if _, _, blocked := activeQuotaCooldownForSpecWithIdentity(x.QuotaCooldown, spec, scope, file.AccountKeyHash); blocked {
				t.Fatal("Keychain limit blocked the inactive file account")
			}
			if tc.forward {
				nativeCLI()
				run("gemini-pro", true)
			} else {
				store("different@example.com")
			}
			discover()
			if checkScope() != scope {
				t.Fatal("inactive login changed the Keychain cooldown scope")
			}
			now = reset.Add(-time.Second)
			run("gemini-pro", true)
			now = reset.Add(time.Second)
			if run("gemini-pro", false).Status != "completed" {
				t.Fatal("cooldown outlived reset")
			}
			if _, err := os.Stat(env["TEST_AGY_FALLBACK"]); !os.IsNotExist(err) {
				t.Fatal("Keychain process received a fallback login")
			}
		})
	}
}
