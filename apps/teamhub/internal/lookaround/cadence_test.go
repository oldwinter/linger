package lookaround

import (
	"errors"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestUpdateConfigCadencePresetsIgnoreStaleIntervalAndSyncWeekdaysOnly(t *testing.T) {
	t.Parallel()

	// Friday 20:05 UTC so weekend vs Monday scheduling is directly observable.
	fridayEvening := time.Date(2026, 12, 4, 20, 5, 0, 0, time.UTC)
	saturdayMorning := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	mondayMorning := time.Date(2026, 12, 7, 8, 0, 0, 0, time.UTC)

	t.Run("switching weekdays_4h to daily clears weekdays_only and schedules weekend sweeps", func(t *testing.T) {
		t.Parallel()

		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:         "tenant_1",
			AgentActorID:     "agent_1",
			Enabled:          true,
			CadencePreset:    "weekdays_4h",
			IntervalHours:    4,
			WeekdaysOnly:     true,
			ActiveHoursStart: 8,
			ActiveHoursEnd:   20,
			Timezone:         "UTC",
		})
		svc := db.newService(nil, nil)
		svc.SetClock(func() time.Time { return fridayEvening })

		dailyPreset := httpapi.LookAroundCadencePresetDaily
		staleInterval := 4
		updated, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_1", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &dailyPreset,
			IntervalHours: &staleInterval,
		})
		if err != nil {
			t.Fatalf("UpdateConfig(daily): %v", err)
		}
		if updated.CadencePreset != httpapi.LookAroundCadencePresetDaily {
			t.Fatalf("cadence_preset = %q, want daily", updated.CadencePreset)
		}
		if updated.IntervalHours != 24 {
			t.Fatalf("interval_hours = %d, want 24 (stale interval must not override daily preset)", updated.IntervalHours)
		}
		if updated.WeekdaysOnly {
			t.Fatalf("weekdays_only = true, want false after switching to daily")
		}
		if updated.NextRunAt == nil || !updated.NextRunAt.Equal(saturdayMorning) {
			t.Fatalf("next_run_at = %v, want Saturday %s", updated.NextRunAt, saturdayMorning)
		}

		// Explicit weekdays_only: true on daily is honored.
		weekdaysTrue := true
		updatedWeekdaysDaily, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_1", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &dailyPreset,
			WeekdaysOnly:  &weekdaysTrue,
		})
		if err != nil {
			t.Fatalf("UpdateConfig(daily weekdays_only=true): %v", err)
		}
		if !updatedWeekdaysDaily.WeekdaysOnly {
			t.Fatalf("weekdays_only = false, want true when explicitly requested on daily")
		}
		if updatedWeekdaysDaily.NextRunAt == nil || !updatedWeekdaysDaily.NextRunAt.Equal(mondayMorning) {
			t.Fatalf("next_run_at = %v, want Monday %s", updatedWeekdaysDaily.NextRunAt, mondayMorning)
		}
	})

	t.Run("switching daily to weekdays_4h ignores stale interval_hours and enforces weekdays_only", func(t *testing.T) {
		t.Parallel()

		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:         "tenant_1",
			AgentActorID:     "agent_2",
			Enabled:          true,
			CadencePreset:    "daily",
			IntervalHours:    24,
			WeekdaysOnly:     false,
			ActiveHoursStart: 8,
			ActiveHoursEnd:   20,
			Timezone:         "UTC",
		})
		svc := db.newService(nil, nil)
		svc.SetClock(func() time.Time { return fridayEvening })

		weekdaysPreset := httpapi.LookAroundCadencePresetWeekdays4h
		staleInterval := 24
		staleWeekdaysOnly := false
		updated, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_2", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &weekdaysPreset,
			IntervalHours: &staleInterval,
			WeekdaysOnly:  &staleWeekdaysOnly,
		})
		if err != nil {
			t.Fatalf("UpdateConfig(weekdays_4h): %v", err)
		}
		if updated.CadencePreset != httpapi.LookAroundCadencePresetWeekdays4h {
			t.Fatalf("cadence_preset = %q, want weekdays_4h", updated.CadencePreset)
		}
		if updated.IntervalHours != DefaultIntervalHours {
			t.Fatalf("interval_hours = %d, want %d (stale 24h must not override weekdays_4h)", updated.IntervalHours, DefaultIntervalHours)
		}
		if !updated.WeekdaysOnly {
			t.Fatalf("weekdays_only = false, want true for weekdays_4h")
		}
		if updated.NextRunAt == nil || !updated.NextRunAt.Equal(mondayMorning) {
			t.Fatalf("next_run_at = %v, want Monday %s", updated.NextRunAt, mondayMorning)
		}
	})

	t.Run("switching weekdays_4h to custom_hours defaults weekdays_only to false and honors explicit overrides", func(t *testing.T) {
		t.Parallel()

		db := newFakeLookAroundStore()
		db.seedConfig(store.AgentLookAroundConfig{
			TenantID:         "tenant_1",
			AgentActorID:     "agent_3",
			Enabled:          true,
			CadencePreset:    "weekdays_4h",
			IntervalHours:    4,
			WeekdaysOnly:     true,
			ActiveHoursStart: 8,
			ActiveHoursEnd:   20,
			Timezone:         "UTC",
		})
		svc := db.newService(nil, nil)
		svc.SetClock(func() time.Time { return fridayEvening })

		customPreset := httpapi.LookAroundCadencePresetCustomHours
		intervalSix := 6
		updated, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_3", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &customPreset,
			IntervalHours: &intervalSix,
		})
		if err != nil {
			t.Fatalf("UpdateConfig(custom_hours default): %v", err)
		}
		if updated.CadencePreset != httpapi.LookAroundCadencePresetCustomHours || updated.IntervalHours != 6 || updated.WeekdaysOnly {
			t.Fatalf("unexpected custom_hours config: preset=%q interval=%d weekdays_only=%v", updated.CadencePreset, updated.IntervalHours, updated.WeekdaysOnly)
		}
		if updated.NextRunAt == nil || !updated.NextRunAt.Equal(saturdayMorning) {
			t.Fatalf("next_run_at = %v, want Saturday %s", updated.NextRunAt, saturdayMorning)
		}

		// Explicitly enabling weekdays_only on custom_hours sticks across subsequent partial custom_hours updates.
		weekdaysTrue := true
		updated, err = svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_3", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &customPreset,
			IntervalHours: &intervalSix,
			WeekdaysOnly:  &weekdaysTrue,
		})
		if err != nil {
			t.Fatalf("UpdateConfig(custom_hours weekdays_only=true): %v", err)
		}
		if !updated.WeekdaysOnly || updated.NextRunAt == nil || !updated.NextRunAt.Equal(mondayMorning) {
			t.Fatalf("expected weekdays_only=true and Monday next_run_at, got weekdays_only=%v next=%v", updated.WeekdaysOnly, updated.NextRunAt)
		}

		intervalEight := 8
		updated, err = svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_3", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &customPreset,
			IntervalHours: &intervalEight,
		})
		if err != nil {
			t.Fatalf("UpdateConfig(custom_hours partial interval): %v", err)
		}
		if updated.IntervalHours != 8 || !updated.WeekdaysOnly {
			t.Fatalf("expected interval=8 and preserved weekdays_only=true, got interval=%d weekdays_only=%v", updated.IntervalHours, updated.WeekdaysOnly)
		}

		// Out-of-range interval_hours still fails validation even on fixed presets.
		invalidInterval := 0
		weekdaysPreset := httpapi.LookAroundCadencePresetWeekdays4h
		if _, err := svc.UpdateConfig(t.Context(), "acc_1", "tenant_1", "agent_3", httpapi.AgentLookAroundConfigUpdateRequest{
			CadencePreset: &weekdaysPreset,
			IntervalHours: &invalidInterval,
		}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid interval_hours err = %v, want ErrInvalid", err)
		}
	})
}
