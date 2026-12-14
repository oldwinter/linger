package store

import (
	"reflect"
	"strings"
	"testing"
)

func TestHideMeetingRequiresOwnerActorAndUsesPerHumanTable(t *testing.T) {
	t.Parallel()

	paramType := reflect.TypeOf(HideMeetingParams{})
	gotFields := make([]string, 0, paramType.NumField())
	for i := 0; i < paramType.NumField(); i++ {
		gotFields = append(gotFields, paramType.Field(i).Name)
	}
	wantFields := []string{"CaptureSessionID", "TenantID", "OwnerActorID"}
	if !reflect.DeepEqual(gotFields, wantFields) {
		t.Fatalf("HideMeetingParams fields = %v, want %v", gotFields, wantFields)
	}
	if strings.Contains(hideMeeting, "UPDATE capture_sessions SET hidden_at") {
		t.Fatal("HideMeeting must not globally mutate capture_sessions.hidden_at")
	}
	for _, required := range []string{
		"INSERT INTO public.hidden_meetings",
		"capture.created_by_actor_id",
		"FROM public.room_members",
	} {
		if !strings.Contains(hideMeeting, required) {
			t.Errorf("HideMeeting SQL missing %q", required)
		}
	}
}

func TestRestartResumeSQLGuardsWildcardHintsAndProjectionOrder(t *testing.T) {
	t.Parallel()

	// #1238: Shutdown hint queries must never treat blank computer_id as a wildcard.
	for name, sqlText := range map[string]string{
		"GetActiveRestartResumeShutdownHintForRun": getActiveRestartResumeShutdownHintForRun,
		"GetLatestActiveManualQuitHintForTenant":   getLatestActiveManualQuitHintForTenant,
	} {
		if strings.Contains(sqlText, "computer_id = ''") {
			t.Errorf("%s still contains blank computer_id wildcard predicate", name)
		}
		if !strings.Contains(sqlText, "computer_id <> ''") {
			t.Errorf("%s missing non-empty computer_id guard", name)
		}
	}
	if !strings.Contains(insertRestartResumeShutdownHint, "FROM local_computers") ||
		!strings.Contains(insertRestartResumeShutdownHint, "owner_actor_id") {
		t.Error("InsertRestartResumeShutdownHint must enforce local_computers owner_actor_id ownership")
	}

	// #1240: Failed run's own as_source interrupted_cause must precede ancestor as_resumed,
	// and recovery_max_attempts must floor at GREATEST(attempt_number, max_auto_attempts).
	for name, sqlText := range map[string]string{
		"ListRestartRecoveryProjectionsByRunIDs": listRestartRecoveryProjectionsByRunIDs,
		"GetRestartRecoveryProjectionForRun":     getRestartRecoveryProjectionForRun,
	} {
		sourceIdx := strings.Index(sqlText, "NULLIF(as_source.interrupted_cause, '')")
		resumedIdx := strings.Index(sqlText, "NULLIF(as_resumed.interrupted_cause, '')")
		if sourceIdx < 0 || resumedIdx < 0 || sourceIdx > resumedIdx {
			t.Errorf("%s must prioritize as_source.interrupted_cause before as_resumed.interrupted_cause (source=%d resumed=%d)", name, sourceIdx, resumedIdx)
		}
		if !strings.Contains(sqlText, "GREATEST(as_resumed.attempt_number, COALESCE(resumed_settings.max_auto_attempts, 2))") {
			t.Errorf("%s must floor recovery_max_attempts with GREATEST(as_resumed.attempt_number, ...)", name)
		}
	}
}
