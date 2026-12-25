package provider

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityKeychainRunDoesNotInheritFileAccountQuota(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir()}
	source := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(source, 0o700); err != nil {
		t.Fatal(err)
	}
	tokens := []string{"antigravity-oauth-token", "antigravity-oauth-token-unified", "antigravity-oauth-token-unified-session"}
	stale := testAntigravityOAuthPayload(t, "old@example.com", "old-access", "old-refresh")
	for _, token := range tokens {
		if err := os.WriteFile(filepath.Join(source, token), []byte(stale), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	spec := OperationSpec{
		Provider: "antigravity", OperationKind: "run.start", Model: "gemini-4-neon",
		ExecutablePath: "/usr/local/bin/agy", Environment: env, WorkingDirectory: t.TempDir(),
		TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope",
		TaskID: "task", Prompt: "available",
		AccountIdentityKnown: true, AccountEmail: "active@example.com", AccountKeyHash: "active",
	}
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	calls := 0
	var capturedProfile native.Profile
	executor := Executor{
		RuntimeHomeRoot: t.TempDir(), QuotaCooldown: NewQuotaCooldownTracker(clock), Now: clock,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "keychain" },
		NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
			capturedProfile = profile
			return fakeFailoverRuntime{onStart: func(_ context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
				calls++
				// A sandboxed CLI can fall back to a file when Keychain access fails.
				for _, token := range tokens {
					_, err := os.Stat(filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), token))
					if err == nil {
						prompt = "exhausted"
						break
					}
					if !os.IsNotExist(err) {
						return nil, err
					}
				}
				if prompt == "exhausted" {
					return finishedRun(native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 49h."}), nil
				}
				return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
			}}, nil
		},
	}

	// Simulate a previous file-backed launch, then a confirmed Keychain login.
	home, err := ws.PrepareAntigravityRuntimeHome(t.Context(), executor.RuntimeHomeRoot, env, ws.RuntimeHomeIdentity{
		TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
		ScopeID: spec.ScopeID, ProviderType: spec.Provider,
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := home.Close(); err != nil {
		t.Fatal(err)
	}
	pinned := pinOperationIdentityStart(executor, spec)
	pinned.hostKeychainActive = true
	pinned.hostActiveIdentity = ws.AntigravityPublicIdentity{AccountKeyHash: spec.AccountKeyHash, Email: spec.AccountEmail}
	pinned.accountKeyHash, pinned.adoptedEmail = spec.AccountKeyHash, spec.AccountEmail
	emit := func(context.Context, protocol.Event) error { return nil }
	start := func() Result {
		t.Helper()
		exec, err := executor.startSingle(t.Context(), spec, emit, pinned)
		if err != nil {
			t.Fatal(err)
		}
		return <-exec.Result
	}
	if res := start(); res.Status != "completed" {
		t.Fatalf("stale file account reached the Keychain run: status=%s failure=%s", res.Status, res.FailureCode)
	}
	if capturedProfile.AntigravityUseHostKeychain == nil || !*capturedProfile.AntigravityUseHostKeychain {
		t.Fatal("Executor did not pass the confirmed Keychain storage decision to native.Profile")
	}
	if _, _, active := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, "keychain", "active"); active {
		t.Fatal("file account poisoned the active account's Gemini cooldown")
	}
	spec.Prompt = "exhausted"
	if res := start(); res.FailureCode != "rate_limited" || res.CooldownBlocked || res.AccountEmail != spec.AccountEmail {
		t.Fatal("active account's native limit was lost or misattributed")
	}
	key, limit, active := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, pinned.credFingerprint, pinned.accountKeyHash)
	if !active || !limit.ResetsAt.Equal(now.Add(49*time.Hour)) {
		t.Fatal("expected a 49 hour cooldown for the active Gemini account")
	}
	if res := <-buildQuotaCooldownBlockedExecution(executor, spec, key, limit).Result; !res.CooldownBlocked || calls != 2 || res.AccountEmail != spec.AccountEmail {
		t.Fatalf("real Gemini limit not enforced: blocked=%v calls=%d", res.CooldownBlocked, calls)
	}
	if _, _, active := activeQuotaCooldownForSpecWithIdentity(executor.QuotaCooldown, spec, pinned.credFingerprint, pinned.hostIdentity.AccountKeyHash); active {
		t.Fatal("Keychain cooldown leaked to the file account")
	}
	for _, token := range tokens {
		if got, err := os.ReadFile(filepath.Join(source, token)); err != nil || string(got) != stale {
			t.Fatal("host file was modified")
		}
	}
}
