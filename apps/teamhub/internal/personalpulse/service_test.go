package personalpulse

import (
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestComputeGoalProgressAndEvidenceDigest(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	if got := computeGoalProgress(nil); got != 0 {
		t.Fatalf("empty checkpoints progress=%d want 0", got)
	}

	cps, err := normalizeCheckpointInputs([]GoalCheckpointInput{
		{Title: "Ship migration", Kind: "work_item", Verified: true, EvidenceNote: "00959 applied"},
		{Title: "Verify live UI", Kind: "local_evidence", Verified: false},
	}, now)
	if err != nil {
		t.Fatalf("normalizeCheckpointInputs: %v", err)
	}
	if len(cps) != 2 {
		t.Fatalf("len(cps)=%d want 2", len(cps))
	}
	if !strings.HasPrefix(cps[0].EvidenceDigest, "sha256:") {
		t.Fatalf("expected sha256 digest prefix, got %q", cps[0].EvidenceDigest)
	}
	if cps[1].EvidenceDigest != "" {
		t.Fatalf("unverified checkpoint must not carry digest, got %q", cps[1].EvidenceDigest)
	}
	if got := computeGoalProgress(cps); got != 50 {
		t.Fatalf("progress=%d want 50", got)
	}

	d1 := computeEvidenceDigest("goal_1", "cp_1", "Title", "Note", "wi_1")
	d2 := computeEvidenceDigest("goal_1", "cp_1", "Title", "Note", "wi_1")
	d3 := computeEvidenceDigest("goal_1", "cp_1", "Title", "Different", "wi_1")
	if d1 != d2 || d1 == d3 {
		t.Fatalf("digest determinism check failed: d1=%s d2=%s d3=%s", d1, d2, d3)
	}
}

func TestCleanTagsAndEvidenceScrubSecretsAndPaths(t *testing.T) {
	t.Parallel()

	tags := cleanTags([]string{"  Local ", "local", "WIKI", "", "weekly"})
	if len(tags) != 3 || tags[0] != "local" || tags[1] != "wiki" || tags[2] != "weekly" {
		t.Fatalf("unexpected tags=%v", tags)
	}

	ev := cleanEvidence([]EvidenceItem{
		{Label: "Checked /Users/alice/secret.env and sk-proj-1234567890abcdef", Kind: "local_pattern", Ref: "ref_1"},
	})
	if len(ev) != 1 {
		t.Fatalf("expected 1 evidence item, got %d", len(ev))
	}
	if strings.Contains(ev[0].Label, "sk-proj-") || strings.Contains(ev[0].Label, "/Users/alice") {
		t.Fatalf("expected secret and path to be permanently scrubbed, got %q", ev[0].Label)
	}
}

func TestBuildFocusPrioritiesOrdersUrgentGoalsFirst(t *testing.T) {
	t.Parallel()

	goals := []Goal{
		{ID: "goal_on_track", Title: "Routine Wiki", Status: "active", Health: "on_track", Cadence: "weekly", ProgressPercent: 60},
		{ID: "goal_waiting", Title: "Approve Release", Status: "active", Health: "waiting_on_you", Cadence: "daily", ContractLocked: true, ContractRevision: 3, ProgressPercent: 33},
		{ID: "goal_done", Title: "Finished Goal", Status: "achieved", Health: "achieved", ProgressPercent: 100},
	}
	workItems := []store.ListRecentOwnerWorkItemsForPulseRow{
		{ID: "wi_1", Title: "Audit migrations", State: "in_progress", Priority: "high"},
	}
	ideas := []Idea{
		{ID: "idea_1", Title: "Automate weekly notes", Status: "fresh", WhyNow: "Repeated twice"},
	}

	focus := buildFocusPriorities("ten_1", goals, workItems, ideas)
	if len(focus) != 3 {
		t.Fatalf("len(focus)=%d want 3", len(focus))
	}
	if focus[0].Title != "Approve Release" || focus[0].Rank != 1 {
		t.Fatalf("expected waiting_on_you goal first, got %+v", focus[0])
	}
	if focus[1].Title != "Routine Wiki" || focus[1].Rank != 2 {
		t.Fatalf("expected second active goal next, got %+v", focus[1])
	}
	if focus[2].Kind != "work_item" || focus[2].Title != "Audit migrations" {
		t.Fatalf("expected open work item third, got %+v", focus[2])
	}
}

func TestEditionSlotsAndFeedbackRules(t *testing.T) {
	t.Parallel()

	if got := editionSlotForTime(time.Date(2026, 12, 9, 8, 0, 0, 0, time.UTC)); got != "morning" {
		t.Fatalf("08:00 slot=%s want morning", got)
	}
	if got := editionSlotForTime(time.Date(2026, 12, 9, 13, 0, 0, 0, time.UTC)); got != "midday" {
		t.Fatalf("13:00 slot=%s want midday", got)
	}
	if got := editionSlotForTime(time.Date(2026, 12, 9, 19, 0, 0, 0, time.UTC)); got != "evening" {
		t.Fatalf("19:00 slot=%s want evening", got)
	}
	if got := editionSlotForTime(time.Date(2026, 12, 9, 23, 30, 0, 0, time.UTC)); got != "late" {
		t.Fatalf("23:30 slot=%s want late", got)
	}

	if got := buildRuleTextFromFeedback("Vendor invoices", "tell_sooner"); got != "Vendor invoices -> Tell now" {
		t.Fatalf("unexpected tell_sooner rule=%q", got)
	}
	if got := buildRuleTextFromFeedback("Package updates", "stay_silent"); got != "Package updates -> Stay silent" {
		t.Fatalf("unexpected stay_silent rule=%q", got)
	}
	if got := buildRuleTextFromFeedback("Meeting shifts", "follow_up_later"); got != "Meeting shifts -> Follow up later" {
		t.Fatalf("unexpected follow_up_later rule=%q", got)
	}
}

func TestStarterBlueprintsHaveUniqueSourceKeys(t *testing.T) {
	t.Parallel()

	blueprints := localFirstStarterBlueprints()
	if len(blueprints) < 3 {
		t.Fatalf("expected at least 3 starter blueprints, got %d", len(blueprints))
	}
	seen := map[string]bool{}
	for _, bp := range blueprints {
		if bp.SourceKey == "" || bp.Title == "" {
			t.Fatalf("blueprint missing source_key or title: %+v", bp)
		}
		if seen[bp.SourceKey] {
			t.Fatalf("duplicate blueprint source_key: %s", bp.SourceKey)
		}
		seen[bp.SourceKey] = true
	}
}
