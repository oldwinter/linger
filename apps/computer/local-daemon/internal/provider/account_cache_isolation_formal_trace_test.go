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

const (
	formalLongTTL  = 96 * time.Hour
	formalShortTTL = 5 * time.Minute
)

func TestCrossTenantAccountCacheIsolationFormalTrace(t *testing.T) {
	traceDir := os.Getenv(formalTraceEnvVar)

	scenarios := []struct {
		name string
		run  func(*accountCacheTraceHarness)
	}{
		// 1-8: LKG cross-account, cross-executable, TTL, disk purge, & restart reload isolation
		{
			name: "01_lkg_same_account_hit",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupFallback("a1", "e1")
				h.Quiescent()
			},
		},
		{
			name: "02_lkg_cross_account_conflict_purges_mem_and_disk",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupFallback("a2", "e1")
				h.LkgRestartReload()
				h.Quiescent()
			},
		},
		{
			name: "03_lkg_cross_executable_conflict_purges_mem_and_disk",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgLookupFallback("a1", "e2")
				h.LkgRestartReload()
				h.Quiescent()
			},
		},
		{
			name: "04_lkg_ttl_expiry_purges_on_lookup",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgExpire()
				h.LkgLookupFallback("a1", "e1")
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
			name: "06_lkg_restart_reload_fresh_then_switch_purge",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgRestartReload()
				h.LkgLookupFallback("a1", "e1")
				h.LkgLookupFallback("a2", "e1")
				h.Quiescent()
			},
		},
		{
			name: "07_lkg_auth_required_invalidates_mem_and_disk",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.LkgInvalidate(true)
				h.LkgRestartReload()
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
				h.LkgLookupFallback("a1", "e1")
				h.Quiescent()
			},
		},
		// 9-16: Logout, OAuth refresh, credential switch, account switch, & stale generation fencing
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
			name: "10_invalidate_oauth_retires_legacy_preserves_login_and_late_login_429",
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
			name: "13_cred_switch_rejects_retired_c1_stale_429",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a1")
				h.CredSwitch("c1", "c2")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "14_cred_switch_flipback_c1_c2_c1_blocks_gen0_resurrection",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a1")
				h.CredSwitch("c1", "c2")
				h.CredSwitch("c2", "c1")
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "15_account_switch_except_a2_evicts_a1_preserves_a2_and_login",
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
			name: "16_account_switch_rejects_retired_a1_stale_429_and_stale_clear",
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
		// 17-22: Cooldown expiry pruning, observed identity adoption, confirmation, conflict, & wrapper resolution
		{
			name: "17_cooldown_expiry_prunes_on_active_read",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalShortTTL)
				h.CheckActive("leg_c1_a1")
				h.ExpireCooldown("leg_c1_a1")
				h.CheckActive("leg_c1_a1")
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "18_direct_adopt_and_concurrent_adoption_lineage_merge",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a2")
				h.DirectAdopt("leg_c1_a2", "e1", true)
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a2")
				h.Quiescent()
			},
		},
		{
			name: "19_direct_adopt_a2_blocks_cross_account_a1_stale_record",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a1")
				h.DirectAdopt("leg_c1_a2", "e1", true)
				h.OpFinishRecord429(formalLongTTL)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "20_op_finish_adopt_only_confirm_conflict_and_resolve",
			run: func(h *accountCacheTraceHarness) {
				h.OpStart("leg_c1_a2")
				h.OpFinishAdoptOnly("e1", true)
				h.ConfirmObserved("a1")
				h.ConfirmObserved("a2")
				h.ResolveObserved("c1", "e1", "a2", false)
				h.ResolveObserved("c1", "e1", "a1", false)
				h.ResolveObserved("c1", "e1", "none", false)
				h.ResolveObserved("c1", "e2", "a2", true)
				h.Quiescent()
			},
		},
		{
			name: "21_wrapper_observed_identity_survives_cred_switch_for_same_exec",
			run: func(h *accountCacheTraceHarness) {
				h.DirectAdopt("leg_c1_a2", "e1", true)
				h.CredSwitch("c1", "c2")
				h.ResolveObserved("c2", "e1", "a2", true)
				h.ResolveObserved("c2", "e1", "a2", false)
				h.ResolveObserved("c2", "e2", "a2", true)
				h.Quiescent()
			},
		},
		{
			name: "22_op_finish_adopt_and_record_all_branches",
			run: func(h *accountCacheTraceHarness) {
				// Branch 1: adoptAndWrite at current gen
				h.OpStart("leg_c1_a2")
				h.OpFinishAdoptAndRecord("e1", false, formalLongTTL)
				// Branch 2: mergeOnly via login limit across OAuth invalidation
				h.OpStart("login_a1")
				h.InvalidateOAuth()
				h.OpFinishAdoptAndRecord("e1", false, formalLongTTL)
				// Branch 3: mergeOnly via adoption lineage
				h.OpStart("leg_c1_a2")
				h.DirectAdopt("leg_c1_a2", "e1", true)
				h.OpFinishAdoptAndRecord("e1", true, formalLongTTL)
				// Branch 4: rejected after ClearRuntime
				h.OpStart("leg_c1_a1")
				h.ClearRuntime()
				h.OpFinishAdoptAndRecord("e1", false, formalLongTTL)
				// Branch 5: OpFinishAdoptOnly rejected after ClearRuntime
				h.OpStart("leg_c1_a1")
				h.ClearRuntime()
				h.OpFinishAdoptOnly("e1", false)
				h.Quiescent()
			},
		},
		// 23-32: Async quota refresh pointer + version + generation + subject + quality fencing
		{
			name: "23_refresh_quota_valid_clears_matching_entry",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.BeginRefresh("leg_c1_a1")
				h.CompleteRefreshQuota("a1", false, true, true)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "24_refresh_quota_valid_updates_deadline",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a1", formalLongTTL)
				h.BeginRefresh("login_a1")
				h.CompleteRefreshQuota("a1", false, true, false)
				h.CheckActive("login_a1")
				h.Quiescent()
			},
		},
		{
			name: "25_refresh_quota_fenced_by_pointer_replacement_clear_recreate",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.BeginRefresh("leg_c1_a1")
				h.DirectClear("leg_c1_a1")
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.CompleteRefreshQuota("a1", false, true, true)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "26_refresh_quota_fenced_by_concurrent_429_version_bump",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.BeginRefresh("leg_c1_a1")
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.CompleteRefreshQuota("a1", false, true, true)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "27_refresh_quota_fenced_by_generation_bump_across_cred_switch",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.BeginRefresh("leg_c1_a1")
				h.CredSwitch("c2", "c1")
				h.CompleteRefreshQuota("a1", false, true, true)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "28_refresh_quota_fenced_by_cross_account_subject_mismatch",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.BeginRefresh("leg_c1_a1")
				h.CompleteRefreshQuota("a2", false, true, true)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "29_refresh_quota_fenced_by_inconclusive_and_stale_snapshot",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.BeginRefresh("leg_c1_a1")
				h.CompleteRefreshQuota("a1", true, true, true)
				h.BeginRefresh("leg_c1_a1")
				h.CompleteRefreshQuota("a1", false, false, true)
				h.CheckActive("leg_c1_a1")
				h.Quiescent()
			},
		},
		{
			name: "30_refresh_live_valid_clears_and_updates_invalid_rejected",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("leg_c2_a2", formalLongTTL)
				h.BeginRefresh("leg_c2_a2")
				h.CompleteRefreshLive(false, true)
				h.BeginRefresh("leg_c2_a2")
				h.CompleteRefreshLive(true, false)
				h.BeginRefresh("leg_c2_a2")
				h.CompleteRefreshLive(true, true)
				h.CheckActive("leg_c2_a2")
				h.Quiescent()
			},
		},
		{
			name: "31_refresh_live_fenced_by_oauth_invalidation_on_login_key",
			run: func(h *accountCacheTraceHarness) {
				h.DirectRecord429("login_a2", formalLongTTL)
				h.BeginRefresh("login_a2")
				h.InvalidateOAuth()
				h.CompleteRefreshLive(true, true)
				h.CheckActive("login_a2")
				h.Quiescent()
			},
		},
		{
			name: "32_combined_account_switch_lkg_and_refresh_isolation",
			run: func(h *accountCacheTraceHarness) {
				h.LkgSaveReady("a1", "e1")
				h.DirectRecord429("leg_c1_a1", formalLongTTL)
				h.DirectRecord429("login_a1", formalLongTTL)
				h.BeginRefresh("login_a1")
				h.OpStart("leg_c2_a2")
				h.ClearExceptAccount("a2")
				h.LkgLookupFallback("a2", "e1")
				h.CompleteRefreshQuota("a1", false, true, true)
				h.OpFinishAdoptAndRecord("e2", true, formalLongTTL)
				h.LkgSaveReady("a2", "e2")
				h.LkgRestartReload()
				h.LkgLookupFallback("a2", "e2")
				h.CheckActive("login_a1")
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
	creds := []string{"c1", "c2"}
	execs := []string{"e1", "e2"}
	rejectKinds := []string{"error", "degraded", "inconclusive", "empty", "stale"}

	for seed := int64(1); seed <= 18; seed++ {
		name := fmt.Sprintf("rand_seed_%02d", seed)
		t.Run(name, func(t *testing.T) {
			h := newAccountCacheTraceHarness(t)
			rng := rand.New(rand.NewSource(20261230 + seed*7919))
			const maxOps = 18

			for h.opCount < maxOps {
				// Bound generation below manifest MaxGen (25).
				curGen := int(h.tracker.Generation("antigravity"))
				canBumpGen := curGen < 20

				// Collect live keys for refresh/clear/expire selection.
				now := h.clock.Now().UTC()
				h.tracker.mu.Lock()
				var liveKeys []string
				var nonEmptyKeys []string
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

				lkgEntry, hasLkgMem := h.lkg.Snapshot("antigravity")
				lkgMemUnexpired := hasLkgMem && (lkgEntry.ExpiresAt.IsZero() || !now.After(lkgEntry.ExpiresAt))

				choice := rng.Intn(22)
				switch choice {
				case 0:
					if !h.opActive {
						h.OpStart(allKeys[rng.Intn(len(allKeys))])
					}
				case 1:
					if h.opActive {
						h.OpFinishRecord429(formalLongTTL + time.Duration(h.opCount)*time.Hour)
					}
				case 2:
					if h.opActive {
						h.OpFinishClear()
					}
				case 3:
					if h.opActive && formalKeyAuth(h.opKey) != "none" && canBumpGen {
						h.OpFinishAdoptOnly(execs[rng.Intn(2)], rng.Intn(2) == 1)
					}
				case 4:
					if h.opActive && canBumpGen {
						if formalKeyAuth(h.opKey) != "none" || int(h.opGen) != curGen {
							h.OpFinishAdoptAndRecord(execs[rng.Intn(2)], rng.Intn(2) == 1, formalLongTTL+time.Duration(h.opCount)*time.Hour)
						}
					}
				case 5:
					k := allKeys[rng.Intn(len(allKeys))]
					ttl := formalLongTTL + time.Duration(h.opCount)*time.Hour
					if rng.Intn(4) == 0 && len(liveKeys) == 0 {
						ttl = formalShortTTL
					}
					h.DirectRecord429(k, ttl)
				case 6:
					if len(nonEmptyKeys) > 0 {
						h.DirectClear(nonEmptyKeys[rng.Intn(len(nonEmptyKeys))])
					}
				case 7:
					if canBumpGen {
						k := legacyKeys[rng.Intn(len(legacyKeys))]
						h.DirectAdopt(k, execs[rng.Intn(2)], rng.Intn(2) == 1)
					}
				case 8:
					if canBumpGen {
						h.ClearRuntime()
					}
				case 9:
					if canBumpGen {
						h.InvalidateOAuth()
					}
				case 10:
					if canBumpGen {
						i := rng.Intn(2)
						h.CredSwitch(creds[i], creds[1-i])
					}
				case 11:
					if canBumpGen {
						h.ClearExceptAccount(accounts[rng.Intn(2)])
					}
				case 12:
					if uniqueEarliest && earliestLiveKey != "" && earliestReset.Sub(now) <= 2*time.Hour {
						h.ExpireCooldown(earliestLiveKey)
					}
				case 13:
					h.CheckActive(allKeys[rng.Intn(len(allKeys))])
				case 14:
					if hasObs {
						h.ConfirmObserved(accounts[rng.Intn(2)])
					}
				case 15:
					if hasObs {
						discChoices := []string{"none", "a1", "a2"}
						h.ResolveObserved(creds[rng.Intn(2)], execs[rng.Intn(2)], discChoices[rng.Intn(3)], rng.Intn(2) == 1)
					}
				case 16:
					if !h.hasRefresh && len(liveKeys) > 0 {
						h.BeginRefresh(liveKeys[rng.Intn(len(liveKeys))])
					}
				case 17:
					if h.hasRefresh {
						h.CompleteRefreshQuota(accounts[rng.Intn(2)], rng.Intn(4) == 0, rng.Intn(4) != 0, rng.Intn(2) == 1)
					}
				case 18:
					if h.hasRefresh {
						h.CompleteRefreshLive(rng.Intn(4) != 0, rng.Intn(2) == 1)
					}
				case 19:
					if rng.Intn(3) == 0 {
						h.LkgSaveRejected(rejectKinds[rng.Intn(len(rejectKinds))])
					} else {
						h.LkgSaveReady(accounts[rng.Intn(2)], execs[rng.Intn(2)])
					}
				case 20:
					if lkgMemUnexpired && len(liveKeys) == 0 {
						h.LkgExpire()
					} else if hasLkgMem {
						h.LkgInvalidate(rng.Intn(2) == 1)
					} else {
						h.LkgLookupFallback(accounts[rng.Intn(2)], execs[rng.Intn(2)])
					}
				case 21:
					if rng.Intn(2) == 0 {
						h.LkgLookupFallback(accounts[rng.Intn(2)], execs[rng.Intn(2)])
					} else {
						h.LkgRestartReload()
					}
				}
			}

			// Settle any in-flight operation or pending refresh before Quiescent.
			if h.opActive {
				h.OpFinishRecord429(formalLongTTL)
			}
			if h.hasRefresh {
				h.CompleteRefreshLive(true, true)
			}
			h.Quiescent()
			h.writeTrace(traceDir, name)
		})
	}
}
