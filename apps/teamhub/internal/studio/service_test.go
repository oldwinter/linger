package studio

import (
	"encoding/json"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teammd"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBuildSnapshotStatePriorityOrdering(t *testing.T) {
	now := time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC)
	resetAt := now.Add(45 * time.Minute)
	recentLookAround := now.Add(-20 * time.Second)
	recentDone := now.Add(-8 * time.Second)

	agent := AgentProfile{
		ActorID:     "actor_a",
		DisplayName: "Atlas",
		AvatarKey:   "figure:fox:356B70",
		Role:        "Platform Engineer",
	}

	// Build a maximally crowded signal set for the same agent, then peel off
	// signals one priority tier at a time.
	base := func() SnapshotInput {
		f1 := now.Add(-1 * time.Minute)
		f2 := now.Add(-2 * time.Minute)
		f3 := now.Add(-3 * time.Minute)
		oldOK := now.Add(-10 * time.Minute)
		return SnapshotInput{
			Now:    now,
			Agents: []AgentProfile{agent},
			NeedsYou: []NeedsYouSignal{
				{
					AgentActorID:  "actor_a",
					DecisionID:    "dec_1",
					RoomID:        "room_1",
					WorkItemID:    "wi_1",
					ActivityLabel: "Approve deploy for /Users/alice/secret/app",
					OccurredAt:    now.Add(-5 * time.Second),
				},
			},
			Runs: []RunSignal{
				{RunID: "run_active", AgentActorID: "actor_a", RoomID: "room_work", WorkItemID: "wi_work", Status: "running", VisibilityTitle: "Editing /Users/alice/repo/main.go", CreatedAt: now.Add(-30 * time.Second), UpdatedAt: now.Add(-2 * time.Second)},
				{RunID: "run_f1", AgentActorID: "actor_a", RoomID: "room_err", Status: "failed", ErrorMessage: "tool timeout", FinishedAt: &f1, CreatedAt: f1, UpdatedAt: f1},
				{RunID: "run_f2", AgentActorID: "actor_a", RoomID: "room_err", Status: "failed", ErrorMessage: "tool timeout", FinishedAt: &f2, CreatedAt: f2, UpdatedAt: f2},
				{RunID: "run_f3", AgentActorID: "actor_a", RoomID: "room_err", Status: "failed", ErrorMessage: "tool timeout", FinishedAt: &f3, CreatedAt: f3, UpdatedAt: f3},
				{RunID: "run_old_ok", AgentActorID: "actor_a", RoomID: "room_ok", Status: "succeeded", FinishedAt: &oldOK, CreatedAt: oldOK, UpdatedAt: oldOK},
			},
			QuotaWaits: []QuotaWaitSignal{
				{AgentActorID: "actor_a", RoomID: "room_q", WorkItemID: "wi_q", ResetAt: &resetAt, Reason: "Claude quota resets at " + resetAt.Format(time.RFC3339), OccurredAt: now.Add(-1 * time.Minute)},
			},
			LookAround: []LookAroundSignal{
				{AgentActorID: "actor_a", LastStatus: "succeeded", LastRunAt: &recentLookAround, UpdatedAt: recentLookAround},
			},
			WorkItems: []WorkItemSignal{
				{ID: "wi_done", Title: "Ship metrics patch", State: "resolved", AssigneeActorIDs: []string{"actor_a"}, UpdatedAt: recentDone},
			},
		}
	}

	// 1. needs_you wins above everything else; error_streak is still reported.
	in := base()
	snap := BuildSnapshot(in)
	got := snap.Agents[0]
	if got.State != httpapi.StudioAgentStateNeedsYou {
		t.Fatalf("priority 1 state=%q want needs_you", got.State)
	}
	if got.DecisionId == nil || *got.DecisionId != "dec_1" {
		t.Fatalf("decision_id=%v want dec_1", got.DecisionId)
	}
	if got.RoomId == nil || *got.RoomId != "room_1" {
		t.Fatalf("room_id=%v want room_1", got.RoomId)
	}
	if got.WorkItemId == nil || *got.WorkItemId != "wi_1" {
		t.Fatalf("work_item_id=%v want wi_1", got.WorkItemId)
	}
	if got.ErrorStreak != 3 {
		t.Fatalf("error_streak=%d want 3", got.ErrorStreak)
	}
	if got.ActivityLabel == nil || strings.Contains(*got.ActivityLabel, "/Users/") {
		t.Fatalf("activity_label leaked path or was empty: %v", got.ActivityLabel)
	}

	// 2. Remove needs_you -> error wins with error_streak == 3.
	in.NeedsYou = nil
	snap = BuildSnapshot(in)
	got = snap.Agents[0]
	if got.State != httpapi.StudioAgentStateError || got.ErrorStreak != 3 {
		t.Fatalf("priority 2 state=%q error_streak=%d want error/3", got.State, got.ErrorStreak)
	}

	// 3. Remove failed runs -> waiting_quota wins and switches studio_lighting to night_quota_wait.
	in.Runs = []RunSignal{in.Runs[0]} // keep active running turn
	snap = BuildSnapshot(in)
	got = snap.Agents[0]
	if got.State != httpapi.StudioAgentStateWaitingQuota {
		t.Fatalf("priority 3 state=%q want waiting_quota", got.State)
	}
	if got.QuotaResetAt == nil || !got.QuotaResetAt.Equal(resetAt) {
		t.Fatalf("agent quota_reset_at=%v want %v", got.QuotaResetAt, resetAt)
	}
	if snap.StudioLighting != httpapi.StudioLightingNightQuotaWait {
		t.Fatalf("studio_lighting=%q want night_quota_wait", snap.StudioLighting)
	}
	if snap.QuotaResetAt == nil || !snap.QuotaResetAt.Equal(resetAt) {
		t.Fatalf("snapshot quota_reset_at=%v want %v", snap.QuotaResetAt, resetAt)
	}

	// 4. Remove quota waits -> look_around wins over working.
	in.QuotaWaits = nil
	snap = BuildSnapshot(in)
	got = snap.Agents[0]
	if got.State != httpapi.StudioAgentStateLookAround {
		t.Fatalf("priority 4 state=%q want look_around", got.State)
	}
	if snap.StudioLighting != httpapi.StudioLightingDay || snap.QuotaResetAt != nil {
		t.Fatalf("studio_lighting=%q quota_reset_at=%v want day/nil", snap.StudioLighting, snap.QuotaResetAt)
	}

	// 5. Remove look_around -> working wins over done; path is sanitized.
	in.LookAround = nil
	snap = BuildSnapshot(in)
	got = snap.Agents[0]
	if got.State != httpapi.StudioAgentStateWorking {
		t.Fatalf("priority 5 state=%q want working", got.State)
	}
	if got.RoomId == nil || *got.RoomId != "room_work" || got.WorkItemId == nil || *got.WorkItemId != "wi_work" {
		t.Fatalf("working room_id=%v work_item_id=%v want room_work/wi_work", got.RoomId, got.WorkItemId)
	}
	if got.ActivityLabel == nil || strings.Contains(*got.ActivityLabel, "/Users/") {
		t.Fatalf("working activity_label leaked path: %v", got.ActivityLabel)
	}

	// 6. Remove active run -> done wins within 15s TTL.
	in.Runs = nil
	snap = BuildSnapshot(in)
	got = snap.Agents[0]
	if got.State != httpapi.StudioAgentStateDone {
		t.Fatalf("priority 6 state=%q want done", got.State)
	}
	if got.WorkItemId == nil || *got.WorkItemId != "wi_done" {
		t.Fatalf("done work_item_id=%v want wi_done", got.WorkItemId)
	}

	// 7. Remove recent completion -> idle.
	in.WorkItems = nil
	snap = BuildSnapshot(in)
	got = snap.Agents[0]
	if got.State != httpapi.StudioAgentStateIdle {
		t.Fatalf("priority 7 state=%q want idle", got.State)
	}
}

func TestBuildSnapshotDoneTTLDecaysToIdleAfter15Seconds(t *testing.T) {
	baseTime := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	completedAt := baseTime

	cases := []struct {
		name      string
		elapsed   time.Duration
		wantState httpapi.StudioAgentState
	}{
		{name: "within 14s stays done", elapsed: 14 * time.Second, wantState: httpapi.StudioAgentStateDone},
		{name: "exactly 15s stays done", elapsed: 15 * time.Second, wantState: httpapi.StudioAgentStateDone},
		{name: "16s decays to idle", elapsed: 16 * time.Second, wantState: httpapi.StudioAgentStateIdle},
	}

	for _, tc := range cases {
		t.Run("workitem_"+tc.name, func(t *testing.T) {
			snap := BuildSnapshot(SnapshotInput{
				Now: baseTime.Add(tc.elapsed),
				Agents: []AgentProfile{
					{ActorID: "actor_1", DisplayName: "Scout"},
				},
				WorkItems: []WorkItemSignal{
					{
						ID:               "wi_1",
						Title:            "Close sprint checklist",
						State:            "resolved",
						AssigneeActorIDs: []string{"actor_1"},
						UpdatedAt:        completedAt,
					},
				},
			})
			if snap.Agents[0].State != tc.wantState {
				t.Fatalf("state=%q want %q", snap.Agents[0].State, tc.wantState)
			}
		})

		t.Run("run_"+tc.name, func(t *testing.T) {
			finished := completedAt
			snap := BuildSnapshot(SnapshotInput{
				Now: baseTime.Add(tc.elapsed),
				Agents: []AgentProfile{
					{ActorID: "actor_1", DisplayName: "Scout"},
				},
				Runs: []RunSignal{
					{
						RunID:        "run_1",
						AgentActorID: "actor_1",
						Status:       "succeeded",
						FinishedAt:   &finished,
						CreatedAt:    completedAt.Add(-20 * time.Second),
						UpdatedAt:    finished,
					},
				},
			})
			if snap.Agents[0].State != tc.wantState {
				t.Fatalf("state=%q want %q", snap.Agents[0].State, tc.wantState)
			}
		})
	}
}

func TestBuildSnapshotStudioLightingPicksEarliestQuotaResetAndRateLimitedRunIsNotError(t *testing.T) {
	now := time.Date(2026, 12, 5, 3, 0, 0, 0, time.UTC)
	resetEarlier := now.Add(20 * time.Minute)
	resetLater := now.Add(90 * time.Minute)
	failAt := now.Add(-2 * time.Minute)

	snap := BuildSnapshot(SnapshotInput{
		Now: now,
		Agents: []AgentProfile{
			{ActorID: "actor_1", DisplayName: "Coder"},
			{ActorID: "actor_2", DisplayName: "Reviewer"},
			{ActorID: "actor_3", DisplayName: "Planner"},
		},
		WorkItems: []WorkItemSignal{
			{
				ID:               "wi_quota",
				Title:            "Overnight refactor",
				State:            "waiting",
				WakeSource:       taskexecution.QuotaWakeSource,
				WaitReason:       taskexecution.FormatQuotaWaitReason("claude", resetLater),
				AssigneeActorIDs: []string{"actor_1"},
				UpdatedAt:        now.Add(-5 * time.Minute),
			},
		},
		Runs: []RunSignal{
			{
				RunID:            "run_rl",
				AgentActorID:     "actor_2",
				Status:           "failed",
				QuotaRateLimited: true,
				ErrorMessage:     "Individual quota reached. Resets at " + resetEarlier.Format(time.RFC3339),
				FinishedAt:       &failAt,
				CreatedAt:        failAt,
				UpdatedAt:        failAt,
			},
		},
	})

	if snap.StudioLighting != httpapi.StudioLightingNightQuotaWait {
		t.Fatalf("studio_lighting=%q want night_quota_wait", snap.StudioLighting)
	}
	if snap.QuotaResetAt == nil || !snap.QuotaResetAt.Equal(resetEarlier) {
		t.Fatalf("snapshot quota_reset_at=%v want %v", snap.QuotaResetAt, resetEarlier)
	}
	if snap.Agents[0].State != httpapi.StudioAgentStateWaitingQuota || snap.Agents[0].QuotaResetAt == nil || !snap.Agents[0].QuotaResetAt.Equal(resetLater) {
		t.Fatalf("agent 0=%+v want waiting_quota at %v", snap.Agents[0], resetLater)
	}
	if snap.Agents[1].State != httpapi.StudioAgentStateWaitingQuota || snap.Agents[1].ErrorStreak != 0 {
		t.Fatalf("agent 1=%+v want waiting_quota with error_streak=0", snap.Agents[1])
	}
	if snap.Agents[2].State != httpapi.StudioAgentStateIdle {
		t.Fatalf("agent 2=%+v want idle", snap.Agents[2])
	}
}

func TestBuildSnapshotCompactingAndAvatarKeyFallback(t *testing.T) {
	now := time.Date(2026, 12, 5, 11, 0, 0, 0, time.UTC)
	snap := BuildSnapshot(SnapshotInput{
		Now: now,
		Agents: []AgentProfile{
			{ActorID: "actor_compact_ctx", DisplayName: "Compactor"},
			{ActorID: "actor_compact_run", DisplayName: "RunCompactor", AvatarKey: "figure:owl:123456"},
			{ActorID: "actor_stale_compact", DisplayName: "Stale"},
		},
		Compactions: []CompactionSignal{
			{AgentActorID: "actor_compact_ctx", NoticePending: true, OccurredAt: now.Add(-10 * time.Second)},
			{AgentActorID: "actor_stale_compact", NoticePending: true, OccurredAt: now.Add(-30 * time.Second)},
		},
		Runs: []RunSignal{
			{RunID: "run_c", AgentActorID: "actor_compact_run", Status: "running", CompactionCount: 1, CreatedAt: now.Add(-20 * time.Second), UpdatedAt: now.Add(-2 * time.Second)},
		},
	})

	if !snap.Agents[0].Compacting {
		t.Fatalf("actor_compact_ctx compacting=false want true")
	}
	if !snap.Agents[1].Compacting {
		t.Fatalf("actor_compact_run compacting=false want true")
	}
	if snap.Agents[2].Compacting {
		t.Fatalf("actor_stale_compact compacting=true want false after 15s TTL")
	}
	if !strings.HasPrefix(snap.Agents[0].AvatarKey, "figure:") {
		t.Fatalf("fallback avatar_key=%q want curated figure:<name>:<RRGGBB>", snap.Agents[0].AvatarKey)
	}
	if snap.Agents[0].AvatarKey != ResolveAvatarKey("", "actor_compact_ctx") {
		t.Fatalf("fallback avatar_key is not deterministic")
	}
	if snap.Agents[1].AvatarKey != "figure:owl:123456" {
		t.Fatalf("explicit avatar_key=%q want figure:owl:123456", snap.Agents[1].AvatarKey)
	}
}

func TestExtractTeamMdEdgesAndRecentHandoffCap(t *testing.T) {
	now := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	rawTeamMd := `---
collaborate_pattern: fan-out-and-synthesize
---

## Task Goal
Ship PR-03A cleanly.

## Orchestrator
- Lead
  - ID: actor_lead
  - Role: Tech Lead

## Team Member
- Builder
  - ID: actor_builder
  - Role: Backend Engineer
  - Receive from: Lead
  - Report to: Reviewer
- Reviewer
  - ID: actor_reviewer
  - Role: Quality Reviewer
  - Receive from: Builder
  - Report to: Lead
- HiddenBot
  - ID: actor_hidden
  - Role: Invisible Specialist
  - Report to: Lead
`
	doc, issues := teammd.Parse(rawTeamMd)
	if len(issues) != 0 {
		t.Fatalf("unexpected team.md parse issues: %+v", issues)
	}

	visibleAgents := map[string]struct{}{
		"actor_lead":     {},
		"actor_builder":  {},
		"actor_reviewer": {},
	}
	updatedAt := now.Add(-1 * time.Hour)
	edges := ExtractTeamMdEdges("room_team", doc, visibleAgents, &updatedAt)

	wantPairs := map[string]bool{
		"actor_lead->actor_builder":     false,
		"actor_builder->actor_reviewer": false,
		"actor_reviewer->actor_lead":    false,
	}
	for _, edge := range edges {
		if edge.Kind != httpapi.LiveStudioHandoffEdgeKindProtocol || edge.RoomId != "room_team" {
			t.Fatalf("unexpected edge metadata: %+v", edge)
		}
		if edge.FromActorId == "actor_hidden" || edge.ToActorId == "actor_hidden" {
			t.Fatalf("hidden agent leaked into edges: %+v", edge)
		}
		pair := edge.FromActorId + "->" + edge.ToActorId
		if _, ok := wantPairs[pair]; ok {
			wantPairs[pair] = true
		}
	}
	for pair, seen := range wantPairs {
		if !seen {
			t.Fatalf("missing expected team.md edge %s in %+v", pair, edges)
		}
	}

	// Verify recent handoffs (within 10m) are included ahead of protocol edges,
	// older handoffs (>10m) are excluded, and total edges are capped at 12.
	agents := make([]AgentProfile, 0, 15)
	handoffs := make([]HandoffSignal, 0, 16)
	for i := 0; i < 15; i++ {
		agents = append(agents, AgentProfile{ActorID: fmt.Sprintf("actor_%d", i), DisplayName: fmt.Sprintf("Bot %d", i)})
	}
	for i := 0; i < 14; i++ {
		handoffs = append(handoffs, HandoffSignal{
			FromActorID: fmt.Sprintf("actor_%d", i),
			ToActorID:   fmt.Sprintf("actor_%d", i+1),
			RoomID:      "room_team",
			Label:       "Handoff task",
			OccurredAt:  now.Add(-time.Duration(i+1) * 30 * time.Second),
		})
	}
	// Stale handoff beyond 10m window must be skipped.
	handoffs = append(handoffs, HandoffSignal{
		FromActorID: "actor_14",
		ToActorID:   "actor_0",
		RoomID:      "room_team",
		Label:       "Too old",
		OccurredAt:  now.Add(-15 * time.Minute),
	})

	snap := BuildSnapshot(SnapshotInput{
		Now:            now,
		Agents:         agents,
		RecentHandoffs: handoffs,
	})
	if len(snap.HandoffEdges) != MaxHandoffEdges {
		t.Fatalf("len(handoff_edges)=%d want cap %d", len(snap.HandoffEdges), MaxHandoffEdges)
	}
	for _, edge := range snap.HandoffEdges {
		if edge.Kind != httpapi.LiveStudioHandoffEdgeKindRecentHandoff {
			t.Fatalf("expected recent_handoff edge, got %+v", edge)
		}
		if edge.FromActorId == "actor_14" && edge.ToActorId == "actor_0" {
			t.Fatalf("stale >10m handoff should not be included")
		}
	}
}

func TestNeedsYouSignalsFromInboxExcludesPureQuotaReset(t *testing.T) {
	now := time.Date(2026, 12, 5, 13, 0, 0, 0, time.UTC)
	cardJSON, _ := json.Marshal(httpapi.DecisionRequestedMessageCard{
		Title:     "Approve PR merge",
		Requester: httpapi.MessageCardActorRef{Id: "actor_1", DisplayName: "Merger"},
	})
	quotaWake := taskexecution.QuotaWakeSource
	quotaReason := "Claude quota resets at 2026-12-05T14:00:00Z"
	humanReason := "Need API key selection"
	originRoom := "room_visible"
	hiddenRoom := "room_other_human_dm"

	inbox := needsyouinbox.Inbox{
		Decisions: []needsyouinbox.DecisionItem{
			{
				DecisionID: "dec_1",
				RoomID:     "room_visible",
				CreatedAt:  now,
				CardJSON:   cardJSON,
			},
		},
		WaitingWorkItems: []needsyouinbox.WorkItemEntry{
			{
				WorkItem: workitem.Item{
					ID:           "wi_quota_only",
					Title:        "Quota paused job",
					State:        "waiting",
					WakeSource:   &quotaWake,
					WaitReason:   &quotaReason,
					OriginRoomID: &originRoom,
					Assignees:    []workitem.Assignment{{Actor: workitem.Actor{ID: "actor_2", Kind: "agent"}}},
					UpdatedAt:    now,
				},
			},
			{
				WorkItem: workitem.Item{
					ID:           "wi_human_wait",
					Title:        "Configure provider",
					State:        "waiting",
					WaitReason:   &humanReason,
					OriginRoomID: &hiddenRoom,
					Assignees:    []workitem.Assignment{{Actor: workitem.Actor{ID: "actor_3", Kind: "agent"}}},
					UpdatedAt:    now,
				},
				NeedsApproval: true,
			},
		},
		HerdrTerminals: []needsyouinbox.HerdrTerminalItem{
			{
				ID:          "term_1",
				RoomID:      &originRoom,
				Cwd:         "/Users/alice/private-repo",
				Title:       "Codex worker",
				BlockReason: "Waiting for shell approval",
				UpdatedAt:   now,
			},
		},
	}

	signals := NeedsYouSignalsFromInbox(
		inbox,
		map[string]struct{}{"actor_1": {}, "actor_2": {}, "actor_3": {}, "actor_4": {}},
		map[string]struct{}{"room_visible": {}},
		map[string]string{"room_visible": "actor_4"},
		nil,
	)

	seenAgents := make(map[string]NeedsYouSignal)
	for _, sig := range signals {
		seenAgents[sig.AgentActorID] = sig
	}
	if _, ok := seenAgents["actor_1"]; !ok {
		t.Fatalf("expected decision needs_you signal for actor_1")
	}
	if _, leaked := seenAgents["actor_2"]; leaked {
		t.Fatalf("pure quota_reset work item must not produce needs_you signal for actor_2")
	}
	sig3, ok := seenAgents["actor_3"]
	if !ok {
		t.Fatalf("expected approval-waiting work item signal for actor_3")
	}
	if sig3.RoomID != "" {
		t.Fatalf("hidden room_id leaked into actor_3 signal: %q", sig3.RoomID)
	}
	if _, ok := seenAgents["actor_4"]; !ok {
		t.Fatalf("expected blocked terminal signal mapped via direct room for actor_4")
	}
}

func TestBuildTimelapseRedactionZeroOmissionAndMergedActiveDuration(t *testing.T) {
	windowEnd := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	windowStart := windowEnd.Add(-12 * time.Hour)

	agents := []AgentProfile{
		{ActorID: "actor_a", DisplayName: "Atlas", AvatarKey: "figure:fox:356B70"},
		{ActorID: "actor_b", DisplayName: "Nova"},
	}

	// Overlapping runs across agents:
	// Run 1: [01:00, 01:30] (30m)
	// Run 2: [01:15, 01:45] (overlaps 15m -> merged 45m = 2700s)
	// Run 3: [windowStart - 20m, windowStart + 10m] (clamped to 10m = 600s)
	// Total merged active duration = 3300s!
	r1Start := windowStart.Add(5 * time.Hour)
	r1End := r1Start.Add(30 * time.Minute)
	r2Start := r1Start.Add(15 * time.Minute)
	r2End := r1Start.Add(45 * time.Minute)
	r3Start := windowStart.Add(-20 * time.Minute)
	r3End := windowStart.Add(10 * time.Minute)

	baseInput := TimelapseInput{
		WindowStart: windowStart,
		WindowEnd:   windowEnd,
		Now:         windowEnd,
		Redact:      true,
		Agents:      agents,
		WorkItems: []WorkItemSignal{
			{
				ID:               "wi_pr",
				Title:            "Fix AcmeCorp billing in /Users/alice/acme-secret with sk-live1234567890abcdef",
				State:            "resolved",
				AssigneeActorIDs: []string{"actor_a"},
				ExternalLinks:    []workitem.ExternalLink{{Kind: "pr", Label: "PR #42", Status: "merged"}},
				UpdatedAt:        windowStart.Add(6 * time.Hour),
			},
			{
				ID:               "wi_quota",
				Title:            "Nightly AcmeCorp sync",
				State:            "waiting",
				WakeSource:       taskexecution.QuotaWakeSource,
				WaitReason:       "Claude quota resets at 2026-12-05T07:00:00Z",
				AssigneeActorIDs: []string{"actor_b"},
				UpdatedAt:        windowStart.Add(7 * time.Hour),
			},
		},
		Activities: []WorkItemActivitySignal{
			{
				ID:            "act_handoff",
				WorkItemID:    "wi_pr",
				WorkItemTitle: "Fix AcmeCorp billing in /Users/alice/acme-secret",
				Kind:          "assignment_added",
				ActorID:       "actor_a",
				TargetActorID: "actor_b",
				OccurredAt:    windowStart.Add(5*time.Hour + 20*time.Minute),
			},
			{
				ID:            "act_done",
				WorkItemID:    "wi_pr",
				WorkItemTitle: "Fix AcmeCorp billing in /Users/alice/acme-secret",
				Kind:          "state_transitioned",
				ActorID:       "actor_a",
				FromState:     "in_progress",
				ToState:       "resolved",
				OccurredAt:    windowStart.Add(6 * time.Hour),
			},
		},
		JournalEntries: []JournalEntrySignal{
			// Same work_item_id as act_done -> must deduplicate completed_work_items and done event!
			{
				ID:           "amj_dup",
				AgentActorID: "actor_a",
				WorkItemID:   "wi_pr",
				EntryLine:    "- 2026-12-05 [workitem #1] Fix AcmeCorp billing (resolved) · PR #42",
				OccurredAt:   windowStart.Add(6 * time.Hour),
			},
			// Distinct resolved WorkItem from journal only.
			{
				ID:           "amj_2",
				AgentActorID: "actor_b",
				WorkItemID:   "wi_journal_only",
				EntryLine:    "- 2026-12-05 [workitem #2] Draft Q4 board memo (resolved)",
				OccurredAt:   windowStart.Add(8 * time.Hour),
			},
		},
		Runs: []RunSignal{
			{RunID: "run_1", AgentActorID: "actor_a", WorkItemID: "wi_pr", Status: "succeeded", VisibilityTitle: "AcmeCorp work", StartedAt: &r1Start, FinishedAt: &r1End, CreatedAt: r1Start, UpdatedAt: r1End},
			{RunID: "run_2", AgentActorID: "actor_b", Status: "failed", ErrorMessage: "Build error at /Users/alice/acme-secret/main.go", StartedAt: &r2Start, FinishedAt: &r2End, CreatedAt: r2Start, UpdatedAt: r2End},
			{RunID: "run_3", AgentActorID: "actor_a", Status: "succeeded", CompactionCount: 1, StartedAt: &r3Start, FinishedAt: &r3End, CreatedAt: r3Start, UpdatedAt: r3End},
		},
		LookAroundEvents: []LookAroundEventSignal{
			{ID: "sweep_1", AgentActorID: "actor_b", Title: "Client AcmeCorp inbox escalation", OccurredAt: windowStart.Add(9 * time.Hour)},
		},
		LocalSavingsUSD: 0,
	}

	// 1. Default redact=true hides all private repo/client names and paths in BOTH label and redacted_label.
	redactedResp := BuildTimelapse(baseInput)
	if !redactedResp.Redacted {
		t.Fatalf("redacted=false want true")
	}
	if redactedResp.Summary.ActiveDurationSec != 3300 {
		t.Fatalf("active_duration_sec=%d want 3300 (merged intervals)", redactedResp.Summary.ActiveDurationSec)
	}
	if redactedResp.Summary.CompletedWorkItems != 2 {
		t.Fatalf("completed_work_items=%d want 2 (deduped wi_pr + wi_journal_only)", redactedResp.Summary.CompletedWorkItems)
	}
	if redactedResp.Summary.MergedPrs != 1 {
		t.Fatalf("merged_prs=%d want 1", redactedResp.Summary.MergedPrs)
	}
	if redactedResp.Summary.LookAroundSweeps != 1 {
		t.Fatalf("look_around_sweeps=%d want 1", redactedResp.Summary.LookAroundSweeps)
	}
	if redactedResp.Summary.QuotaWaits != 1 {
		t.Fatalf("quota_waits=%d want 1", redactedResp.Summary.QuotaWaits)
	}
	if redactedResp.Summary.LocalSavingsUsd != nil {
		t.Fatalf("local_savings_usd=%v want nil when <= 0", *redactedResp.Summary.LocalSavingsUsd)
	}

	rawJSON, err := json.Marshal(redactedResp)
	if err != nil {
		t.Fatalf("marshal timelapse: %v", err)
	}
	jsonText := string(rawJSON)
	if strings.Contains(jsonText, "local_savings_usd") {
		t.Fatalf("local_savings_usd must be omitted from JSON when <= 0: %s", jsonText)
	}
	for _, forbidden := range []string{"AcmeCorp", "/Users/", "sk-live", "board memo"} {
		if strings.Contains(jsonText, forbidden) {
			t.Fatalf("redacted timelapse leaked %q in JSON: %s", forbidden, jsonText)
		}
	}

	// Verify chronological ascending order and label == redacted_label under redact=true.
	for i, ev := range redactedResp.Events {
		if ev.Label != ev.RedactedLabel {
			t.Fatalf("event %d under redact=true has label=%q != redacted_label=%q", i, ev.Label, ev.RedactedLabel)
		}
		if i > 0 && ev.OccurredAt.Before(redactedResp.Events[i-1].OccurredAt) {
			t.Fatalf("events not sorted ascending at index %d", i)
		}
	}

	// 2. redact=false reveals sanitized titles in label while STILL stripping paths/secrets
	// and keeping redacted_label strictly privacy-safe.
	unredactedInput := baseInput
	unredactedInput.Redact = false
	unredactedInput.LocalSavingsUSD = 4.756
	unredactedResp := BuildTimelapse(unredactedInput)
	if unredactedResp.Redacted {
		t.Fatalf("redacted=true want false")
	}
	if unredactedResp.Summary.LocalSavingsUsd == nil || math.Abs(float64(*unredactedResp.Summary.LocalSavingsUsd)-4.76) > 0.01 {
		t.Fatalf("local_savings_usd=%v want ~4.76", unredactedResp.Summary.LocalSavingsUsd)
	}
	foundUnredactedTitle := false
	for _, ev := range unredactedResp.Events {
		if strings.Contains(ev.Label, "/Users/") || strings.Contains(ev.Label, "sk-live") {
			t.Fatalf("unredacted label leaked raw path or token: %q", ev.Label)
		}
		if strings.Contains(ev.RedactedLabel, "AcmeCorp") || strings.Contains(ev.RedactedLabel, "/Users/") {
			t.Fatalf("redacted_label leaked private content under redact=false: %q", ev.RedactedLabel)
		}
		if strings.Contains(ev.Label, "AcmeCorp") {
			foundUnredactedTitle = true
		}
	}
	if !foundUnredactedTitle {
		t.Fatalf("expected redact=false to include sanitized non-redacted WorkItem title in label")
	}

	// 3. Negative / NaN / Inf savings are strictly omitted.
	for _, badSavings := range []float64{-1.5, 0, math.NaN(), math.Inf(1)} {
		in := baseInput
		in.LocalSavingsUSD = badSavings
		resp := BuildTimelapse(in)
		if resp.Summary.LocalSavingsUsd != nil {
			t.Fatalf("local_savings_usd for %v = %v want nil", badSavings, *resp.Summary.LocalSavingsUsd)
		}
	}
}

func TestBuildTimelapseDownsamplesLargeEventStreamToCap(t *testing.T) {
	windowEnd := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	windowStart := windowEnd.Add(-12 * time.Hour)

	activities := make([]WorkItemActivitySignal, 0, 180)
	for i := 0; i < 180; i++ {
		activities = append(activities, WorkItemActivitySignal{
			ID:            fmt.Sprintf("act_%03d", i),
			WorkItemID:    fmt.Sprintf("wi_%03d", i),
			WorkItemTitle: fmt.Sprintf("Task %d", i),
			Kind:          "state_transitioned",
			ActorID:       "actor_a",
			FromState:     "in_progress",
			ToState:       "resolved",
			OccurredAt:    windowStart.Add(time.Duration(i+1) * 3 * time.Minute),
		})
	}

	resp := BuildTimelapse(TimelapseInput{
		WindowStart: windowStart,
		WindowEnd:   windowEnd,
		Now:         windowEnd,
		Redact:      true,
		Agents:      []AgentProfile{{ActorID: "actor_a", DisplayName: "Atlas"}},
		Activities:  activities,
	})
	if len(resp.Events) != MaxTimelapseEvents {
		t.Fatalf("len(events)=%d want cap %d", len(resp.Events), MaxTimelapseEvents)
	}
	// Summary still reflects all 180 completed items prior to display downsampling.
	if resp.Summary.CompletedWorkItems != 180 {
		t.Fatalf("completed_work_items=%d want 180", resp.Summary.CompletedWorkItems)
	}
	if !resp.Events[0].OccurredAt.Equal(activities[0].OccurredAt) {
		t.Fatalf("downsampling must preserve first event")
	}
	if !resp.Events[len(resp.Events)-1].OccurredAt.Equal(activities[len(activities)-1].OccurredAt) {
		t.Fatalf("downsampling must preserve last event")
	}
}

func TestSanitizeTextRedactsCredentialURLsHomePathsJWTsPEMAndBidi(t *testing.T) {
	raw := "Push\u202e to https://alice:s3cr3t@git.example.com/org/repo using ~/.lingerx/credential.json " +
		"jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature_value_xyz " +
		"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtokenbody\n-----END RSA PRIVATE KEY----- " +
		"and lone -----BEGIN OPENSSH PRIVATE KEY----- ok\u2066"
	got := SanitizeText(raw, 400)

	for _, forbidden := range []string{
		"alice:s3cr3t",
		"git.example.com",
		"~/.lingerx",
		"credential.json",
		"eyJhbGci",
		"signature_value_xyz",
		"BEGIN RSA PRIVATE KEY",
		"MIIEowIBAAKCAQEA",
		"BEGIN OPENSSH PRIVATE KEY",
		"\u202e",
		"\u2066",
	} {
		if strings.Contains(got, forbidden) {
			t.Fatalf("SanitizeText leaked %q in %q", forbidden, got)
		}
	}
	if !strings.Contains(got, "[path]") || !strings.Contains(got, "[redacted]") {
		t.Fatalf("expected [path] and [redacted] placeholders in %q", got)
	}
}

func TestMonthKeysInRangeSpansMonthAndYearBoundaries(t *testing.T) {
	// Window crossing Dec 31 -> Jan 1 with +/-24h timezone safety buffer.
	start := time.Date(2026, 12, 31, 20, 0, 0, 0, time.UTC)
	end := time.Date(2027, 1, 1, 8, 0, 0, 0, time.UTC)
	keys := monthKeysInRange(start, end)
	if len(keys) != 2 || keys[0] != "2026-12" || keys[1] != "2027-01" {
		t.Fatalf("monthKeysInRange cross-year=%v want [2026-12 2027-01]", keys)
	}

	// Mid-month window returns single month key.
	midStart := time.Date(2026, 6, 10, 0, 0, 0, 0, time.UTC)
	midEnd := time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC)
	midKeys := monthKeysInRange(midStart, midEnd)
	if len(midKeys) != 1 || midKeys[0] != "2026-06" {
		t.Fatalf("monthKeysInRange mid-month=%v want [2026-06]", midKeys)
	}
}

func TestBuildSnapshotClearsStaleQuotaCanceledTasksAndResolvedErrors(t *testing.T) {
	now := time.Date(2026, 12, 10, 2, 30, 0, 0, time.UTC)
	futureReset := now.Add(48 * time.Hour)
	oldQuotaAt := now.Add(-6 * time.Hour)
	newerOKAt := now.Add(-10 * time.Minute)
	recentFailAt := now.Add(-5 * time.Minute)
	resolvedAt := now.Add(-1 * time.Minute)

	snap := BuildSnapshot(SnapshotInput{
		Now: now,
		Agents: []AgentProfile{
			{ActorID: "actor_zombie_quota", DisplayName: "ZombieQuota"},
			{ActorID: "actor_recovered_quota", DisplayName: "RecoveredQuota"},
			{ActorID: "actor_working_quota", DisplayName: "WorkingQuota"},
			{ActorID: "actor_canceled_task", DisplayName: "CanceledTask"},
			{ActorID: "actor_resolved_err", DisplayName: "ResolvedErr"},
			{ActorID: "actor_unmanaged_wip", DisplayName: "UnmanagedWIP"},
		},
		WorkItems: []WorkItemSignal{
			{
				ID:                  "wi_zombie",
				Title:               "Stopped while waiting",
				State:               "waiting",
				TaskExecutionStatus: "canceled",
				WakeSource:          taskexecution.QuotaWakeSource,
				WaitReason:          taskexecution.FormatQuotaWaitReason("antigravity", futureReset),
				AssigneeActorIDs:    []string{"actor_zombie_quota"},
				UpdatedAt:           oldQuotaAt,
			},
			{
				ID:                      "wi_recovered",
				Title:                   "Old quota pause superseded by healthy runs",
				State:                   "waiting",
				TaskExecutionStatus:     "idle",
				TaskExecutionReasonCode: taskexecution.QuotaStopReasonCode,
				WakeSource:              taskexecution.QuotaWakeSource,
				WaitReason:              taskexecution.FormatQuotaWaitReason("antigravity", futureReset),
				AssigneeActorIDs:        []string{"actor_recovered_quota"},
				UpdatedAt:               oldQuotaAt,
			},
			{
				ID:                      "wi_working_old_quota",
				Title:                   "Old quota pause while running another task",
				State:                   "waiting",
				TaskExecutionStatus:     "idle",
				TaskExecutionReasonCode: taskexecution.QuotaStopReasonCode,
				WakeSource:              taskexecution.QuotaWakeSource,
				WaitReason:              taskexecution.FormatQuotaWaitReason("antigravity", futureReset),
				AssigneeActorIDs:        []string{"actor_working_quota"},
				UpdatedAt:               oldQuotaAt,
			},
			{
				ID:                  "wi_canceled",
				Title:               "Canceled managed task",
				State:               "in_progress",
				TaskExecutionStatus: "canceled",
				AssigneeActorIDs:    []string{"actor_canceled_task"},
				UpdatedAt:           oldQuotaAt,
			},
			{
				ID:                  "wi_resolved",
				Title:               "Resolved after earlier offline failure",
				State:               "resolved",
				TaskExecutionStatus: "failed",
				AssigneeActorIDs:    []string{"actor_resolved_err"},
				UpdatedAt:           resolvedAt,
			},
			{
				ID:               "wi_issue_wip",
				Title:            "Unmanaged in-progress issue",
				State:            "in_progress",
				AssigneeActorIDs: []string{"actor_unmanaged_wip"},
				UpdatedAt:        now.Add(-2 * time.Minute),
			},
		},
		Runs: []RunSignal{
			{
				RunID:        "run_ok_after_quota",
				AgentActorID: "actor_recovered_quota",
				Status:       "succeeded",
				FinishedAt:   &newerOKAt,
				CreatedAt:    newerOKAt.Add(-time.Minute),
				UpdatedAt:    newerOKAt,
			},
			{
				RunID:           "run_active_now",
				AgentActorID:    "actor_working_quota",
				WorkItemID:      "wi_active_new",
				Status:          "running",
				VisibilityTitle: "Active Cycle #19 fix",
				CreatedAt:       now.Add(-2 * time.Minute),
				UpdatedAt:       now.Add(-5 * time.Second),
			},
			{
				RunID:        "run_failed_on_resolved",
				AgentActorID: "actor_resolved_err",
				WorkItemID:   "wi_resolved",
				Status:       "failed",
				ErrorMessage: "Local Computer is offline",
				FinishedAt:   &recentFailAt,
				CreatedAt:    recentFailAt.Add(-time.Minute),
				UpdatedAt:    recentFailAt,
			},
		},
	})

	if snap.StudioLighting != httpapi.StudioLightingDay || snap.QuotaResetAt != nil {
		t.Fatalf("studio lighting=%q quota_reset_at=%v want day/nil", snap.StudioLighting, snap.QuotaResetAt)
	}

	gotByID := make(map[string]httpapi.LiveStudioAgentEntry, len(snap.Agents))
	for _, a := range snap.Agents {
		gotByID[a.ActorId] = a
	}

	wantStates := map[string]httpapi.StudioAgentState{
		"actor_zombie_quota":    httpapi.StudioAgentStateIdle,
		"actor_recovered_quota": httpapi.StudioAgentStateIdle,
		"actor_working_quota":   httpapi.StudioAgentStateWorking,
		"actor_canceled_task":   httpapi.StudioAgentStateIdle,
		"actor_resolved_err":    httpapi.StudioAgentStateIdle,
		"actor_unmanaged_wip":   httpapi.StudioAgentStateWorking,
	}
	for actorID, want := range wantStates {
		got := gotByID[actorID]
		if got.State != want {
			t.Fatalf("agent %s state=%q want %q (entry=%+v)", actorID, got.State, want, got)
		}
	}
	if gotByID["actor_resolved_err"].ErrorStreak != 0 {
		t.Fatalf("resolved work item failure leaked error_streak=%d", gotByID["actor_resolved_err"].ErrorStreak)
	}
}
