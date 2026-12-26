package provider

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestAntigravityInspectQuotaRefresh(t *testing.T) {
	now := time.Unix(1800000000, 0)
	env := map[string]string{"HOME": t.TempDir(), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1"}
	dir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "antigravity-oauth-token"), []byte(`{"sub":"sub-a","email":"a@example.test","access_token":"fixture"}`), 0600); err != nil {
		t.Fatal(err)
	}
	exe := fakeOfficialAgyBinary(t)
	for _, tc := range []struct {
		name, buckets           string
		native, cancel, timeout bool
		wantCalls               int
	}{
		{name: "fresh complete cache", buckets: quotaPair},
		{name: "both families complete", buckets: quotaPair + "," + strings.ReplaceAll(quotaPair, "gemini", "3p")},
		{name: "partial second family", buckets: quotaPair + "," + strings.ReplaceAll(quota5h, "gemini", "3p"), wantCalls: 1},
		{name: "fresh empty cache", wantCalls: 1},
		{name: "missing weekly reading", buckets: quota5h, wantCalls: 1},
		{name: "canceled Orca refresh", cancel: true, wantCalls: 1},
		{name: "canceled native refresh", native: true, cancel: true, wantCalls: 1},
		{name: "optional CLI timeout", timeout: true, wantCalls: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			calls := 0
			inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
				Now: func() time.Time { return now },
				ResolveOrca: func(string, map[string]string) string {
					if tc.native {
						return ""
					}
					return "fixture"
				},
				RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
					at := now
					if tc.cancel || tc.timeout {
						at = now.Add(-time.Hour)
					}
					return []byte(quotaList(at, tc.buckets)), nil
				},
				ResolveCLI: func(context.Context, map[string]string) string { return exe },
				RunCLIUsage: func(context.Context, string, map[string]string) ([]byte, error) {
					calls++
					if tc.cancel {
						cancel()
						return nil, context.Canceled
					}
					if tc.timeout {
						return nil, context.DeadlineExceeded
					}
					return []byte(cliUsageJSON(0.8, 0.6, 0.9, 0.5, "", "")), nil
				},
			})
			snap, err := inspector.Inspect(ctx, env)
			if calls != tc.wantCalls {
				t.Fatalf("live calls = %d, want %d", calls, tc.wantCalls)
			}
			if tc.cancel {
				if !errors.Is(err, context.Canceled) || snap.CurrentAccount.Present {
					t.Fatalf("canceled inspection returned present=%v err=%v", snap.CurrentAccount.Present, err)
				}
				return
			}
			if err != nil || !snap.CurrentAccount.Present {
				t.Fatalf("inspection lost account, err=%v", err)
			}
			if calls > 0 && !tc.timeout {
				if len(snap.Accounts) != 1 {
					t.Fatalf("got %d accounts, want 1", len(snap.Accounts))
				}
				if got := len(snap.Accounts[0].QuotaBuckets); got != 4 {
					t.Fatalf("got %d refreshed buckets, want 4", got)
				}
				if r := snap.quotaBySubject["sub-a"]; r == nil || len(r.Buckets) != 4 {
					t.Fatal("fresh evidence missing for cooldown reconciliation")
				}
			}
		})
	}
}

func TestAntigravityQuotaIgnoresLateSuccessfulUsage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		now := time.Now()
		tracker, key, _ := testLoginQuota(&now)
		defer tracker.Close()
		now = now.Add(time.Minute)
		inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
			ResolveOrca: func(string, map[string]string) string { return "" },
			RunCLIUsage: func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
				<-ctx.Done()
				return []byte(cliUsageJSON(0.8, 0.6, 0.9, 0.5, "", "")), nil
			},
		})
		tracker.verifyAntigravityQuotaWithCLI(t.Context(), key, "sub-a", inspector, &antigravityCLIQuotaProbe{executable: "fake", loginSource: ws.AntigravityStorageFileStore})
		if _, active := tracker.Active(key); !active {
			t.Fatal("result returned after the CLI deadline cleared the cooldown")
		}
	})
}
