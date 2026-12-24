package provider

import (
	"context"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityInPlaceUnifiedLoginWatch(t *testing.T) {
	env := map[string]string{"HOME": t.TempDir()}
	dir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "antigravity-oauth-token-unified")
	if err := os.WriteFile(path, []byte("first"), 0o600); err != nil {
		t.Fatal(err)
	}
	before := snapshotAntigravityAppDataWatch(env)
	if err := os.WriteFile(path, []byte("second"), 0o600); err != nil {
		t.Fatal(err)
	}
	after := snapshotAntigravityAppDataWatch(env)
	after.dirStat = before.dirStat // A write need not change directory metadata.
	if before == after {
		t.Fatal("in-place unified login replacement did not wake discovery")
	}
}

func TestAntigravityWrapperLimitWhileIdentityChanges(t *testing.T) {
	payload := testAntigravityOAuthPayload(t, "b@example.com", "b", "grant-b")
	b, ok := ws.ParseAntigravityPublicIdentity([]byte(payload))
	if !ok {
		t.Fatal("invalid wrapper fixture")
	}
	for _, action := range []string{"adopt", "refresh", "switch", "clear"} {
		t.Run(action, func(t *testing.T) {
			now := time.Now()
			clock := func() time.Time { return now }
			q := NewQuotaCooldownTracker(clock)
			var switched atomic.Bool
			ready := make(chan struct{})
			result := make(chan native.Outcome, 1)
			x := Executor{RuntimeHomeRoot: t.TempDir(), QuotaCooldown: q, Now: clock,
				AntigravityCredentialFingerprint: func(map[string]string) string {
					if switched.Load() {
						return "next"
					}
					return "initial"
				},
				NewBackend: func(string, native.Profile) (native.Runtime, error) {
					return fakeFailoverRuntime{onStart: func(_ context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
						path := filepath.Join(ws.AntigravityAppDataDir(run.RuntimeHome), "antigravity-oauth-token")
						if err := os.WriteFile(path, []byte(payload), 0o600); err != nil {
							return nil, err
						}
						if prompt == "adopt" {
							return finishedRun(native.Outcome{Status: "completed", Output: "ok"}), nil
						}
						events := make(chan native.Event)
						close(events)
						close(ready)
						return &native.Run{Events: events, Outcome: result}, nil
					}}, nil
				},
			}
			spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Model: "gemini-pro",
				ExecutablePath: filepath.Join(t.TempDir(), "agy-locked"), WorkingDirectory: t.TempDir(),
				Environment: map[string]string{"HOME": t.TempDir()}, AccountKeyHash: "a", AccountIdentityKnown: true,
				AntigravityLoginSource: ws.AntigravityStorageFileStore, TenantID: "t", OwnerActorID: "o", AgentID: "a"}
			spec.ExecutableOverride = spec.ExecutablePath
			start := func(name string) *Execution {
				t.Helper()
				s := spec
				s.Prompt, s.TaskID, s.ScopeID = name, name, name
				op, err := x.Start(t.Context(), s, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return op
			}
			op := start("limited")
			select {
			case <-ready:
			case <-op.Result:
				t.Fatal("wrapper never ran")
			}
			switch action {
			case "adopt":
				if r := <-start("adopt").Result; r.Status != "completed" || !q.MatchesObservedAccount(spec.Provider, b.AccountKeyHash) {
					t.Fatal("concurrent run did not adopt B")
				}
			case "refresh":
				q.InvalidateAntigravityOAuth()
			case "switch":
				switched.Store(true)
				q.ClearRuntimeForCredentialSwitch(spec.Provider, "initial", "next")
			case "clear":
				q.ClearRuntime(spec.Provider)
			}
			generation := q.Generation(spec.Provider)
			result <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
			close(result)
			if r := <-op.Result; r.FailureCode != "rate_limited" || r.AccountEmail != b.Email {
				t.Fatal("wrong effective account for in-flight 429")
			}
			if q.Generation(spec.Provider) != generation || q.MatchesObservedAccount(spec.Provider, b.AccountKeyHash) != (action == "adopt") {
				t.Fatal("late completion overwrote the newer identity")
			}
			active := func(account, model string) bool {
				s := spec
				s.Model = model
				_, _, limited := activeQuotaCooldownForSpecWithIdentity(q, s, "next", account)
				return limited
			}
			if active(b.AccountKeyHash, "gemini-flash") != (action != "clear") || active("a", "gemini-flash") || active(b.AccountKeyHash, "claude-opus-4-6") {
				t.Fatal("limit missing or applied outside B's Gemini group")
			}
			now = now.Add(2*time.Hour + time.Second)
			if active(b.AccountKeyHash, "gemini-flash") {
				t.Fatal("expired limit still active")
			}
		})
	}
}
