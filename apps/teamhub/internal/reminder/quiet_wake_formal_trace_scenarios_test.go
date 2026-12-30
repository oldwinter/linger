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
			env := newQuietWakeTraceEnv(t, mainPool, obsPool, tracer)
			sess := newQuietWakeTraceSession(t, env)
			fn(sess)
			sess.writeJSONL(filepath.Join(outDir, name+".jsonl"))
		})
	}

	// ---- 36 Curated Real-Postgres Scenarios ----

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
		s.AuthorityChange(false)
		s.RunDeliver("w1", nil)
		s.Quiescent()
	})

	runScenario("curated_08_deferred_revoked_at_morning_deleted", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "event_deferred")
		s.AuthorityChange(false)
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
		s.AuthorityChange(false)
		s.RunDeliver("w1", nil)
		s.AuthorityChange(true)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_12_routine_suspend_then_human_resume_retires_stale", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "routine_legacy")
		s.AuthorityChange(false)
		s.RunDeliver("w1", nil)
		s.AuthorityChange(true)
		s.ResumeRoutine()
		s.RunDeliver("w1", nil)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_13_archive_legacy_triggers_suspend_unavailable", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.EnqueueWake("w2", "routine_t1")
		s.RoomArchiveChange(true, false)
		s.RunDeliver("w1", nil)
		s.RoomArchiveChange(false, false)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	runScenario("curated_14_archive_cleanup_cancels_runs_no_reopen", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "routine_t1")
		s.RoomArchiveChange(true, true)
		s.RunDeliver("w1", nil)
		s.RoomArchiveChange(false, false)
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
		s.AuthorityChange(false)
		s.RunDeliver("w1", nil)
		s.RunTrackingApply("apply_close_idle", []string{"t1"}, true)
		s.Quiescent()
	})

	runScenario("curated_25_tracking_done_then_prune_cascades", func(s *quietWakeTraceSession) {
		s.EnqueueWake("w1", "tracking_t2")
		s.RunDeliver("w1", nil)
		s.RunTrackingDone("t2", true)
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
				s.RoomArchiveChange(true, false)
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
		// Verify concurrent two-goroutine Deliver serialization on an isolated sibling room first.
		siblingEnv := newQuietWakeTraceEnv(t, mainPool, obsPool, tracer)
		siblingSess := newQuietWakeTraceSession(t, siblingEnv)
		siblingSess.EnqueueWake("w1", "review")
		siblingSess.RunConcurrentDoubleDeliverAtMostOnce("w1")

		// Record a clean step-by-step live trace of double Deliver + urgent ordering.
		s.EnqueueWake("w1", "plan_legacy")
		s.EnqueueWake("w2", "event_urgent")
		s.RunDeliver("w1", nil)
		s.RunDeliver("w2", nil)
		s.Quiescent()
	})

	// ---- 20 Seeded Deterministic Randomized Real-Postgres Scenarios ----
	allKinds := []string{"review", "event_urgent", "event_deferred", "routine_t1", "routine_legacy", "tracking_t2", "plan_both", "plan_legacy"}
	rejectReasons := []string{"event_no_authority", "multiple_authorities", "unknown_source"}

	for seed := 1; seed <= 20; seed++ {
		runScenario(fmt.Sprintf("rand_seed_%02d", seed), func(s *quietWakeTraceSession) {
			rng := rand.New(rand.NewSource(int64(20261230 + seed*997)))
			for step := 0; step < 9; step++ {
				db := s.env.readLiveDBState()
				type actionFn func()
				choices := []actionFn{}

				// EnqueueWake
				nextSlot := ""
				if db.wakeStateW1 == "absent" {
					nextSlot = "w1"
				} else if db.wakeStateW2 == "absent" {
					nextSlot = "w2"
				}
				if nextSlot != "" {
					for _, k := range allKinds {
						if (k == "routine_t1" || k == "routine_legacy") && (db.itemStateT1 != "open" || db.routineState != "enabled") {
							continue
						}
						if k == "tracking_t2" && db.itemStateT2 == "deleted" {
							continue
						}
						if k == "plan_both" && (!db.agentActive || db.itemStateT1 != "open" || db.itemStateT2 != "open") {
							continue
						}
						if k == "plan_legacy" && (!db.agentActive || (db.itemStateT1 != "open" && db.itemStateT2 != "open")) {
							continue
						}
						choices = append(choices, func() { s.EnqueueWake(nextSlot, k) })
					}
				}

				if step%4 == 0 {
					reason := rejectReasons[rng.Intn(len(rejectReasons))]
					choices = append(choices, func() { s.EnqueueRejectInvalid(reason) })
				}

				// Deliver
				for _, slot := range []string{"w1", "w2"} {
					ws := db.wakeStateW1
					if slot == "w2" {
						ws = db.wakeStateW2
					}
					if ws != "absent" {
						choices = append(choices, func() { s.RunDeliver(slot, nil) })
					}
				}

				// Tracking Apply & Done
				if db.itemStateT1 != "deleted" {
					revOK := rng.Intn(4) != 0
					choices = append(choices, func() { s.RunTrackingDone("t1", revOK) })
					choices = append(choices, func() { s.RunTrackingApply("apply_close_idle", []string{"t1"}, true) })
				}
				if db.itemStateT2 != "deleted" {
					revOK := rng.Intn(4) != 0
					choices = append(choices, func() { s.RunTrackingDone("t2", revOK) })
					choices = append(choices, func() { s.RunTrackingApply("apply_update_open", []string{"t2"}, revOK) })
				}
				if db.itemStateT1 == "open" && db.itemStateT2 == "open" {
					choices = append(choices, func() { s.RunTrackingApply("apply_update_done", []string{"t1", "t2"}, true) })
				}
				if db.itemStateT1 == "done" || db.itemStateT2 == "done" {
					choices = append(choices, func() { s.RunTrackingApply("apply_prune", []string{}, true) })
				}

				// Env changes matching exact QuietWakeDelivery.tla guards
				if db.wakeStateW1 != "absent" {
					quietNext := !db.roomQuiet
					choices = append(choices, func() { s.RoomQuietChange(quietNext) })
					agentNext := !db.agentActive
					choices = append(choices, func() { s.AgentStatusChange(agentNext) })
					if !db.roomArchived {
						clearWakes := rng.Intn(2) == 0
						choices = append(choices, func() { s.RoomArchiveChange(true, clearWakes) })
					} else {
						choices = append(choices, func() { s.RoomArchiveChange(false, false) })
					}
				}
				if !db.deferredDue && (db.wakeKindW1 == "event_deferred" || db.wakeKindW2 == "event_deferred") {
					choices = append(choices, func() { s.MorningArrives() })
				}
				hasAuthWake := db.wakeKindW1 == "event_urgent" || db.wakeKindW1 == "event_deferred" ||
					db.wakeKindW1 == "routine_t1" || db.wakeKindW1 == "routine_legacy" ||
					db.wakeKindW2 == "event_urgent" || db.wakeKindW2 == "event_deferred" ||
					db.wakeKindW2 == "routine_t1" || db.wakeKindW2 == "routine_legacy"
				if hasAuthWake {
					authNext := !db.grantActive
					choices = append(choices, func() { s.AuthorityChange(authNext) })
				}
				if db.routineState == "suspended" && !db.roomArchived && db.agentActive {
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
