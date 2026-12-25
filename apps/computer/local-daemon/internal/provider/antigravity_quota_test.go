package provider

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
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
