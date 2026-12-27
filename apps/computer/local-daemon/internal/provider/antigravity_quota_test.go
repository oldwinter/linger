package provider

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	quota5h   = `{"id":"gemini-5h","windowMinutes":300,"usedPercent":11}`
	quotaWeek = `{"id":"gemini-weekly","windowMinutes":10080,"usedPercent":6}`
	quotaPair = quota5h + "," + quotaWeek
)

func quotaList(at time.Time, buckets string) string {
	return fmt.Sprintf(`{"ok":true,"result":{
		"antigravity":{"accounts":[{"id":"a","subject":"sub-a","email":"a@example.test"}],"activeAccountId":"a"},
		"rateLimits":{"antigravityAccounts":[{"accountId":"a","rateLimits":{
			"provider":"antigravity","status":"ok","updatedAt":%d,"buckets":[%s]}}]}}}`, at.UnixMilli(), buckets)
}

func quotaSnapshot(t *testing.T, raw string) AntigravityStatusSnapshot {
	t.Helper()
	snapshot, ok := parseOrcaAccountListSnapshot([]byte(raw))
	if !ok {
		t.Fatal("invalid test account list")
	}
	return snapshot
}

func testLoginQuota(now *time.Time) (*QuotaCooldownTracker, string, QuotaLimitEvent) {
	q := NewQuotaCooldownTracker(func() time.Time { return *now })
	key := quotaCooldownIdentityScopePrefix(antigravityLoginScope, "login-a") + "gemini"
	event := QuotaLimitEvent{Runtime: "antigravity", ModelBucket: "gemini", antigravitySubject: "sub-a", ResetsAt: now.Add(53 * time.Hour)}
	q.Record(key, event)
	return q, key, event
}

func TestAntigravityQuotaRequiresCompleteEvidence(t *testing.T) {
	t.Parallel()
	limited := time.Unix(1800000000, 0)
	at := limited.Add(10 * time.Minute)
	original := quotaList(at, quotaPair)
	replace := func(from, to string) string {
		t.Helper()
		if !strings.Contains(original, from) {
			t.Fatal("test replacement missed")
		}
		return strings.Replace(original, from, to, 1)
	}
	cases := map[string]string{
		"other subject same email": replace("sub-a", "sub-b"),
		"unconfirmed subject":      replace("sub-a", ""),
		"other account":            replace(`"accountId":"a"`, `"accountId":"b"`),
		"conflicting email":        replace(`"accountId":"a"`, `"accountId":"a","email":"b@example.test"`),
		"duplicate subject":        replace(`"accounts":[`, `"accounts":[{"id":"b","subject":"sub-a"},`),
		"duplicate account":        replace(`"accounts":[`, `"accounts":[{"id":"a","subject":"sub-b"},`),
		"duplicate reading":        replace(`"antigravityAccounts":[`, `"antigravityAccounts":[{"accountId":"a"},`),
		"conflicting metadata":     replace(`"status":"ok"`, `"status":"ok","usageMetadata":{"account":{"id":"b"}}`),
		"mid-switch":               replace(`"activeAccountId":"a"`, `"activeAccountId":"b"`),
		"selection fallback":       replace(`"antigravityAccounts":[{"accountId":"a","rateLimits":`, `"antigravity":`),
		"failed":                   replace(`"status":"ok"`, `"status":"error"`),
		"error alongside success":  replace(`"status":"ok"`, `"status":"ok","error":"unavailable"`),
		"missing status":           replace(`"status":"ok",`, ""),
		"missing sample time":      replace(fmt.Sprintf(`"updatedAt":%d,`, at.UnixMilli()), ""),
		"before limit":             quotaList(limited.Add(-time.Second), quotaPair),
		"at limit":                 quotaList(limited, quotaPair),
		"stale":                    quotaList(at.Add(-antigravityQuotaFreshness), quotaPair),
		"future":                   quotaList(at.Add(time.Second), quotaPair),
		"missing week":             quotaList(at, quota5h),
		"missing 5h":               quotaList(at, quotaWeek),
		"null usage":               replace(`"usedPercent":11`, `"usedPercent":null`),
		"missing usage":            replace(`,"usedPercent":6`, ""),
		"bad usage":                replace(`"usedPercent":11`, `"usedPercent":-1`),
		"conflicting duration":     replace(`"windowMinutes":300`, `"windowMinutes":10080`),
		"duplicate":                quotaList(at, quotaPair+","+quota5h),
		"missing reset":            replace(`"usedPercent":6`, `"usedPercent":100`),
		"past reset":               replace(`"usedPercent":11`, `"usedPercent":100,"resetsAt":1`),
		"partial extra window":     quotaList(at, quotaPair+`,{"id":"gemini-daily","windowMinutes":1440}`),
	}
	cases["selection fallback"] = strings.Replace(cases["selection fallback"], `]}}]}}}`, `]}}}}`, 1)
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			now := limited
			q, key, event := testLoginQuota(&now)
			now = at
			snapshot := quotaSnapshot(t, raw)
			q.BeginAntigravityQuotaRefresh()(snapshot)
			if cd, active := q.Active(key); !active || !cd.ResetsAt.Equal(event.ResetsAt) {
				t.Fatal("untrusted evidence changed the cooldown")
			}
			if (name == "missing usage" || name == "null usage") && len(snapshot.Accounts[0].QuotaBuckets) != 1 {
				t.Fatal("absent usage became an available bucket")
			}
		})
	}
}

func TestAntigravityQuotaResetAndOutOfOrderReads(t *testing.T) {
	t.Parallel()
	now := time.Unix(1800000000, 0)
	q, key, _ := testLoginQuota(&now)
	now = now.Add(time.Minute)
	late := q.BeginAntigravityQuotaRefresh()
	available := quotaSnapshot(t, quotaList(now, quotaPair))
	now = now.Add(time.Second)
	base := now
	exhausted := func(window string, duration time.Duration) string {
		return fmt.Sprintf(`{"id":"gemini-%s","windowMinutes":%d,"usedPercent":100,"resetsAt":%d}`,
			window, map[string]int{"weekly": 10080, "5h": 300, "daily": 1440}[window], base.Add(duration).UnixMilli())
	}
	for _, tc := range []struct {
		windows string
		want    time.Duration
	}{
		{quota5h + "," + exhausted("weekly", time.Hour), time.Hour},
		{quotaWeek + "," + exhausted("5h", 2*time.Hour), 2 * time.Hour},
		{exhausted("5h", time.Hour) + "," + exhausted("weekly", 6*time.Hour), 6 * time.Hour},
		{quotaPair + strings.Repeat(`,{"id":"3p-extra"}`, 7) + "," + exhausted("daily", 4*time.Hour), 4 * time.Hour},
	} {
		q.BeginAntigravityQuotaRefresh()(quotaSnapshot(t, quotaList(now, tc.windows)))
		late(available)
		if cd, active := q.Active(key); !active || !cd.ResetsAt.Equal(base.Add(tc.want)) || !cd.ParsedResetTime {
			t.Fatalf("deadline %v, want %v", cd.ResetsAt, base.Add(tc.want))
		}
		now = now.Add(time.Second)
	}
	q.BeginAntigravityQuotaRefresh()(quotaSnapshot(t, quotaList(now, strings.Replace(quotaPair, "11", "0", 1))))
	if _, active := q.Active(key); active {
		t.Fatal("explicit zero should be accepted")
	}
}

func TestAntigravityQuotaReadFencedByConcurrentLimit(t *testing.T) {
	t.Parallel()
	for _, change := range []string{"same deadline", "new entry", "generation"} {
		t.Run(change, func(t *testing.T) {
			now := time.Unix(1800000000, 0)
			q, key, event := testLoginQuota(&now)
			now = now.Add(time.Minute)
			apply := q.BeginAntigravityQuotaRefresh()
			started, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
			inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
				ResolveOrca: func(string, map[string]string) string { return "fake" },
				RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
					close(started)
					<-release
					return []byte(quotaList(now, quotaPair)), nil
				},
			})
			go func() {
				defer close(done)
				q.verifyAntigravityQuota(t.Context(), key, "sub-a", inspector)
			}()
			<-started
			switch change {
			case "generation":
				q.InvalidateAntigravityOAuth()
			case "new entry":
				q.Clear(key)
				q.Record(key, event)
			default:
				q.Record(key, event)
			}
			// Even a later sample timestamp cannot defeat a stale read ticket.
			now = now.Add(time.Second)
			close(release)
			<-done
			exhausted := fmt.Sprintf(`"usedPercent":100,"resetsAt":%d`, now.Add(time.Hour).UnixMilli())
			apply(quotaSnapshot(t, quotaList(now, strings.Replace(quotaPair, `"usedPercent":11`, exhausted, 1))))
			if cd, active := q.Active(key); !active || !cd.ResetsAt.Equal(event.ResetsAt) {
				t.Fatal("a late read overwrote a concurrent change")
			}
		})
	}
}

func TestAntigravityQuotaProbeCoalescingAndBackoff(t *testing.T) {
	t.Parallel()
	now := time.Unix(1800000000, 0)
	q, key, _ := testLoginQuota(&now)
	now = now.Add(time.Minute)
	var calls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		ResolveOrca: func(string, map[string]string) string { return "fake" },
		RunOrcaList: func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
			if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > antigravityQuotaTimeout {
				t.Error("unbounded probe")
			}
			if calls.Add(1) == 1 {
				close(started)
				<-release
			}
			return nil, context.DeadlineExceeded
		},
		ProbeNative: func(map[string]string) (ws.AntigravityCredentialStorageMode, string, bool) {
			t.Error("unexpected native fallback")
			return "", "", false
		},
	})
	probe := func() { q.verifyAntigravityQuota(t.Context(), key, "sub-a", inspector) }
	var wg sync.WaitGroup
	for range 32 {
		wg.Go(probe)
	}
	<-started
	close(release)
	wg.Wait()
	for i, delay := range []time.Duration{15 * time.Second, 30 * time.Second, time.Minute, 2 * time.Minute, 4 * time.Minute, 5 * time.Minute, 5 * time.Minute} {
		now = now.Add(delay - time.Millisecond)
		probe()
		if calls.Load() != int32(i+1) {
			t.Fatalf("unexpected read count before %v delay: %d", delay, calls.Load())
		}
		now = now.Add(time.Millisecond)
		probe()
	}
	if _, active := q.Active(key); !active || calls.Load() != 8 {
		t.Fatal("failed probes must back off and retain the limit")
	}
}

func TestAntigravityQuotaGlobalLimitStillBlocksRecoveredBucket(t *testing.T) {
	t.Parallel()
	now := time.Unix(1800000000, 0)
	q, key, event := testLoginQuota(&now)
	now = now.Add(time.Minute)
	pin := pinnedOperationIdentity{accountKeyHash: "login-a", hasHostActiveIdentity: true,
		hostActiveIdentity: ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"}}
	spec := OperationSpec{Provider: "antigravity", Model: "gemini-pro", AntigravityLoginSource: ws.AntigravityStorageKeychain}
	global := quotaCooldownScopeKeyWithIdentity(spec, "", pin.accountKeyHash, AntigravityQuotaBucketAll)
	event.ModelBucket, event.antigravitySubject = AntigravityQuotaBucketAll, ""
	executor := Executor{QuotaCooldown: q, AntigravityQuotaInspector: NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		ResolveOrca: func(string, map[string]string) string { return "fake" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
			q.Record(global, event)
			return []byte(quotaList(now, quotaPair)), nil
		},
	})}
	if scope, _, active := executor.checkLoginQuota(t.Context(), spec, pin); !active || scope != global {
		t.Fatal("missed a concurrent global cooldown after recovery")
	}
	if _, active := q.Active(key); active {
		t.Fatal("recovered bucket still blocked")
	}
}

func TestAntigravityQuotaProtectedLogins(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"wrapper", "unknown", "opaque", "api key", "different login", "global"} {
		t.Run(name, func(t *testing.T) {
			now := time.Unix(1800000000, 0)
			q := NewQuotaCooldownTracker(func() time.Time { return now })
			p := pinnedOperationIdentity{accountKeyHash: "a", hasHostActiveIdentity: true,
				hostActiveIdentity: ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "a"}}
			spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Model: "gemini-pro", AntigravityLoginSource: ws.AntigravityStorageKeychain}
			switch name {
			case "wrapper":
				p.fileWrapper, p.independentWrapper = true, true
			case "unknown":
				p.hostStoreUnknown = true
			case "opaque":
				p.hostActiveIdentity.Subject = ""
			case "api key":
				spec.AntigravityLoginSource = ws.AntigravityStorageAPIKey
				spec.Environment = map[string]string{"GOOGLE_API_KEY": "fixture"}
			case "different login":
				p.accountKeyHash = "b"
			case "global":
				spec.Model = "unknown"
			}
			executor := Executor{QuotaCooldown: q, Now: q.now, AntigravityCredentialFingerprint: func(map[string]string) string { return "" },
				AntigravityQuotaInspector: NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
					ResolveOrca: func(string, map[string]string) string { t.Fatal("unexpected quota probe"); return "" },
				})}
			applyCompletedOperationIdentityAndCooldown(executor, spec, "", p, &Result{Status: "failed", Error: "Individual quota reached. Resets in 53h."})
			now = now.Add(time.Minute)
			q.BeginAntigravityQuotaRefresh()(quotaSnapshot(t, quotaList(now, quotaPair)))
			if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, p); !cooling {
				t.Fatal("protected cooldown lost")
			}
		})
	}
}

func cliUsageJSON(gemini5h, geminiWeekly, p35h, p3Weekly float64, reset5h, resetWeekly string) string {
	bucket := func(id, window string, frac float64, reset string) string {
		if reset == "" {
			return fmt.Sprintf(`{"id":%q,"window":%q,"remaining_fraction":%g}`, id, window, frac)
		}
		return fmt.Sprintf(`{"id":%q,"window":%q,"remaining_fraction":%g,"reset_time":%q}`, id, window, frac, reset)
	}
	return fmt.Sprintf(`{
		"conversation_id": "",
		"status": "SUCCESS",
		"command": {
			"name": "usage",
			"data": {
				"groups": [
					{"name":"Gemini Models","buckets":[%s,%s]},
					{"name":"Claude and GPT models","buckets":[%s,%s]}
				]
			}
		}
	}`,
		bucket("gemini-weekly", "weekly", geminiWeekly, resetWeekly),
		bucket("gemini-5h", "5h", gemini5h, reset5h),
		bucket("3p-weekly", "weekly", p3Weekly, resetWeekly),
		bucket("3p-5h", "5h", p35h, ""),
	)
}

func fakeOfficialAgyBinary(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "agy")
	if err := os.WriteFile(path, []byte{0x7f, 'E', 'L', 'F'}, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestParseAntigravityCLIUsageStrictValidation(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 21, 30, 0, 0, time.UTC)
	reset := now.Add(2 * time.Hour).Format(time.RFC3339)
	valid := cliUsageJSON(0.74, 0.47, 1.0, 0.31, reset, now.Add(36*time.Hour).Format(time.RFC3339))

	snap, ok := parseAntigravityCLIUsage([]byte(valid), now)
	if !ok || snap == nil {
		t.Fatal("expected valid agy usage --json payload to parse")
	}
	if deadline, ok := snap.quotaDeadline(AntigravityQuotaBucketGemini, now); !ok || !deadline.IsZero() {
		t.Fatalf("gemini deadline = (%v, %v), want (zero, true)", deadline, ok)
	}
	if deadline, ok := snap.quotaDeadline(AntigravityQuotaBucket3P, now); !ok || !deadline.IsZero() {
		t.Fatalf("3p deadline = (%v, %v), want (zero, true)", deadline, ok)
	}

	exhausted := cliUsageJSON(0, 0.47, 1.0, 0, reset, now.Add(36*time.Hour).Format(time.RFC3339))
	snapExh, ok := parseAntigravityCLIUsage([]byte(exhausted), now)
	if !ok {
		t.Fatal("expected exhausted payload to parse")
	}
	if deadline, ok := snapExh.quotaDeadline(AntigravityQuotaBucketGemini, now); !ok || !deadline.Equal(now.Add(2*time.Hour)) {
		t.Fatalf("exhausted gemini deadline = (%v, %v), want (%v, true)", deadline, ok, now.Add(2*time.Hour))
	}

	invalidCases := map[string]string{
		"non-json":          `not json`,
		"failed status":     strings.Replace(valid, `"SUCCESS"`, `"FAILED"`, 1),
		"wrong command":     strings.Replace(valid, `"usage"`, `"models"`, 1),
		"missing fraction":  strings.Replace(valid, `"remaining_fraction":0.74,`, "", 1),
		"negative fraction": strings.Replace(valid, `"remaining_fraction":0.74`, `"remaining_fraction":-0.1`, 1),
		"over-one fraction": strings.Replace(valid, `"remaining_fraction":0.74`, `"remaining_fraction":1.1`, 1),
		"bad reset time":    strings.Replace(valid, reset, "not-a-timestamp", 1),
		"mismatched window": strings.Replace(valid, `"id":"gemini-5h","window":"5h"`, `"id":"gemini-5h","window":"weekly"`, 1),
		"unknown bucket id": strings.Replace(valid, `"id":"gemini-5h"`, `"id":"other-5h"`, 1),
		"empty groups":      `{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}`,
	}
	for name, raw := range invalidCases {
		t.Run(name, func(t *testing.T) {
			if _, ok := parseAntigravityCLIUsage([]byte(raw), now); ok {
				t.Fatalf("accepted invalid CLI usage payload for %s", name)
			}
		})
	}
}

func TestAntigravityQuotaProactiveCLIRefreshFromStaleOrcaAndBurstFloor(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
	q, key, _ := testLoginQuota(&now)
	staleOrcaAt := now.Add(-2 * time.Hour)

	var orcaCalls, cliCalls atomic.Int32
	var seenEnv map[string]string
	exe := fakeOfficialAgyBinary(t)
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		Environment: func() map[string]string {
			return map[string]string{
				"HOME":           t.TempDir(),
				"GEMINI_API_KEY": "secret-key",
				"HTTPS_PROXY":    "http://127.0.0.1:7890",
			}
		},
		ResolveOrca: func(string, map[string]string) string { return "fake-orca" },
		RunOrcaList: func(context.Context, string, map[string]string) ([]byte, error) {
			orcaCalls.Add(1)
			return []byte(quotaList(staleOrcaAt, quotaPair)), nil
		},
		RunCLIUsage: func(ctx context.Context, executable string, env map[string]string) ([]byte, error) {
			if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > antigravityCLIQuotaTimeout {
				t.Errorf("unbounded CLI quota probe")
			}
			if executable != exe {
				t.Errorf("executable = %q, want %q", executable, exe)
			}
			cliCalls.Add(1)
			seenEnv = env
			return []byte(cliUsageJSON(0.74, 0.47, 1.0, 0.31, now.Add(time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
		},
	})
	pin := pinnedOperationIdentity{
		accountKeyHash:        "login-a",
		credFingerprint:       "fp-a",
		hasHostActiveIdentity: true,
		hostKeychainActive:    true,
		hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
	}
	spec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-4-neon",
		ExecutablePath:         exe,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	}
	executor := Executor{
		QuotaCooldown:                    q,
		AntigravityQuotaInspector:        inspector,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "fp-a" },
	}

	// Within the 15s burst floor, stale Orca does not trigger live CLI usage yet.
	now = now.Add(5 * time.Second)
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); !cooling {
		t.Fatal("expected cooldown to remain active within 15s burst floor")
	}
	if orcaCalls.Load() != 1 || cliCalls.Load() != 0 {
		t.Fatalf("burst floor calls: orca=%d cli=%d, want 1/0", orcaCalls.Load(), cliCalls.Load())
	}

	// Right at the 15s floor, stale Orca falls through to live `agy usage --json` and clears!
	now = now.Add(10 * time.Second)
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); cooling {
		t.Fatal("expected proactive CLI refresh to clear stale cooldown once quota is available")
	}
	if cliCalls.Load() != 1 {
		t.Fatalf("cliCalls = %d, want 1", cliCalls.Load())
	}
	if _, active := q.Active(key); active {
		t.Fatal("stale cooldown entry was not deleted")
	}
	if seenEnv["GEMINI_API_KEY"] != "" || seenEnv["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] != "" {
		t.Fatalf("unexpected secret or file-store pin on keychain CLI usage env: %+v", seenEnv)
	}
	if seenEnv["HTTPS_PROXY"] != "http://127.0.0.1:7890" {
		t.Fatalf("expected proxy preserved in CLI usage env, got %+v", seenEnv)
	}
}

func TestAntigravityQuotaCLIGenuineExhaustionSuppressionAndBackoff(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
	q, key, _ := testLoginQuota(&now)
	exe := fakeOfficialAgyBinary(t)

	var cliCalls atomic.Int32
	exhausted := true
	failCLI := false
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
		ResolveOrca: func(string, map[string]string) string { return "" },
		RunCLIUsage: func(context.Context, string, map[string]string) ([]byte, error) {
			cliCalls.Add(1)
			if failCLI {
				return nil, errors.New("network timeout")
			}
			if exhausted {
				return []byte(cliUsageJSON(0, 0.47, 1.0, 0.31, now.Add(2*time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
			}
			return []byte(cliUsageJSON(0.85, 0.47, 1.0, 0.31, now.Add(5*time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
		},
	})
	pin := pinnedOperationIdentity{
		accountKeyHash:        "login-a",
		credFingerprint:       "fp-a",
		hasHostActiveIdentity: true,
		hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
	}
	spec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-4-neon",
		ExecutablePath:         exe,
		AntigravityLoginSource: ws.AntigravityStorageFileStore,
	}
	executor := Executor{
		QuotaCooldown:                    q,
		AntigravityQuotaInspector:        inspector,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "fp-a" },
	}

	// 1. Genuine 0% exhaustion updates ResetsAt to 2h and suppresses re-probes for 5 minutes.
	now = now.Add(time.Minute)
	_, active, cooling := executor.checkLoginQuota(t.Context(), spec, pin)
	if !cooling || !active.ResetsAt.Equal(now.Add(2*time.Hour)) || cliCalls.Load() != 1 {
		t.Fatalf("exhausted probe = (cooling=%v resets=%v calls=%d)", cooling, active.ResetsAt, cliCalls.Load())
	}
	for range 5 {
		now = now.Add(30 * time.Second)
		if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); !cooling {
			t.Fatal("exhausted cooldown unexpectedly cleared")
		}
	}
	if cliCalls.Load() != 1 {
		t.Fatalf("redundant CLI probes during 5m suppression: calls=%d, want 1", cliCalls.Load())
	}

	// 2. After 5m freshness expires, CLI failure triggers bounded exponential backoff (no tight-loop storm).
	failCLI = true
	now = now.Add(3 * time.Minute) // total 5m30s since verifiedAt
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); !cooling || cliCalls.Load() != 2 {
		t.Fatalf("expected 1 failed probe after 5m, cooling=%v calls=%d", cooling, cliCalls.Load())
	}
	now = now.Add(10 * time.Second)
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); !cooling || cliCalls.Load() != 2 {
		t.Fatalf("probe bypassed 15s failure backoff: calls=%d", cliCalls.Load())
	}

	// 3. Once quota recovers after backoff, next check clears cooldown cleanly.
	failCLI = false
	exhausted = false
	now = now.Add(6 * time.Second)
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); cooling {
		t.Fatal("recovered quota did not clear cooldown")
	}
	if cliCalls.Load() != 3 {
		t.Fatalf("cliCalls = %d, want 3", cliCalls.Load())
	}
	if _, stillActive := q.Active(key); stillActive {
		t.Fatal("cooldown entry remained after recovery")
	}
}

func TestAntigravityQuotaCLISingleflightConcurrentRecovery(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
	q, _, _ := testLoginQuota(&now)
	now = now.Add(time.Minute)
	exe := fakeOfficialAgyBinary(t)

	var cliCalls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
		ResolveOrca: func(string, map[string]string) string { return "" },
		RunCLIUsage: func(context.Context, string, map[string]string) ([]byte, error) {
			if cliCalls.Add(1) == 1 {
				close(started)
				<-release
			}
			return []byte(cliUsageJSON(0.8, 0.5, 1.0, 0.5, now.Add(time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
		},
	})
	pin := pinnedOperationIdentity{
		accountKeyHash:        "login-a",
		credFingerprint:       "fp-a",
		hasHostActiveIdentity: true,
		hostKeychainActive:    true,
		hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
	}
	spec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-4-neon",
		ExecutablePath:         exe,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	}
	executor := Executor{
		QuotaCooldown:                    q,
		AntigravityQuotaInspector:        inspector,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "fp-a" },
	}

	var wg sync.WaitGroup
	var stillBlocked atomic.Int32
	for range 32 {
		wg.Go(func() {
			if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); cooling {
				stillBlocked.Add(1)
			}
		})
	}
	<-started
	close(release)
	wg.Wait()

	if cliCalls.Load() != 1 {
		t.Fatalf("concurrent callers triggered %d CLI refreshes, want 1 (singleflight)", cliCalls.Load())
	}
	if stillBlocked.Load() != 0 {
		t.Fatalf("%d concurrent callers remained blocked after recovery", stillBlocked.Load())
	}
}

func TestAntigravityQuotaCLIFencedByConcurrentLimitAndCredentialSwitch(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"concurrent_429", "credential_switch"} {
		t.Run(mode, func(t *testing.T) {
			now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
			q, key, event := testLoginQuota(&now)
			now = now.Add(time.Minute)
			exe := fakeOfficialAgyBinary(t)

			var currentFP atomic.Value
			currentFP.Store("fp-a")
			started, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
			inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
				Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
				ResolveOrca: func(string, map[string]string) string { return "" },
				RunCLIUsage: func(context.Context, string, map[string]string) ([]byte, error) {
					close(started)
					<-release
					return []byte(cliUsageJSON(0.9, 0.9, 1.0, 0.9, now.Add(time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
				},
			})
			pin := pinnedOperationIdentity{
				accountKeyHash:        "login-a",
				credFingerprint:       "fp-a",
				hasHostActiveIdentity: true,
				hostKeychainActive:    true,
				hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
			}
			spec := OperationSpec{
				Provider:               "antigravity",
				Model:                  "gemini-4-neon",
				ExecutablePath:         exe,
				AntigravityLoginSource: ws.AntigravityStorageKeychain,
			}
			executor := Executor{
				QuotaCooldown:             q,
				AntigravityQuotaInspector: inspector,
				AntigravityCredentialFingerprint: func(map[string]string) string {
					return currentFP.Load().(string)
				},
			}

			go func() {
				defer close(done)
				executor.checkLoginQuota(t.Context(), spec, pin)
			}()
			<-started
			if mode == "concurrent_429" {
				q.Record(key, event)
			} else {
				currentFP.Store("fp-b")
			}
			close(release)
			<-done

			if _, active := q.Active(key); !active {
				t.Fatalf("%s failed to fence in-flight CLI usage result", mode)
			}
		})
	}
}

func TestAntigravityQuotaCLISubjectlessKeychainAndAirgapGuard(t *testing.T) {
	now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
	q := NewQuotaCooldownTracker(func() time.Time { return now })
	exe := fakeOfficialAgyBinary(t)

	pin := pinnedOperationIdentity{
		credFingerprint:       "kc-fp-1",
		hostKeychainActive:    true,
		hasHostActiveIdentity: false,
	}
	spec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-4-neon",
		ExecutablePath:         exe,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	}
	key := quotaCooldownScopeKeyWithIdentity(spec, pin.credFingerprint, "", AntigravityQuotaBucketGemini)
	q.Record(key, QuotaLimitEvent{Runtime: "antigravity", ModelBucket: AntigravityQuotaBucketGemini, ResetsAt: now.Add(2 * time.Hour)})

	var cliCalls atomic.Int32
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
		ResolveOrca: func(string, map[string]string) string { t.Fatal("subjectless keychain must not probe Orca"); return "" },
		RunCLIUsage: func(context.Context, string, map[string]string) ([]byte, error) {
			cliCalls.Add(1)
			return []byte(cliUsageJSON(0.9, 0.8, 1.0, 0.9, now.Add(time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
		},
	})
	executor := Executor{
		QuotaCooldown:                    q,
		AntigravityQuotaInspector:        inspector,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "kc-fp-1" },
	}

	// Under Air-Gap mode, CLI usage must NEVER run.
	prevAirgap := airgap.Enabled()
	if _, err := airgap.SetEnabled(true, "test-ag-quota-airgap", false); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "test-ag-quota-airgap-restore", false) })

	now = now.Add(time.Minute)
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); !cooling || cliCalls.Load() != 0 {
		t.Fatalf("airgap allowed CLI quota probe: cooling=%v calls=%d", cooling, cliCalls.Load())
	}

	// Turning Air-Gap off allows native Keychain recovery without Orca.
	if _, err := airgap.SetEnabled(false, "test-ag-quota-airgap-off", false); err != nil {
		t.Fatal(err)
	}
	if _, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin); cooling || cliCalls.Load() != 1 {
		t.Fatalf("subjectless keychain did not recover via CLI usage: cooling=%v calls=%d", cooling, cliCalls.Load())
	}
}

func TestRunBoundedAntigravityUsageCommandEnvAllowlist(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell test")
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "fake-agy")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho \"ARGS:$*\"\n/usr/bin/env\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	out, err := ws.RunBoundedAntigravityUsageCommand(t.Context(), script, map[string]string{
		"PATH":                             os.Getenv("PATH"),
		"HOME":                             dir,
		"HTTPS_PROXY":                      "http://127.0.0.1:7890",
		"AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1",
		"GEMINI_API_KEY":                   "secret-gemini",
		"GOOGLE_API_KEY":                   "secret-google",
		"ANTHROPIC_API_KEY":                "secret-anthropic",
		"OPENAI_API_KEY":                   "secret-openai",
		"LINGER_INTERNAL_TOKEN":            "secret-internal",
	})
	if err != nil {
		t.Fatalf("RunBoundedAntigravityUsageCommand: %v", err)
	}
	rendered := string(out)
	if !strings.Contains(rendered, "ARGS:usage --json") {
		t.Fatalf("unexpected args:\n%s", rendered)
	}
	if !strings.Contains(rendered, "HTTPS_PROXY=http://127.0.0.1:7890") || !strings.Contains(rendered, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1") {
		t.Fatalf("missing allowlisted proxy/storage vars:\n%s", rendered)
	}
	for _, secret := range []string{"GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "LINGER_INTERNAL_TOKEN", "secret-"} {
		if strings.Contains(rendered, secret) {
			t.Fatalf("secret %q leaked into agy usage subprocess:\n%s", secret, rendered)
		}
	}
}

func cliUsageJSONWithExtraGeminiBucket(extraBucketJSON string, reset5h, resetWeekly string) string {
	return fmt.Sprintf(`{
		"conversation_id": "",
		"status": "SUCCESS",
		"command": {
			"name": "usage",
			"data": {
				"groups": [
					{
						"name": "Gemini Models",
						"buckets": [
							{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.6,"reset_time":%q},
							{"id":"gemini-5h","window":"5h","remaining_fraction":0.8,"reset_time":%q},
							%s
						]
					},
					{
						"name": "Claude and GPT models",
						"buckets": [
							{"id":"3p-weekly","window":"weekly","remaining_fraction":0.5,"reset_time":%q},
							{"id":"3p-5h","window":"5h","remaining_fraction":1}
						]
					}
				]
			}
		}
	}`, resetWeekly, reset5h, extraBucketJSON, resetWeekly)
}

func TestAntigravityQuotaCLIAdditionalAndUnmodeledWindows(t *testing.T) {
	t.Parallel()
	exe := fakeOfficialAgyBinary(t)
	newExecutor := func(now *time.Time, payload string, cliCalls *atomic.Int32) (*QuotaCooldownTracker, string, QuotaLimitEvent, Executor, OperationSpec, pinnedOperationIdentity) {
		q, key, event := testLoginQuota(now)
		t.Cleanup(q.Close)
		inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
			Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
			ResolveOrca: func(string, map[string]string) string { return "" },
			RunCLIUsage: func(context.Context, string, map[string]string) ([]byte, error) {
				cliCalls.Add(1)
				return []byte(payload), nil
			},
		})
		pin := pinnedOperationIdentity{
			accountKeyHash:        "login-a",
			credFingerprint:       "fp-a",
			hasHostActiveIdentity: true,
			hostKeychainActive:    true,
			hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
		}
		spec := OperationSpec{
			Provider:               "antigravity",
			Model:                  "gemini-4-neon",
			ExecutablePath:         exe,
			AntigravityLoginSource: ws.AntigravityStorageKeychain,
		}
		exec := Executor{
			QuotaCooldown:                    q,
			AntigravityQuotaInspector:        inspector,
			AntigravityCredentialFingerprint: func(map[string]string) string { return "fp-a" },
		}
		return q, key, event, exec, spec, pin
	}

	t.Run("exhausted_daily_retains_and_tightens_cooldown_with_suppression", func(t *testing.T) {
		now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
		dailyReset := now.Add(4 * time.Hour)
		payload := cliUsageJSONWithExtraGeminiBucket(
			fmt.Sprintf(`{"id":"gemini-daily","window":"daily","remaining_fraction":0,"reset_time":%q}`, dailyReset.Format(time.RFC3339)),
			now.Add(2*time.Hour).Format(time.RFC3339),
			now.Add(24*time.Hour).Format(time.RFC3339),
		)
		var cliCalls atomic.Int32
		q, key, _, exec, spec, pin := newExecutor(&now, payload, &cliCalls)

		now = now.Add(time.Minute)
		_, active, cooling := exec.checkLoginQuota(t.Context(), spec, pin)
		if !cooling {
			t.Fatal("exhausted gemini-daily falsely cleared cooldown")
		}
		if !active.ResetsAt.Equal(dailyReset) || !active.ParsedResetTime {
			t.Fatalf("resetsAt = (%v, %v), want (%v, true)", active.ResetsAt, active.ParsedResetTime, dailyReset)
		}
		if cliCalls.Load() != 1 {
			t.Fatalf("cliCalls = %d, want 1", cliCalls.Load())
		}

		// Repeat within 5m freshness window must stay blocked without re-probing.
		now = now.Add(2 * time.Minute)
		if _, _, cooling := exec.checkLoginQuota(t.Context(), spec, pin); !cooling || cliCalls.Load() != 1 {
			t.Fatalf("repeat during suppression: cooling=%v cliCalls=%d, want true/1", cooling, cliCalls.Load())
		}
		if _, ok := q.Active(key); !ok {
			t.Fatal("cooldown entry disappeared while daily bucket remained exhausted")
		}
	})

	t.Run("exhausted_daily_missing_reset_fails_closed", func(t *testing.T) {
		now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
		payload := cliUsageJSONWithExtraGeminiBucket(
			`{"id":"gemini-daily","window":"daily","remaining_fraction":0}`,
			now.Add(2*time.Hour).Format(time.RFC3339),
			now.Add(24*time.Hour).Format(time.RFC3339),
		)
		var cliCalls atomic.Int32
		_, _, event, exec, spec, pin := newExecutor(&now, payload, &cliCalls)

		now = now.Add(time.Minute)
		_, active, cooling := exec.checkLoginQuota(t.Context(), spec, pin)
		if !cooling || !active.ResetsAt.Equal(event.ResetsAt) {
			t.Fatalf("missing daily reset_time altered cooldown: cooling=%v resets=%v want=%v", cooling, active.ResetsAt, event.ResetsAt)
		}
	})

	for _, tc := range []struct {
		name   string
		bucket string
	}{
		{
			name:   "unknown_window_monthly_exhausted_with_reset",
			bucket: `{"id":"gemini-monthly","window":"monthly","remaining_fraction":0,"reset_time":"2026-12-28T00:00:00Z"}`,
		},
		{
			name:   "unknown_window_monthly_exhausted_without_reset",
			bucket: `{"id":"gemini-monthly","window":"monthly","remaining_fraction":0}`,
		},
		{
			name:   "unknown_window_24h_exhausted",
			bucket: `{"id":"gemini-24h","window":"24h","remaining_fraction":0,"reset_time":"2026-12-26T21:00:00Z"}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
			payload := cliUsageJSONWithExtraGeminiBucket(
				tc.bucket,
				now.Add(2*time.Hour).Format(time.RFC3339),
				now.Add(24*time.Hour).Format(time.RFC3339),
			)
			var cliCalls atomic.Int32
			_, _, event, exec, spec, pin := newExecutor(&now, payload, &cliCalls)

			now = now.Add(time.Minute)
			_, active, cooling := exec.checkLoginQuota(t.Context(), spec, pin)
			if !cooling || !active.ResetsAt.Equal(event.ResetsAt) {
				t.Fatalf("unmodeled exhausted bucket did not fail closed: cooling=%v resets=%v want=%v", cooling, active.ResetsAt, event.ResetsAt)
			}
		})
	}

	t.Run("all_buckets_including_daily_with_headroom_clears", func(t *testing.T) {
		now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
		payload := cliUsageJSONWithExtraGeminiBucket(
			fmt.Sprintf(`{"id":"gemini-daily","window":"daily","remaining_fraction":0.4,"reset_time":%q}`, now.Add(4*time.Hour).Format(time.RFC3339)),
			now.Add(2*time.Hour).Format(time.RFC3339),
			now.Add(24*time.Hour).Format(time.RFC3339),
		)
		var cliCalls atomic.Int32
		q, key, _, exec, spec, pin := newExecutor(&now, payload, &cliCalls)

		now = now.Add(time.Minute)
		if _, _, cooling := exec.checkLoginQuota(t.Context(), spec, pin); cooling {
			t.Fatal("expected cooldown to clear when 5h, weekly, and daily all have headroom")
		}
		if _, active := q.Active(key); active {
			t.Fatal("cooldown entry remained after all windows reported headroom")
		}
	})
}

func TestAntigravityQuotaSingleflightSurvivesFirstCallerCancel(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
	q, key, _ := testLoginQuota(&now)
	t.Cleanup(q.Close)
	now = now.Add(time.Minute)
	exe := fakeOfficialAgyBinary(t)

	var cliCalls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	probeSawCancel := make(chan bool, 1)
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
		ResolveOrca: func(string, map[string]string) string { return "" },
		RunCLIUsage: func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
			cliCalls.Add(1)
			close(started)
			select {
			case <-release:
				probeSawCancel <- (ctx.Err() != nil)
			case <-ctx.Done():
				probeSawCancel <- true
				return nil, ctx.Err()
			}
			return []byte(cliUsageJSON(0.85, 0.6, 1.0, 0.5, now.Add(time.Hour).Format(time.RFC3339), now.Add(24*time.Hour).Format(time.RFC3339))), nil
		},
	})
	pin := pinnedOperationIdentity{
		accountKeyHash:        "login-a",
		credFingerprint:       "fp-a",
		hasHostActiveIdentity: true,
		hostKeychainActive:    true,
		hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
	}
	spec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-4-neon",
		ExecutablePath:         exe,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	}
	executor := Executor{
		QuotaCooldown:                    q,
		AntigravityQuotaInspector:        inspector,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "fp-a" },
	}

	ctxA, cancelA := context.WithCancel(t.Context())
	doneA := make(chan bool, 1)
	go func() {
		_, _, cooling := executor.checkLoginQuota(ctxA, spec, pin)
		doneA <- cooling
	}()
	<-started

	// Caller B joins while the shared probe is in flight.
	doneB := make(chan bool, 1)
	go func() {
		_, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin)
		doneB <- cooling
	}()

	// Cancel Caller A mid-probe: Caller A must return promptly without aborting the shared probe.
	cancelA()
	select {
	case <-doneA:
	case <-time.After(2 * time.Second):
		t.Fatal("canceled Caller A did not return promptly")
	}

	// Caller C arrives slightly after Caller A canceled and shares the same in-flight probe.
	doneC := make(chan bool, 1)
	go func() {
		_, _, cooling := executor.checkLoginQuota(t.Context(), spec, pin)
		doneC <- cooling
	}()

	close(release)
	if <-probeSawCancel {
		t.Fatal("canceling Caller A aborted the detached singleflight probe context")
	}
	if coolingB := <-doneB; coolingB {
		t.Fatal("Caller B remained blocked after detached singleflight probe cleared cooldown")
	}
	if coolingC := <-doneC; coolingC {
		t.Fatal("Caller C remained blocked after detached singleflight probe cleared cooldown")
	}
	if cliCalls.Load() != 1 {
		t.Fatalf("cliCalls = %d, want 1 shared probe", cliCalls.Load())
	}
	if _, active := q.Active(key); active {
		t.Fatal("cooldown entry remained after singleflight probe succeeded")
	}
}

func TestAntigravityQuotaDetachedProbeShutdownCleanup(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 21, 0, 0, 0, time.UTC)
	q, key, _ := testLoginQuota(&now)
	now = now.Add(time.Minute)
	exe := fakeOfficialAgyBinary(t)

	started := make(chan struct{})
	probeExited := make(chan error, 1)
	inspector := NewAntigravityAccountInspector(AntigravityAccountInspectorOptions{
		Environment: func() map[string]string { return map[string]string{"HOME": t.TempDir()} },
		ResolveOrca: func(string, map[string]string) string { return "" },
		RunCLIUsage: func(ctx context.Context, _ string, _ map[string]string) ([]byte, error) {
			close(started)
			<-ctx.Done()
			probeExited <- ctx.Err()
			return nil, ctx.Err()
		},
	})
	pin := pinnedOperationIdentity{
		accountKeyHash:        "login-a",
		credFingerprint:       "fp-a",
		hasHostActiveIdentity: true,
		hostKeychainActive:    true,
		hostActiveIdentity:    ws.AntigravityPublicIdentity{Subject: "sub-a", AccountKeyHash: "login-a"},
	}
	spec := OperationSpec{
		Provider:               "antigravity",
		Model:                  "gemini-4-neon",
		ExecutablePath:         exe,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	}
	executor := Executor{
		QuotaCooldown:                    q,
		AntigravityQuotaInspector:        inspector,
		AntigravityCredentialFingerprint: func(map[string]string) string { return "fp-a" },
	}

	// Caller A cancels with zero other callers remaining.
	ctxA, cancelA := context.WithCancel(t.Context())
	doneA := make(chan struct{})
	go func() {
		defer close(doneA)
		executor.checkLoginQuota(ctxA, spec, pin)
	}()
	<-started
	cancelA()
	select {
	case <-doneA:
	case <-time.After(2 * time.Second):
		t.Fatal("Caller A did not return on cancellation")
	}

	// Closing the tracker cancels the detached probe and cleans up cleanly with no leaked goroutines.
	q.Close()
	select {
	case err := <-probeExited:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("detached probe exit err = %v, want context.Canceled", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("detached probe did not exit on tracker Close()")
	}

	q.mu.Lock()
	entry := q.entries[key]
	remainingProbes := len(q.activeProbes)
	probeDone := entry.probeDone
	q.mu.Unlock()
	if remainingProbes != 0 || probeDone != nil {
		t.Fatalf("shutdown cleanup incomplete: activeProbes=%d probeDone=%v", remainingProbes, probeDone)
	}
}
