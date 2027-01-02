//go:build formal_trace

package provider

import (
	"fmt"
	"math/rand"
	"os"
	"sync"
	"testing"
	"time"
)

type formalClock struct {
	mu  sync.Mutex
	now time.Time
}

func newFormalClock() *formalClock {
	return &formalClock{now: time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)}
}

func (c *formalClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *formalClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	c.mu.Unlock()
}

func (c *formalClock) AdvanceTo(target time.Time) {
	c.mu.Lock()
	if target.After(c.now) {
		c.now = target.UTC()
	}
	c.mu.Unlock()
}

func makeQuotaSnapshotReading(now time.Time, updatedAt time.Time, clearLimit bool, valid bool) *orcaRateLimitSnapshot {
	used5h := 15.0
	usedWeekly := 20.0
	var reset5h *int64
	if !clearLimit {
		used5h = 100.0
		ms := now.Add(96 * time.Hour).UTC().UnixMilli()
		reset5h = &ms
	}
	buckets := []orcaRateLimitBucket{
		{ID: "gemini-5h", UsedPercent: &used5h, WindowMinutes: 300, ResetsAt: reset5h},
	}
	if valid {
		buckets = append(buckets, orcaRateLimitBucket{
			ID:            "gemini-weekly",
			UsedPercent:   &usedWeekly,
			WindowMinutes: 10080,
		})
	}
	return &orcaRateLimitSnapshot{
		Provider:  "antigravity",
		Status:    "ok",
		UpdatedAt: updatedAt.UTC().UnixMilli(),
		Buckets:   buckets,
	}
}

func makeCLIUsageJSON(now time.Time, clearLimit bool, valid bool) []byte {
	if !valid {
		return []byte(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"gemini","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.8}]}]}}}`)
	}
	if clearLimit {
		return []byte(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"gemini","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.85},{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.80}]}]}}}`)
	}
	resetStr := now.Add(96 * time.Hour).UTC().Format(time.RFC3339Nano)
	return []byte(fmt.Sprintf(`{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"gemini","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.0,"reset_time":%q},{"id":"gemini-weekly","window":"weekly","remaining_fraction":0.5}]}]}}}`, resetStr))
}

const (
	formalLongTTL  = 96 * time.Hour
	formalShortTTL = 5 * time.Minute
)

func pickDistinctDisc(rng *rand.Rand, choices []string, exclude string) string {
	var valid []string
	for _, c := range choices {
		if c != exclude {
			valid = append(valid, c)
		}
	}
	return valid[rng.Intn(len(valid))]
}

func TestCrossTenantAccountCacheIsolationFormalTrace(t *testing.T) {
	traceDir := os.Getenv(formalTraceEnvVar)

	scenarios := []struct {
		name string
		run  func(*accountCacheTraceHarness)
	}{
		// 1-8: LKG cross-account, cross-exec, TTL, disk purge, restart reload, & atomic ApplyFallback locking (P1-4)
		{
			name: "01_lkg_same_account_lookup_and_apply_current",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupBegin("a1", "e1")
				h.LkgApplyFallbackComplete()
				h.Quiescent()
			},
		},
		{
			name: "02_lkg_cross_account_conflict_purges_mem_and_disk",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupBegin("a2", "e1")
				h.LkgRestartReload()
				h.Quiescent()
			},
		},
		{
			name: "03_lkg_cross_executable_conflict_purges_mem_and_disk",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupBegin("a1", "e2")
				h.LkgRestartReload()
				h.Quiescent()
			},
		},
		{
			name: "04_lkg_ttl_expiry_purges_on_lookup",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgExpire()
				h.LkgLookupBegin("a1", "e1")
				h.LkgRestartReload()
				h.Quiescent()
			},
		},
		{
			name: "05_lkg_ttl_expiry_skipped_on_restart_reload",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a2", "e2")
				h.LkgExpire()
				h.LkgRestartReload()
				h.LkgInvalidate(false)
				h.Quiescent()
			},
		},
		{
			name: "06_lkg_atomic_apply_fallback_excludes_mutations_allows_rejected_save",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupBegin("a1", "e1")
				h.LkgSaveRejected("error")
				h.LkgApplyFallbackComplete()
				h.LkgInvalidate(true)
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupBegin("a1", "e1")
				h.LkgApplyFallbackComplete()
				h.LkgSaveReady("a2", "e2")
				h.LkgLookupBegin("a2", "e2")
				h.LkgApplyFallbackComplete()
				h.Quiescent()
			},
		},
		{
			name: "07_lkg_restart_reload_fresh_then_switch_purge",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgRestartReload()
				h.LkgLookupBegin("a1", "e1")
				h.LkgApplyFallbackComplete()
				h.LkgLookupBegin("a2", "e1")
				h.Quiescent()
			},
		},
		{
			name: "08_lkg_rejected_diagnostics_preserve_valid_lkg",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgSaveRejected("error")
				h.LkgSaveRejected("degraded")
				h.LkgSaveRejected("inconclusive")
				h.LkgSaveRejected("empty")
				h.LkgSaveRejected("stale")
				h.LkgLookupBegin("a1", "e1")
				h.LkgApplyFallbackComplete()
				h.Quiescent()
			},
		},
		// 9-16: Logout, OAuth refresh, cred switch, account switch, & stale generation fencing
		{
			name: "09_clear_runtime_wipes_legacy_and_login_fences_stale_429",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.DirectRecord429("login_a1", formalLongTTL)
				h.OpStart("login_a1")
				h.ClearRuntime()
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("login_a1")
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "10_invalidate_oauth_retires_legacy_preserves_login_and_late_429",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.DirectRecord429("login_a1", formalLongTTL)
				h.OpStart("login_a2")
				h.InvalidateOAuth()
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "11_stale_clear_cannot_revoke_login_limit_across_oauth",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.OpStart("login_a1")
				h.InvalidateOAuth()
				h.OpFinishClear()
				h.CheckActive("login_a1")
				h.Quiescent()
			},
		},
		{
			name: "12_cred_switch_retires_c1_preserves_c2_and_accepts_c2_lineage",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.OpStart("leg_c2_a2")
				h.CredSwitch("c1", "c2")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.CheckActive("leg_c2_a2")
				h.Quiescent()
			},
		},
		{
			name: "13_cred_switch_rejects_retired_c1_and_flipback_resurrection",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a1")
				h.CredSwitch("c1", "c2")
				h.OpFinishRecord429(formalLongTTL)
				h.OpStart("leg_c1_a1")
				h.CredSwitch("c1", "c2")
				h.CredSwitch("c2", "c1")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "14_account_switch_except_a2_evicts_a1_preserves_a2_and_login",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.DirectRecord429("login_a1", formalLongTTL)
				h.OpStart("leg_c2_a2")
				h.ClearExceptAccount("a2")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.CheckActive("leg_c2_a2")
				h.CheckActive("login_a1")
				h.Quiescent()
			},
		},
		{
			name: "15_account_switch_rejects_retired_a1_and_clears_a2_via_lineage",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c2_a2", formalLongTTL)
				h.OpStart("leg_c1_a1")
				h.ClearExceptAccount("a2")
				h.OpFinishRecord429(formalLongTTL)
				h.OpStart("leg_c2_a2")
				h.ClearExceptAccount("a2")
				h.OpFinishClear()
				h.CheckActive("leg_c2_a2")
				h.Quiescent()
			},
		},
		{
			name: "16_cooldown_expiry_prunes_on_active_read",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalShortTTL)
				h.CheckActive("leg_c1_a1")
				h.ExpireCooldown("leg_c1_a1")
				h.CheckActive("leg_c1_a1")
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		// 17-24: P1-2 Login-key observed adoption & P1-3 Faithful wrapper resolution (home, lineage, alias chain)
		{
			name: "17_login_key_observed_adopt_only_and_adopt_and_record",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				// Login-key adopt-only at current gen (antigravity_identity.go:599-600)
				h.OpStart("login_a2")
				h.OpFinishAdoptOnly("c1", "h1", "e1", false, "a1")
				h.CheckActive("leg_c1_a1")
				h.ResolveObserved("c1", "h1", "e1", "a1", false)
				// Login-key adopt-and-record at current gen (antigravity_identity.go:668-669): no subject!
				h.OpStart("login_a1")
				h.OpFinishAdoptAndRecord("c1", "h1", "e1", false, "a2", formalLongTTL)
				h.CheckActive("login_a1")
				// Login-key adopt-and-record across OAuth invalidation: merge-only
				h.OpStart("login_a2")
				h.InvalidateOAuth()
				h.OpFinishAdoptAndRecord("c1", "h1", "e1", false, "a1", formalLongTTL)
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "18_direct_adopt_and_adoption_lineage_merge_vs_cross_account_block",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a2")
				h.DirectAdopt("leg_c1_a2", "h1", "e1", true, "a1")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a2")
				h.OpStart("leg_c1_a1")
				h.DirectAdopt("leg_c1_a2", "h1", "e1", true, "a1")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "19_wrapper_resolution_cross_home_and_cross_exec_rejected",
			run: func(h *accountCacheTraceHarness) {
				h.DirectAdopt("leg_c1_a2", "h1", "e1", true, "a3")
				h.CredSwitch("c1", "c2")
				// Same home + same exec + fileWrapper -> independent HIT
				h.ResolveObserved("c2", "h1", "e1", "a2", true)
				// Different home (h2) on SAME exec -> MISS (home == oldHome check)
				h.ResolveObserved("c2", "h2", "e1", "a2", true)
				h.ResolveObserved("c1", "h2", "e1", "a2", false)
				// Different exec (e2) on SAME home -> MISS
				h.ResolveObserved("c2", "h1", "e2", "a2", true)
				// Non-wrapper across cred switch -> MISS
				h.ResolveObserved("c2", "h1", "e1", "a2", false)
				h.Quiescent()
			},
		},
		{
			name: "20_confirm_wrapper_no_lineage_blocks_cross_cred_resolution",
			run: func(h *accountCacheTraceHarness) {
				h.ConfirmWrapper("c1", "h1", "e1", "a1")
				// Same baseScope + exact account -> HIT
				h.ResolveObserved("c1", "h1", "e1", "a1", true)
				// Unconfirmed alias a2 -> MISS (supersededDiscoveryHash == "")
				h.ResolveObserved("c1", "h1", "e1", "a2", true)
				// Different baseCred c2 -> MISS because hasAdoptionLineage == false!
				h.ResolveObserved("c2", "h1", "e1", "a1", true)
				h.CredSwitch("c1", "c2")
				h.ResolveObserved("c2", "h1", "e1", "a1", true)
				h.Quiescent()
			},
		},
		{
			name: "21_confirmed_alias_chain_a3_to_a1_to_a2_vs_unconfirmed_rejection",
			run: func(h *accountCacheTraceHarness) {
				// Confirmed chain: adopt a1 superseding a3 -> confirm a1 -> re-adopt a2 with stale sup a3
				// setObservedIdentityLocked chains obsSuperseded = a1!
				h.DirectAdopt("leg_c1_a1", "h1", "e1", true, "a3")
				h.ConfirmObserved("a2")
				h.ConfirmObserved("a1")
				h.DirectAdopt("leg_c1_a2", "h1", "e1", true, "a3")
				// Now a1 resolves to a2 (valid alias chain!), while stale a3 MISSES!
				h.ResolveObserved("c1", "h1", "e1", "a1", false)
				h.ResolveObserved("c1", "h1", "e1", "a3", false)
				h.ResolveObserved("c1", "h1", "e1", "a2", false)
				h.Quiescent()
			},
		},
		{
			name: "22_unconfirmed_readoption_does_not_chain_alias",
			run: func(h *accountCacheTraceHarness) {
				// Without ConfirmObserved: re-adopting a2 with sup=a3 keeps obsSuperseded=a3 (a1 misses!)
				h.DirectAdopt("leg_c1_a1", "h1", "e1", true, "a3")
				h.DirectAdopt("leg_c1_a2", "h1", "e1", true, "a3")
				h.ResolveObserved("c1", "h1", "e1", "a1", false)
				h.ResolveObserved("c1", "h1", "e1", "a3", false)
				h.ResolveObserved("c1", "h1", "e1", "none", false)
				h.Quiescent()
			},
		},
		{
			name: "23_op_finish_adopt_rejected_after_clear_and_merged_via_lineage",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a2")
				h.DirectAdopt("leg_c1_a2", "h1", "e1", true, "a3")
				h.OpFinishAdoptAndRecord("c1", "h1", "e1", true, "a3", formalLongTTL)
				h.OpStart("leg_c1_a1")
				h.ClearRuntime()
				h.OpFinishAdoptAndRecord("c1", "h1", "e1", false, "a3", formalLongTTL)
				h.OpStart("login_a1")
				h.ClearRuntime()
				h.OpFinishAdoptOnly("c1", "h1", "e1", false, "a3")
				h.Quiescent()
			},
		},
		// 24-32: P1-1 Real multi-entry BeginAntigravityQuotaRefresh & live CLI refresh fencing
		{
			name: "24_multi_entry_refresh_clears_only_matching_account_subject",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefreshQuota()
				// Snapshot only has a2 -> MUST clear login_a2 and preserve login_a1!
				h.CompleteRefreshQuota("a2", false, true, true)
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "25_multi_entry_refresh_both_accounts_with_a1_version_fenced",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefreshQuota()
				// Concurrent 429 bumps login_a1.version -> login_a1 fenced, login_a2 cleared!
				h.DirectRecord429("login_a1", formalLongTTL)
				h.CompleteRefreshQuota("both", false, true, true)
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "26_multi_entry_refresh_both_accounts_with_a1_pointer_replaced",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefreshQuota()
				// Clear + recreate replaces login_a1 pointer (version back to 1) -> fenced, login_a2 cleared!
				h.DirectClear("login_a1")
				h.DirectRecord429("login_a1", formalLongTTL)
				h.CompleteRefreshQuota("both", false, true, true)
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "27_multi_entry_refresh_clears_and_updates_both_accounts",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefreshQuota()
				h.CompleteRefreshQuota("both", false, true, false)
				h.BeginRefreshQuota()
				h.CompleteRefreshQuota("both", false, true, true)
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "28_refresh_quota_fenced_by_oauth_gen_bump_inconclusive_and_stale",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.BeginRefreshQuota()
				h.CompleteRefreshQuota("a1", true, true, true)
				h.BeginRefreshQuota()
				h.CompleteRefreshQuota("a1", false, false, true)
				h.BeginRefreshQuota()
				h.InvalidateOAuth()
				h.CompleteRefreshQuota("a1", false, true, true)
				h.CheckActive("login_a1")
				h.Quiescent()
			},
		},
		{
			name: "29_refresh_quota_skips_legacy_and_adopted_subjectless_entries",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.OpStart("login_a2")
				h.OpFinishAdoptAndRecord("c1", "h1", "e1", false, "a1", formalLongTTL)
				h.DirectRecord429("login_a1", formalLongTTL)
				// Only login_a1 has antigravitySubject != "" -> refreshReads = ["login_a1"]!
				h.BeginRefreshQuota()
				h.CompleteRefreshQuota("both", false, true, true)
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "30_refresh_live_cli_valid_clears_updates_and_invalid_rejected",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefreshLive("login_a2")
				h.CompleteRefreshLive(false, true)
				h.BeginRefreshLive("login_a2")
				h.CompleteRefreshLive(true, false)
				h.BeginRefreshLive("login_a2")
				h.CompleteRefreshLive(true, true)
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "31_refresh_live_fenced_by_clear_recreate_and_generation_bump",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.BeginRefreshLive("login_a1")
				h.DirectClear("login_a1")
				h.DirectRecord429("login_a1", formalLongTTL)
				h.CompleteRefreshLive(true, true)
				h.BeginRefreshLive("login_a1")
				h.InvalidateOAuth()
				h.CompleteRefreshLive(true, true)
				h.CheckActive("login_a1")
				h.Quiescent()
			},
		},
		{
			name: "32_combined_switch_wrapper_lkg_and_multi_entry_refresh",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.DirectRecord429("login_a1", formalLongTTL)
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefreshQuota()
				h.LkgLookupBegin("a1", "e1")
				h.OpStart("login_a2")
				h.ClearExceptAccount("a2")
				h.LkgApplyFallbackComplete()
				h.LkgInvalidate(false)
				h.CompleteRefreshQuota("both", false, true, true)
				h.OpFinishAdoptAndRecord("c1", "h1", "e2", false, "a1", formalLongTTL)
				h.LkgSaveReady("a2", "e2")
				h.LkgRestartReload()
				h.LkgLookupBegin("a2", "e2")
				h.LkgApplyFallbackComplete()
				h.CheckActive("login_a1")
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "33_op_finish_adopt_non_default_c2_h2_e2_wrapper_dimensions",
			run: func(h *accountCacheTraceHarness) {
				// Login-key OpFinishAdoptOnly on non-default c2, h2, e2, wrapper=true, superseded=none
				h.OpStart("login_a2")
				h.OpFinishAdoptOnly("c2", "h2", "e2", true, "none")
				// Exact (c2, h2, e2) resolves; wrong home h1 or wrong exec e1 misses
				h.ResolveObserved("c2", "h2", "e2", "none", true)
				h.ResolveObserved("c2", "h1", "e2", "a2", true)
				h.ResolveObserved("c2", "h2", "e1", "a2", true)
				// Independent wrapper across cred switch c2 -> c1 on same (h2, e2) hits
				h.CredSwitch("c2", "c1")
				h.ResolveObserved("c1", "h2", "e2", "a2", true)
				// Legacy-key OpFinishAdoptAndRecord on c2, h2, e2, wrapper=true, superseded=a1
				h.OpStart("leg_c2_a2")
				h.OpFinishAdoptAndRecord("c2", "h2", "e2", true, "a1", formalLongTTL)
				h.CheckActive("leg_c2_a2")
				h.ResolveObserved("c2", "h2", "e2", "a1", true)
				// Confirm a2 (superseded=a3) then login-key OpFinishAdoptAndRecord on c2, h2, e2, wrapper=true, superseded=a3 chains obsSuperseded -> a2
				h.OpStart("leg_c2_a2")
				h.OpFinishAdoptAndRecord("c2", "h2", "e2", true, "a3", formalLongTTL)
				h.ConfirmObserved("a2")
				h.OpStart("login_a1")
				h.OpFinishAdoptAndRecord("c2", "h2", "e2", true, "a3", formalLongTTL)
				h.CheckActive("login_a1")
				h.ResolveObserved("c2", "h2", "e2", "a2", true)
				h.ResolveObserved("c2", "h2", "e2", "a3", true)
				// Verify h2 adoption lineage does NOT merge an h1 legacy scope at old gen
				h.OpStart("leg_c2_a2")
				h.DirectAdopt("leg_c2_a2", "h2", "e2", true, "a3")
				h.OpFinishAdoptAndRecord("c2", "h2", "e2", true, "a3", formalLongTTL)
				h.CheckActive("leg_c2_a2")
				h.Quiescent()
			},
		},
	}

	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
			h := newAccountCacheTraceHarness(t)
			sc.run(h)
			h.writeTrace(traceDir, sc.name)
		})
	}

	// 18 deterministic seeded randomized interleaving scenarios (total 50 traces >= 40).
	allKeys := []string{"leg_c1_a1", "leg_c1_a2", "leg_c2_a2", "login_a1", "login_a2"}
	legacyKeys := []string{"leg_c1_a1", "leg_c1_a2", "leg_c2_a2"}
	accounts := []string{"a1", "a2"}
	discChoices := []string{"none", "a1", "a2", "a3"}
	creds := []string{"c1", "c2"}
	homes := []string{"h1", "h2"}
	execs := []string{"e1", "e2"}
	snapSets := []string{"none", "a1", "a2", "both"}
	rejectKinds := []string{"error", "degraded", "inconclusive", "empty", "stale"}

	for seed := int64(1); seed <= 18; seed++ {
		name := fmt.Sprintf("rand_seed_%02d", seed)
		t.Run(name, func(t *testing.T) {
			h := newAccountCacheTraceHarness(t)
			rng := rand.New(rand.NewSource(20261231 + seed*7919))
			opBudget := 0
			const maxRandOps = 18

			for opBudget < maxRandOps {
				curGen := int(h.tracker.Generation("antigravity"))
				canBumpGen := curGen < 20
				now := h.clock.Now().UTC()

				h.tracker.mu.Lock()
				var liveKeys, liveLoginKeys, subjLoginKeys, nonEmptyKeys []string
				var earliestLiveKey string
				var earliestReset time.Time
				uniqueEarliest := false
				for _, k := range allKeys {
					e := h.tracker.entries[h.keyToScope[k]]
					if e == nil {
						continue
					}
					nonEmptyKeys = append(nonEmptyKeys, k)
					if e.resetsAt.After(now) {
						liveKeys = append(liveKeys, k)
						if formalIsLoginKey(k) {
							liveLoginKeys = append(liveLoginKeys, k)
							if e.antigravitySubject != "" {
								subjLoginKeys = append(subjLoginKeys, k)
							}
						}
						if earliestLiveKey == "" || e.resetsAt.Before(earliestReset) {
							earliestLiveKey = k
							earliestReset = e.resetsAt
							uniqueEarliest = true
						} else if e.resetsAt.Equal(earliestReset) {
							uniqueEarliest = false
						}
					}
				}
				obs, hasObs := h.tracker.observedIdentities["antigravity"]
				hasObs = hasObs && obs.accountKeyHash != ""
				h.tracker.mu.Unlock()

				var lkgEntry RuntimeCatalogLKGEntry
				hasLkgMem := false
				if h.pendingLkg == nil {
					lkgEntry, hasLkgMem = h.lkg.Snapshot("antigravity")
				}
				lkgMemUnexpired := hasLkgMem && (lkgEntry.ExpiresAt.IsZero() || !now.After(lkgEntry.ExpiresAt))

				switch rng.Intn(25) {
				case 0:
					if h.inFlight == nil {
						h.OpStart(allKeys[rng.Intn(len(allKeys))])
						opBudget++
					}
				case 1:
					if h.inFlight != nil {
						h.OpFinishRecord429(formalLongTTL + time.Duration(opBudget)*time.Hour)
					}
				case 2:
					if h.inFlight != nil {
						h.OpFinishClear()
					}
				case 3:
					if h.inFlight != nil && canBumpGen {
						bc := decodeFormalCredFromScope(h.mustScopeForKey(h.inFlight.modelKey))
						if bc == "none" {
							bc = creds[rng.Intn(2)]
						}
						acct := decodeFormalDiscHash(h.inFlight.pinned.accountKeyHash)
						sup := pickDistinctDisc(rng, discChoices, acct)
						h.OpFinishAdoptOnly(bc, homes[rng.Intn(2)], execs[rng.Intn(2)], rng.Intn(2) == 1, sup)
						opBudget++
					}
				case 4:
					if h.inFlight != nil && canBumpGen {
						bc := decodeFormalCredFromScope(h.mustScopeForKey(h.inFlight.modelKey))
						if bc == "none" {
							bc = creds[rng.Intn(2)]
						}
						acct := decodeFormalDiscHash(h.inFlight.pinned.accountKeyHash)
						sup := pickDistinctDisc(rng, discChoices, acct)
						h.OpFinishAdoptAndRecord(bc, homes[rng.Intn(2)], execs[rng.Intn(2)], rng.Intn(2) == 1, sup, formalLongTTL+time.Duration(opBudget)*time.Hour)
						opBudget++
					}
				case 5:
					k := allKeys[rng.Intn(len(allKeys))]
					ttl := formalLongTTL + time.Duration(opBudget)*time.Hour
					if rng.Intn(4) == 0 && len(liveKeys) == 0 {
						ttl = formalShortTTL
					}
					h.DirectRecord429(k, ttl)
					opBudget++
				case 6:
					if len(nonEmptyKeys) > 0 {
						h.DirectClear(nonEmptyKeys[rng.Intn(len(nonEmptyKeys))])
						opBudget++
					}
				case 7:
					if canBumpGen {
						lk := legacyKeys[rng.Intn(len(legacyKeys))]
						acct := h.decodeScopeAcct(h.mustScopeForKey(lk))
						sup := pickDistinctDisc(rng, discChoices, acct)
						h.DirectAdopt(lk, homes[rng.Intn(2)], execs[rng.Intn(2)], rng.Intn(2) == 1, sup)
						opBudget++
					}
				case 8:
					h.ConfirmWrapper(creds[rng.Intn(2)], homes[rng.Intn(2)], execs[rng.Intn(2)], accounts[rng.Intn(2)])
					opBudget++
				case 9:
					if canBumpGen {
						h.ClearRuntime()
						opBudget++
					}
				case 10:
					if canBumpGen {
						h.InvalidateOAuth()
						opBudget++
					}
				case 11:
					if canBumpGen {
						i := rng.Intn(2)
						h.CredSwitch(creds[i], creds[1-i])
						opBudget++
					}
				case 12:
					if canBumpGen {
						h.ClearExceptAccount(accounts[rng.Intn(2)])
						opBudget++
					}
				case 13:
					if uniqueEarliest && earliestLiveKey != "" && earliestReset.Sub(now) <= 2*time.Hour {
						h.ExpireCooldown(earliestLiveKey)
						opBudget++
					}
				case 14:
					h.CheckActive(allKeys[rng.Intn(len(allKeys))])
					opBudget++
				case 15:
					if hasObs {
						h.ConfirmObserved(accounts[rng.Intn(2)])
						opBudget++
					}
				case 16:
					if hasObs {
						h.ResolveObserved(creds[rng.Intn(2)], homes[rng.Intn(2)], execs[rng.Intn(2)], discChoices[rng.Intn(len(discChoices))], rng.Intn(2) == 1)
						opBudget++
					}
				case 17:
					if h.pendingRefresh == nil && len(subjLoginKeys) > 0 {
						h.BeginRefreshQuota()
					}
				case 18:
					if h.pendingRefresh == nil && len(liveLoginKeys) > 0 {
						h.BeginRefreshLive(liveLoginKeys[rng.Intn(len(liveLoginKeys))])
					}
				case 19:
					if h.pendingRefresh != nil && h.pendingRefresh.mode == "quota" {
						h.CompleteRefreshQuota(snapSets[rng.Intn(len(snapSets))], rng.Intn(4) == 0, rng.Intn(4) != 0, rng.Intn(2) == 1)
					}
				case 20:
					if h.pendingRefresh != nil && h.pendingRefresh.mode == "live" {
						h.CompleteRefreshLive(rng.Intn(4) != 0, rng.Intn(2) == 1)
					}
				case 21:
					if rng.Intn(3) == 0 {
						h.LkgSaveRejected(rejectKinds[rng.Intn(len(rejectKinds))])
						opBudget++
					} else if h.pendingLkg == nil {
						h.LkgSaveReady(accounts[rng.Intn(2)], execs[rng.Intn(2)])
						opBudget++
					}
				case 22:
					if h.pendingLkg == nil {
						if lkgMemUnexpired && len(liveKeys) == 0 {
							h.LkgExpire()
							opBudget++
						} else if hasLkgMem {
							h.LkgInvalidate(rng.Intn(2) == 1)
							opBudget++
						}
					}
				case 23:
					if h.pendingLkg == nil {
						h.LkgLookupBegin(accounts[rng.Intn(2)], execs[rng.Intn(2)])
						opBudget++
					} else {
						h.LkgApplyFallbackComplete()
					}
				case 24:
					if h.pendingLkg != nil {
						h.LkgApplyFallbackComplete()
					} else {
						h.LkgRestartReload()
						opBudget++
					}
				}
			}

			if h.inFlight != nil {
				h.OpFinishRecord429(formalLongTTL)
			}
			if h.pendingRefresh != nil {
				if h.pendingRefresh.mode == "quota" {
					h.CompleteRefreshQuota("both", false, true, true)
				} else {
					h.CompleteRefreshLive(true, true)
				}
			}
			if h.pendingLkg != nil {
				h.LkgApplyFallbackComplete()
			}
			h.Quiescent()
			h.writeTrace(traceDir, name)
		})
	}
}
