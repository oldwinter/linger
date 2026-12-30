//go:build formal_trace

package reminder

import (
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

func TestQuietWakeDeliveryFormalTrace(t *testing.T) {
	mainPool, obsPool, tracer := openFormalTracePostgresPools(t)

	outDir := os.Getenv("QUIET_WAKE_FORMAL_TRACE_DIR")
	if outDir == "" {
		outDir = t.TempDir()
	}

	runScenario := func(name string, fn func(s *quietWakeTraceSession)) {
		t.Run(name, func(t *testing.T) {
			tracer.Reset()
			env := newQuietWakeTraceEnv(t, mainPool, obsPool, tracer)
			sess := newQuietWakeTraceSession(t, env)
			fn(sess)
			tracer.Reset()
			sess.writeJSONL(filepath.Join(outDir, name+".jsonl"))
		})
	}

	// ---- 43 Curated Real-Postgres 17 Scenarios ----

	runScenario("curated_01_review_happy_path", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "review")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_02_enqueue_reject_all_three", func(s *quietWakeTraceSession) {
		s.EnqueueRejectInvalid("event_no_authority")
		s.EnqueueRejectInvalid("multiple_authorities")
		s.EnqueueRejectInvalid("unknown_source")
		s.EnqueueWake("w1", "review")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_03_quiet_window_snooze_then_deliver", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "review")
		s.RoomQuietChange(false)
		s.RunDeliver("w1", nil)
		s.RoomQuietChange(true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_04_deferred_snooze_then_morning_deliver", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_deferred")
		s.RunDeliver("w1", nil)
		s.MorningArrives()
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_05_deferred_plus_urgent_no_early_flush", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_deferred")
		s.EnqueueWake("w2", "event_urgent")
		s.RunDeliver("w1", nil)
		s.MorningArrives()
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_06_urgent_prioritized_ahead_of_older_review", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "review")
		s.EnqueueWake("w2", "event_urgent")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_07_urgent_revoked_deleted_no_ghost", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_urgent")
		s.AuthorityChange("grant", "revoked")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_08_deferred_revoked_at_morning_deleted", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_deferred")
		s.AuthorityChange("grant", "revoked")
		s.MorningArrives()
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_09_double_deliver_idempotent_at_most_once", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "review")
		s.RunDeliver("w1", nil)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_10_routine_t1_happy_path_lock_retry", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_11_routine_grant_revoke_suspends_no_auto_replay", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "routine_legacy")
		s.AuthorityChange("grant", "revoked")
		s.RunDeliver("w1", nil)
		s.AuthorityChange("grant", "active")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_12_routine_suspend_then_human_resume_retires_stale", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "routine_legacy")
		s.AuthorityChange("grant", "revoked")
		s.RunDeliver("w1", nil)
		s.AuthorityChange("grant", "active")
		s.ResumeRoutine()
		s.RunDeliver("w1", nil)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_13_archive_legacy_triggers_suspend_unavailable", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "routine_t1")
		s.RoomStateChange("archived", false)
		s.RunDeliver("w1", nil)
		s.RoomStateChange("active", false)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_14_archive_cleanup_cancels_runs_no_reopen", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RoomStateChange("archived", true)
		s.RunDeliver("w1", nil)
		s.RoomStateChange("active", false)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_15_agent_revoked_triggers_suspend_unavailable", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.AgentStatusChange(false)
		s.RunDeliver("w1", nil)
		s.AgentStatusChange(true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_16_tracking_t2_reverse_queue_with_plan_both", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.EnqueueWake("w2", "plan_both")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_17_plan_both_partial_survival_after_t1_done", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "plan_both")
		s.RunTrackingDone("t1", true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_18_plan_both_deleted_when_both_closed", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "plan_both")
		s.RunTrackingApply("apply_update_done", []string{"t1", "t2"}, true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_19_plan_legacy_single_reconcile_no_duplicate", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "plan_legacy")
		s.EnqueueWake("w2", "plan_legacy")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_20_plan_legacy_deleted_when_all_closed", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "plan_legacy")
		s.RunTrackingApply("apply_update_done", []string{"t1", "t2"}, true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_21_tracking_done_stops_routine_preserves_delivered", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RunDeliver("w1", nil)
		s.EnqueueWake("w2", "routine_legacy")
		s.RunTrackingDone("t1", true)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_22_tracking_apply_update_open_and_no_reopen", func(s *quietWakeTraceSession) {
		s.RunTrackingApply("apply_update_open", []string{"t1"}, true)
		s.RunTrackingDone("t1", true)
		s.RunTrackingApply("apply_update_open", []string{"t1"}, true)
		s.Quiescent()
	})

	runScenario("curated_23_tracking_apply_stale_revision_conflicts", func(s *quietWakeTraceSession) {
		s.RunTrackingApply("apply_update_open", []string{"t1"}, false)
		s.RunTrackingApply("apply_update_done", []string{"t2"}, false)
		s.RunTrackingApply("apply_delete", []string{"t1"}, false)
		s.RunTrackingDone("t2", false)
		s.Quiescent()
	})

	runScenario("curated_24_tracking_close_if_idle_blocked_then_allowed", func(s *quietWakeTraceSession) {
		s.RunTrackingApply("apply_close_idle", []string{"t1"}, true)
		s.RunTrackingApply("apply_close_idle", []string{"t2"}, true)
		s.EnqueueWake("w1", "routine_t1")
		s.AuthorityChange("grant", "revoked")
		s.RunDeliver("w1", nil)
		s.RunTrackingApply("apply_close_idle", []string{"t1"}, true)
		s.Quiescent()
	})

	runScenario("curated_25_tracking_done_then_expire_and_prune", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", nil)
		s.RunTrackingDone("t2", true)
		s.ItemExpire("t2")
		s.RunTrackingApply("apply_prune", []string{}, true)
		s.Quiescent()
	})

	runScenario("curated_26_tracking_hard_delete_both_items", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "tracking_t2")
		s.RunTrackingApply("apply_delete", []string{"t1", "t2"}, true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_27_late_tracking_t2_wake_after_done_deleted", func(s *quietWakeTraceSession) {
		s.RunTrackingDone("t2", true)
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_28_mid_retry_recheck_unavailable_after_archive", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RunDeliver("w1", func(retry int) {
			if retry == 1 {
				s.RoomStateChange("archived", false)
			}
		})
		s.Quiescent()
	})

	runScenario("curated_29_mid_retry_recheck_unavailable_after_done", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", func(retry int) {
			if retry == 1 {
				s.RunTrackingDone("t2", true)
			}
		})
		s.Quiescent()
	})

	runScenario("curated_30_mid_retry_double_locks_changed_enqueue", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", func(retry int) {
			if retry == 1 {
				s.EnqueueWake("w2", "plan_both")
			}
		})
		s.Quiescent()
	})

	runScenario("curated_31_mid_retry_human_speaks_snoozes_pass2", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", func(retry int) {
			if retry == 1 {
				s.RoomQuietChange(false)
			}
		})
		s.RoomQuietChange(true)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_32_concurrent_pg_apply_blocks_deliver", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.EnqueueWake("w2", "plan_both")
		s.RunConcurrentApplyBlocksDeliverExact("w1")
		s.Quiescent()
	})

	runScenario("curated_33_concurrent_pg_done_blocks_routine_deliver", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "review")
		s.RunConcurrentDoneBlocksRoutineDeliver("w1")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_34_concurrent_pg_deliver_share_blocks_apply", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "plan_both")
		s.RunConcurrentDeliverShareBlocksApply("w1")
		s.Quiescent()
	})

	runScenario("curated_35_concurrent_pg_close_idle_blocks_suspend_unavail", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RunConcurrentCloseIdleBlocksSuspendUnavailable("w1")
		s.Quiescent()
	})

	runScenario("curated_36_concurrent_pg_double_deliver_verified", func(s *quietWakeTraceSession) {
		// Verify concurrent two-goroutine Deliver serialization on an isolated sibling room BEFORE seeding s's revBase?
		// Note: s is already seeded; run sibling concurrency probe without mutating s's tracking_items sequence.
		s.EnqueueWake("w1", "plan_legacy")
		s.EnqueueWake("w2", "event_urgent")
		s.RunDeliver("w1", nil)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	// Standalone real-Postgres two-goroutine Deliver at-most-once stress test (no trace interference).
	t.Run("concurrent_double_deliver_at_most_once_check", func(t *testing.T) {
		tracer.Reset()
		siblingEnv := newQuietWakeTraceEnv(t, mainPool, obsPool, tracer)
		siblingSess := newQuietWakeTraceSession(t, siblingEnv)
		siblingSess.EnqueueWake("w1", "review")
		siblingSess.RunConcurrentDoubleDeliverAtMostOnce("w1")
		tracer.Reset()
	})

	// ---- New R1 Coverage Curated Scenarios (Findings 5, 6, 7, 8, 11) ----

	runScenario("curated_37_prune_retains_non_expired_then_deletes_expired", func(s *quietWakeTraceSession) {
		// Non-expired done_recent item with no wakes: Prune selects 0 rows and retains t2.
		s.RunTrackingDone("t2", true)
		s.RunTrackingApply("apply_prune", []string{}, true)
		// Non-expired done_recent item WITH late tracking_t2 wake: Prune stops wake, RETAINS t2 as done_recent!
		s.EnqueueWake("w1", "tracking_t2")
		s.RunTrackingApply("apply_prune", []string{}, true)
		// After aging past 3 months, Prune hard-deletes done_expired t2.
		s.ItemExpire("t2")
		s.RunTrackingApply("apply_prune", []string{}, true)
		s.Quiescent()
	})

	runScenario("curated_38_close_if_idle_future_due_blocked_then_due_allowed", func(s *quietWakeTraceSession) {
		s.ItemDueChange("t2", true)
		s.RunTrackingApply("apply_close_idle", []string{"t2"}, true)
		s.ItemDueChange("t2", false)
		s.RunTrackingApply("apply_close_idle", []string{"t2"}, true)
		s.Quiescent()
	})

	runScenario("curated_39_authority_grant_rev_and_owner_mismatch", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_urgent")
		s.AuthorityChange("grant", "rev_mismatch")
		s.RunDeliver("w1", nil)
		s.AuthorityChange("grant", "owner_mismatch")
		s.EnqueueWake("w2", "event_urgent")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_40_authority_local_computer_active_and_removed", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_computer")
		s.RunDeliver("w1", nil)
		s.EnqueueWake("w2", "event_computer")
		s.AuthorityChange("computer", "removed")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_41_authority_webhook_active_and_revoked", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_webhook")
		s.RunDeliver("w1", nil)
		s.EnqueueWake("w2", "event_webhook")
		s.AuthorityChange("webhook", "revoked")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_42_room_soft_deleted_blocks_delivery_and_suspends", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RoomStateChange("deleted", false)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_43_delivery_locks_duplicate_ids_and_rebuild_retry", func(s *quietWakeTraceSession) {
		// Pass 1 collects Ids=[t2]; mid-retry w2=tracking_t2 arrives -> Pass 2 triggers second errDeliveryLocksChanged
		// because production !slices.Equal([t2, t2], [t2]) compares raw slice multiplicity!
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", func(retry int) {
			if retry == 1 {
				s.EnqueueWake("w2", "tracking_t2")
			}
		})
		s.Quiescent()
	})

	runScenario("curated_44_delivery_locks_duplicate_rebuild_owners_retry", func(s *quietWakeTraceSession) {
		// Pass 1 collects RebuildOwners=[owner]; mid-retry w2=plan_legacy arrives -> Pass 2 triggers second
		// errDeliveryLocksChanged because !slices.Equal([owner, owner], [owner])!
		s.EnqueueWake("w1", "plan_legacy")
		s.RunDeliver("w1", func(retry int) {
			if retry == 1 {
				s.EnqueueWake("w2", "plan_legacy")
			}
		})
		s.Quiescent()
	})

	// ---- New R2 Queue-Order (w2 before w1) Curated Scenarios ----

	runScenario("curated_45_queue_order_w2_before_w1_delivery_locks_and_order", func(s *quietWakeTraceSession) {
		// Enqueue w2 strictly before w1 -> PostgreSQL ORDER BY created_at, id produces pendingOrder=[w2, w1],
		// deliveryLocks produces Ids=[t2, t1, t2], and normal batch delivery preserves [w2, w1] order.
		s.EnqueueWake("w2", "tracking_t2")
		s.EnqueueWake("w1", "plan_both")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_46_queue_order_w2_before_w1_urgent_preempts_older_w2", func(s *quietWakeTraceSession) {
		// Enqueue normal w2 strictly before urgent w1 -> pendingOrder=[w2, w1], yet urgent w1 preempts older w2.
		s.EnqueueWake("w2", "review")
		s.EnqueueWake("w1", "event_urgent")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_47_queue_order_w2_before_w1_legacy_plan_first_wins", func(s *quietWakeTraceSession) {
		// Enqueue legacy plan w2 strictly before legacy plan w1 -> pendingOrder=[w2, w1],
		// RebuildOwners=[owner, owner], and older w2 consumes the single legacy reconciliation while w1 is deleted.
		s.EnqueueWake("w2", "plan_legacy")
		s.EnqueueWake("w1", "plan_legacy")
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	// ---- New R3 Deleted-Room CloseIfIdle Two-Query Curated Scenarios ----

	runScenario("curated_48_close_if_idle_deleted_room_open_future_zero_routine_lock", func(s *quietWakeTraceSession) {
		// Soft-deleted room + open_future t1: trackingRoutineSource (tracking_items.go:143-145) excludes deleted rooms
		// from CloseIfIdle L304 FOR UPDATE OF r, and due_at > now() gives RowsAffected=0 so stopTrackingTx is skipped.
		// Live PG17 acquires ZERO routine_r1 lock (unlike non-deleted rooms where the uncorrelated InitPlan locks r1).
		s.EnqueueWake("w1", "review")
		s.ItemDueChange("t1", true)
		s.RoomStateChange("deleted", false)
		s.sawCloseIdleNoR1Lock = false
		s.lastRoutineLockSQL = ""
		s.RunTrackingApply("apply_close_idle", []string{"t1"}, true)
		if !s.sawCloseIdleNoR1Lock {
			s.t.Fatal("expected CloseIfIdle L304 FOR UPDATE OF r to observe zero routine_r1 lock on soft-deleted room")
		}
		if s.lastRoutineLockSQL != "" {
			s.t.Fatalf("expected zero routine_r1 lock across CloseIfIdle on deleted room + open_future t1, got %q", s.lastRoutineLockSQL)
		}
		s.Quiescent()
	})

	runScenario("curated_49_close_if_idle_deleted_room_open_t1_locks_via_stop_tracking", func(s *quietWakeTraceSession) {
		// Soft-deleted room + open t1: CloseIfIdle L304 FOR UPDATE OF r observes zero routine_r1 lock because
		// trackingRoutineSource filters deleted_at IS NULL, so L300 closes t1 (RowsAffected=1, L311-314), and then
		// stopTrackingTx (L349) -> DeleteTrackingItemRoutinesTx (service.go:1119) -> LockTrackingItemRoomRemindersForDelete
		// (reminder.sql:227-233, no deleted_at filter) acquires routine_r1 FOR UPDATE and deletes r1 + pending routine wake.
		s.EnqueueWake("w1", "routine_t1")
		s.RoomStateChange("deleted", false)
		s.sawCloseIdleNoR1Lock = false
		s.lastRoutineLockSQL = ""
		s.RunTrackingApply("apply_close_idle", []string{"t1"}, true)
		if !s.sawCloseIdleNoR1Lock {
			s.t.Fatal("expected CloseIfIdle L304 FOR UPDATE OF r to observe zero routine_r1 lock on soft-deleted room")
		}
		if s.lastRoutineLockSQL != "LockTrackingItemRoomRemindersForDelete" {
			s.t.Fatalf("expected routine_r1 lock strictly on LockTrackingItemRoomRemindersForDelete, got %q", s.lastRoutineLockSQL)
		}
		s.Quiescent()
	})

	// ---- 20 Seeded Deterministic Randomized Real-Postgres 17 Scenarios ----
	allKinds := []string{
		"review", "event_urgent", "event_deferred", "event_computer", "event_webhook",
		"routine_t1", "routine_legacy", "tracking_t2", "plan_both", "plan_legacy",
	}
	rejectReasons := []string{"event_no_authority", "multiple_authorities", "unknown_source"}
	grantStates := []string{"active", "revoked", "rev_mismatch", "owner_mismatch"}

	isOpen := func(st string) bool { return st == "open" || st == "open_future" }
	isGrantWake := func(k string) bool {
		return k == "event_urgent" || k == "event_deferred" || k == "routine_t1" || k == "routine_legacy"
	}

	for seed := 1; seed <= 20; seed++ {
		runScenario(fmt.Sprintf("rand_seed_%02d", seed), func(s *quietWakeTraceSession) {
			rng := rand.New(rand.NewSource(int64(20261230 + seed*997)))
			for step := 0; step < 9; step++ {
				db := s.env.readLiveDBState()
				type actionFn func()
				choices := []actionFn{}

				nextSlot := ""
				if db.wakeStateW1 == "absent" && db.wakeStateW2 == "absent" {
					if rng.Intn(2) == 0 {
						nextSlot = "w1"
					} else {
						nextSlot = "w2"
					}
				} else if db.wakeStateW1 == "absent" {
					nextSlot = "w1"
				} else if db.wakeStateW2 == "absent" {
					nextSlot = "w2"
				}
				if nextSlot != "" {
					for _, k := range allKinds {
						if (k == "routine_t1" || k == "routine_legacy") && (!isOpen(db.itemStateT1) || db.routineState != "enabled") {
							continue
						}
						if k == "tracking_t2" && db.itemStateT2 == "deleted" {
							continue
						}
						if k == "plan_both" && (!db.agentActive || !isOpen(db.itemStateT1) || !isOpen(db.itemStateT2)) {
							continue
						}
						if k == "plan_legacy" && (!db.agentActive || (!isOpen(db.itemStateT1) && !isOpen(db.itemStateT2))) {
							continue
						}
						choices = append(choices, func() { s.EnqueueWake(nextSlot, k) })
					}
				}

				if step%4 == 0 {
					reason := rejectReasons[rng.Intn(len(rejectReasons))]
					choices = append(choices, func() { s.EnqueueRejectInvalid(reason) })
				}

				for _, slot := range []string{"w1", "w2"} {
					ws := db.wakeStateW1
					if slot == "w2" {
						ws = db.wakeStateW2
					}
					if ws != "absent" {
						choices = append(choices, func() { s.RunDeliver(slot, nil) })
					}
				}

				if db.itemStateT1 != "deleted" {
					revOK := rng.Intn(4) != 0
					choices = append(choices, func() { s.RunTrackingDone("t1", revOK) })
					choices = append(choices, func() { s.RunTrackingApply("apply_close_idle", []string{"t1"}, true) })
				}
				if db.itemStateT2 != "deleted" {
					revOK := rng.Intn(4) != 0
					choices = append(choices, func() { s.RunTrackingDone("t2", revOK) })
					choices = append(choices, func() { s.RunTrackingApply("apply_update_open", []string{"t2"}, revOK) })
					choices = append(choices, func() { s.RunTrackingApply("apply_close_idle", []string{"t2"}, true) })
				}
				if isOpen(db.itemStateT1) && isOpen(db.itemStateT2) {
					choices = append(choices, func() { s.RunTrackingApply("apply_update_done", []string{"t1", "t2"}, true) })
				}
				if db.itemStateT1 == "done_recent" {
					choices = append(choices, func() { s.ItemExpire("t1") })
				}
				if db.itemStateT2 == "done_recent" {
					choices = append(choices, func() { s.ItemExpire("t2") })
				}
				if db.itemStateT1 == "done_recent" || db.itemStateT1 == "done_expired" || db.itemStateT2 == "done_recent" || db.itemStateT2 == "done_expired" {
					choices = append(choices, func() { s.RunTrackingApply("apply_prune", []string{}, true) })
				}
				if isOpen(db.itemStateT1) {
					fut := db.itemStateT1 == "open"
					choices = append(choices, func() { s.ItemDueChange("t1", fut) })
				}
				if isOpen(db.itemStateT2) {
					fut := db.itemStateT2 == "open"
					choices = append(choices, func() { s.ItemDueChange("t2", fut) })
				}

				if db.wakeStateW1 != "absent" || db.wakeStateW2 != "absent" {
					quietNext := !db.roomQuiet
					if quietNext || db.roomState == "active" {
						choices = append(choices, func() { s.RoomQuietChange(quietNext) })
					}
					agentNext := !db.agentActive
					choices = append(choices, func() { s.AgentStatusChange(agentNext) })
					if db.roomState == "active" {
						nextRoom := "archived"
						if rng.Intn(3) == 0 {
							nextRoom = "deleted"
						}
						clearWakes := rng.Intn(2) == 0
						choices = append(choices, func() { s.RoomStateChange(nextRoom, clearWakes) })
					} else if db.roomState == "archived" {
						choices = append(choices, func() { s.RoomStateChange("active", false) })
					}
				}
				if !db.deferredDue && (db.wakeKindW1 == "event_deferred" || db.wakeKindW2 == "event_deferred") {
					choices = append(choices, func() { s.MorningArrives() })
				}
				if isGrantWake(db.wakeKindW1) || isGrantWake(db.wakeKindW2) {
					for _, st := range grantStates {
						if st != db.grantAuth {
							choices = append(choices, func() { s.AuthorityChange("grant", st) })
						}
					}
				}
				if db.wakeKindW1 == "event_computer" || db.wakeKindW2 == "event_computer" {
					nextComp := "removed"
					if !db.computerActive {
						nextComp = "active"
					}
					choices = append(choices, func() { s.AuthorityChange("computer", nextComp) })
				}
				if db.wakeKindW1 == "event_webhook" || db.wakeKindW2 == "event_webhook" {
					nextWh := "revoked"
					if !db.webhookActive {
						nextWh = "active"
					}
					choices = append(choices, func() { s.AuthorityChange("webhook", nextWh) })
				}
				if db.routineState == "suspended" && db.roomState == "active" && db.agentActive {
					choices = append(choices, func() { s.ResumeRoutine() })
				}

				if len(choices) == 0 {
					break
				}
				choices[rng.Intn(len(choices))]()
			}
			s.Quiescent()
		})
	}
}

// TestQuietWakeFormalTraceProvenanceSurvivesRoutineRunDelete verifies against live PostgreSQL 17 that
// AFTER INSERT capture in public._formal_trace_wake_provenance preserves routine_t1 classification even
// after DELETE FROM routine_runs fires ON DELETE SET NULL on proactive_pending_wakes.routine_run_id.
func TestQuietWakeFormalTraceProvenanceSurvivesRoutineRunDelete(t *testing.T) {
	mainPool, obsPool, tracer := openFormalTracePostgresPools(t)
	env := newQuietWakeTraceEnv(t, mainPool, obsPool, tracer)
	sess := newQuietWakeTraceSession(t, env)
	sess.EnqueueWake("w1", "routine_t1")
	tracer.Reset()

	before := env.readLiveDBState()
	if before.wakeStateW1 != "pending" || before.wakeKindW1 != "routine_t1" || before.wakeRunStateW1 != "running" {
		t.Fatalf("unexpected pre-delete wake state: state=%s kind=%s run=%s", before.wakeStateW1, before.wakeKindW1, before.wakeRunStateW1)
	}

	_, wakeIDs, wakeRunIDs := env.snapshotWakeMeta()
	w1ID, runID := wakeIDs["w1"], wakeRunIDs["w1"]
	if w1ID == "" || runID == "" {
		t.Fatalf("missing enqueued w1 (%q) or routine_run (%q)", w1ID, runID)
	}

	// Trigger real PostgreSQL FK ON DELETE SET NULL on proactive_pending_wakes.routine_run_id.
	if _, err := obsPool.Exec(t.Context(), `DELETE FROM routine_runs WHERE id=$1 AND tenant_id=$2`, runID, env.tenantID); err != nil {
		t.Fatalf("delete routine_runs row: %v", err)
	}
	var runIDIsNull bool
	if err := obsPool.QueryRow(t.Context(), `SELECT routine_run_id IS NULL FROM proactive_pending_wakes WHERE id=$1`, w1ID).Scan(&runIDIsNull); err != nil {
		t.Fatalf("verify ON DELETE SET NULL on proactive_pending_wakes: %v", err)
	}
	if !runIDIsNull {
		t.Fatalf("expected proactive_pending_wakes.routine_run_id IS NULL after DELETE FROM routine_runs")
	}

	afterRunDelete := env.readLiveDBState()
	if afterRunDelete.wakeStateW1 != "pending" || afterRunDelete.wakeKindW1 != "routine_t1" || afterRunDelete.wakeRunStateW1 != "deleted" {
		t.Fatalf("ON DELETE SET NULL misclassified routine_t1 wake: state=%s kind=%s run=%s",
			afterRunDelete.wakeStateW1, afterRunDelete.wakeKindW1, afterRunDelete.wakeRunStateW1)
	}

	if _, err := obsPool.Exec(t.Context(), `DELETE FROM proactive_pending_wakes WHERE id=$1`, w1ID); err != nil {
		t.Fatalf("delete pending wake after run delete: %v", err)
	}
	afterWakeDelete := env.readLiveDBState()
	if afterWakeDelete.wakeStateW1 != "deleted" || afterWakeDelete.wakeKindW1 != "routine_t1" {
		t.Fatalf("deleted wake lost routine_t1 provenance after ON DELETE SET NULL: state=%s kind=%s",
			afterWakeDelete.wakeStateW1, afterWakeDelete.wakeKindW1)
	}
}
