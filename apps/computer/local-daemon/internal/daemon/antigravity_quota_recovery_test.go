package daemon

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestAntigravityQuotaRecovery(t *testing.T) {
	for _, route := range []string{"vault", "retry", "handshake"} {
		t.Run(route, func(t *testing.T) {
			now := time.Date(2026, 12, 25, 4, 2, 2, 0, time.UTC)
			clock := func() time.Time { return now }
			env := map[string]string{"HOME": t.TempDir()}
			dir := ws.AntigravityUserAppDataDir(env)
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "antigravity-oauth-token"), []byte(`{"sub":"sub-a","email":"a@example.test","access_token":"fixture"}`), 0600); err != nil {
				t.Fatal(err)
			}
			if route == "handshake" {
				env["GEMINI_API_KEY"] = "unused-fallback"
			}
			reads, prompts := 0, 0
			inspector := provider.NewAntigravityAccountInspector(provider.AntigravityAccountInspectorOptions{
				ResolveOrca: func(string, map[string]string) string { return "fake-orca" },
				RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
					reads++
					return []byte(fmt.Sprintf(`{"ok":true,"result":{
						"antigravity":{"accounts":[{"id":"a","subject":"sub-a"},{"id":"b","subject":"sub-b"}],"selectedAccountId":"b"},
						"rateLimits":{"antigravityAccounts":[{"accountId":"a","rateLimits":{
							"provider":"antigravity","status":"ok","updatedAt":%d,"buckets":[
								{"id":"gemini-weekly","windowMinutes":10080,"usedPercent":6},
								{"id":"gemini-5h","windowMinutes":300,"usedPercent":11},
								{"id":"3p-weekly","windowMinutes":10080,"usedPercent":100,"resetsAt":%d},
								{"id":"3p-5h","windowMinutes":300,"usedPercent":0}
							]}}]}}}`, now.UnixMilli(), now.Add(time.Hour).UnixMilli())), nil
				},
			})
			backend := callbackBackend{execute: func(ctx context.Context, prompt string, run native.RunSpec) (*native.Run, error) {
				out := native.Outcome{Status: "failed"}
				if !run.AntigravityQuotaBlocked(false) {
					prompts++
					if prompts <= 2 {
						out.Error = "Individual quota reached. Resets in 53h8m21s."
					} else {
						out.Status, out.Output = "completed", "ok"
					}
				}
				events := make(chan native.Event)
				close(events)
				results := make(chan native.Outcome, 1)
				results <- out
				close(results)
				return &native.Run{Events: events, Outcome: results}, nil
			}}
			d, err := newTestDaemon(t, Options{
				ComputerID: "computer", ControlPlane: fakeControlPlane{stream: &fakeStream{}}, IdentityStore: fakeStore{},
				Owners: []ComputerOwner{{TenantID: "tenant", OwnerActorID: "owner"}}, OperationResolver: fakeOperationResolver{},
				AntigravityInspector: inspector, AntigravityEnv: func() map[string]string { return env },
				Executor: provider.Executor{Now: clock, NewBackend: func(string, native.Profile) (native.Runtime, error) { return backend, nil }},
			})
			if err != nil {
				t.Fatal(err)
			}
			d.now = clock
			spec := provider.OperationSpec{
				Provider: "antigravity", OperationKind: "run.start", ExecutablePath: filepath.Join(t.TempDir(), "agy"),
				AntigravityLoginSource: ws.AntigravityStorageFileStore, Environment: env, WorkingDirectory: t.TempDir(),
				TenantID: "tenant", OwnerActorID: "owner", AgentID: "agent", ScopeID: "scope", TaskID: "task", Prompt: "test",
			}
			start := func(model string) provider.Result {
				t.Helper()
				spec.Model = model
				execution, err := d.executor.Start(t.Context(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatal(err)
				}
				return <-execution.Result
			}
			for _, model := range []string{"gemini-helium", "claude-opus-4-6"} {
				res := start(model)
				if res.CooldownBlocked || res.QuotaLimit == nil || !res.QuotaLimit.ResetsAt.Equal(now.Add(53*time.Hour+8*time.Minute+21*time.Second)) {
					t.Fatalf("missing original %s limit: %s / %s", model, res.Status, res.FailureCode)
				}
			}
			if reads != 0 || prompts != 2 {
				t.Fatalf("uncapped path: reads=%d prompts=%d", reads, prompts)
			}
			now = now.Add(time.Minute)
			if route == "vault" {
				stream := &lockedTestStream{}
				req := wire.CapabilityAntigravityVault{RunnerID: "computer", TenantID: "tenant", OwnerActorID: "owner",
					ExpiresAt: now.Add(time.Minute).Format(time.RFC3339), Action: "list"}
				if err := d.handleAntigravityVaultCommand(t.Context(), stream, protocol.Command{Payload: mustJSON(req)}); err != nil {
					t.Fatal(err)
				}
				if reads != 1 || stream.snapshot()[0].Type != protocol.EventCapabilityAntigravityVaultSucceeded {
					t.Fatal("vault did not return the account list")
				}
			}
			res := start("gemini-4-neon")
			if res.Status != "completed" || res.CooldownBlocked || prompts != 3 || reads != 1 {
				t.Fatalf("Gemini retry: blocked=%v new_prompts=%d reads=%d", res.CooldownBlocked, prompts-2, reads)
			}
			if res := start("claude-opus-4-6"); !res.CooldownBlocked || prompts != 3 || res.QuotaLimit == nil || !res.QuotaLimit.ResetsAt.Equal(now.Add(time.Hour)) {
				t.Fatal("exhausted 3p window was not enforced")
			}
			if route == "vault" && reads != 1 {
				t.Fatal("fresh vault evidence should suppress retry reads")
			}
		})
	}
}
