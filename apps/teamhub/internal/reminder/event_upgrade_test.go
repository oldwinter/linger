package reminder

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestQuietAndSourceContractDirective(t *testing.T) {
	t.Parallel()

	bothOn := quietAndSourceContractDirective(store.RoomReminder{
		ID:                      "routine_1",
		QuietWhenUnchanged:      true,
		FailLoudOnMissingSource: true,
	})
	if !strings.Contains(bothOn, "Quiet mode enabled") || !strings.Contains(bothOn, "skipped_quiet") {
		t.Fatalf("expected quiet mode contract in directive, got %q", bothOn)
	}
	if !strings.Contains(bothOn, "Missing-source guard enabled") || !strings.Contains(bothOn, "report-source-failure routine_1") {
		t.Fatalf("expected missing-source guard contract in directive, got %q", bothOn)
	}

	bothOff := quietAndSourceContractDirective(store.RoomReminder{
		ID:                      "routine_2",
		QuietWhenUnchanged:      false,
		FailLoudOnMissingSource: false,
	})
	if !strings.Contains(bothOff, "Quiet mode disabled") {
		t.Fatalf("expected quiet mode disabled directive, got %q", bothOff)
	}
	if strings.Contains(bothOff, "Missing-source guard enabled") {
		t.Fatalf("did not expect missing-source guard when disabled, got %q", bothOff)
	}
}

func TestFromRecordProjectsQuietAndRollbackFields(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 15, 8, 30, 0, 0, time.UTC)
	interval := 10
	rollbackJSON, err := json.Marshal(eventupgrade.RollbackRecord{
		PreviousCadence: eventupgrade.CadenceSnapshot{
			Kind:            "every_n_minutes",
			Timezone:        "Asia/Shanghai",
			IntervalMinutes: &interval,
		},
		UpgradedAt:  now,
		ReasonCode:  eventupgrade.ReasonGitHubPRPolling,
		SourceLabel: "GitHub",
	})
	if err != nil {
		t.Fatalf("marshal rollback: %v", err)
	}
	record := store.RoomReminder{
		ID:                          "routine_1",
		TenantID:                    "ten_1",
		RoomID:                      "room_1",
		CreatedByActorID:            "act_1",
		Name:                        "PR Monitor",
		Instruction:                 "Check oldwinter/linger#42",
		CadenceKind:                 pgtype.Text{String: "once_wait", Valid: true},
		Timezone:                    "Asia/Shanghai",
		WaitEventSource:             pgtype.Text{String: "github", Valid: true},
		WaitEventKey:                pgtype.Text{String: "oldwinter/linger#42", Valid: true},
		QuietWhenUnchanged:          true,
		FailLoudOnMissingSource:     true,
		LastQuietRunAt:              pgtype.Timestamptz{Time: now, Valid: true},
		EventUpgradeRollbackCadence: rollbackJSON,
		Enabled:                     true,
		Revision:                    3,
		CreatedAt:                   pgtype.Timestamptz{Time: now, Valid: true},
		UpdatedAt:                   pgtype.Timestamptz{Time: now, Valid: true},
	}

	model := FromRecord(record)
	if !model.QuietWhenUnchanged || !model.FailLoudOnMissingSource {
		t.Fatalf("expected quiet and fail-loud flags to project true: %+v", model)
	}
	if model.LastQuietRunAt == nil || !model.LastQuietRunAt.Equal(now) {
		t.Fatalf("expected LastQuietRunAt=%v, got %v", now, model.LastQuietRunAt)
	}
	if !model.EventUpgradeRollbackAvailable || model.EventUpgradePreviousCadence == nil {
		t.Fatalf("expected rollback metadata to project: %+v", model)
	}
	if model.EventUpgradePreviousCadence.Kind != "every_n_minutes" || model.EventUpgradePreviousCadence.IntervalMinutes == nil || *model.EventUpgradePreviousCadence.IntervalMinutes != 10 {
		t.Fatalf("unexpected previous cadence: %+v", model.EventUpgradePreviousCadence)
	}
}

func TestNormalizeWaitEventSourceAcceptsChannel(t *testing.T) {
	t.Parallel()

	got, err := normalizeWaitEventSource("channel", false)
	if err != nil || got != "channel" {
		t.Fatalf("normalizeWaitEventSource(channel) = (%q, %v), want (channel, nil)", got, err)
	}
}
