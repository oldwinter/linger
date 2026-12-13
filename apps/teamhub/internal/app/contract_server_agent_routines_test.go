package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// An update carries only the fields the caller sent, and a mention is absent,
// replaced or cleared by the raw body rather than by a decoded empty string.
func TestAgentRoutineUpdateInputCarriesOnlyProvidedFields(t *testing.T) {
	text := func(value string) *string { return &value }
	enabled := false
	request := teamhubagentapi.AgentUpdateRoutineRequest{
		ExpectedRevision: 7, Name: text("Nightly"), Instruction: text("Summarize."), Enabled: &enabled,
	}
	input, err := agentRoutineUpdateInput(request, "actor_room_agent", []byte(`{"expected_revision":7}`))
	if err != nil {
		t.Fatal(err)
	}
	if input.ExpectedRevision != 7 || input.Name == nil || *input.Name != "Nightly" ||
		input.Instruction == nil || *input.Instruction != "Summarize." ||
		input.Enabled == nil || *input.Enabled {
		t.Fatalf("input=%+v", input)
	}
	if input.Cadence != nil || input.MentionActorID != nil {
		t.Fatalf("unset fields were filled: %+v", input)
	}

	clock, timezone := "09:00", "Asia/Shanghai"
	request.Schedule = &teamhubagentapi.AgentRoutineSchedule{
		Kind: teamhubagentapi.AgentRoutineScheduleKind("daily"), Time: &clock, Timezone: &timezone,
	}
	input, err = agentRoutineUpdateInput(request, "actor_room_agent", []byte(`{"expected_revision":7}`))
	if err != nil {
		t.Fatal(err)
	}
	cadence := input.Cadence
	if cadence == nil || cadence.Kind != "daily" || cadence.Timezone != "Asia/Shanghai" ||
		cadence.Hour == nil || *cadence.Hour != 9 || cadence.Minute == nil || *cadence.Minute != 0 {
		t.Fatalf("cadence=%+v", cadence)
	}

	for _, tc := range []struct {
		name    string
		raw     string
		want    *string
		dropped bool
	}{
		{"absent", `{"expected_revision":7}`, nil, true},
		{"self", `{"expected_revision":7,"mention_actor_id":"self"}`, text("actor_room_agent"), false},
		{"actor", `{"expected_revision":7,"mention_actor_id":"actor_peer"}`, text("actor_peer"), false},
		{"cleared", `{"expected_revision":7,"mention_actor_id":null}`, nil, false},
	} {
		t.Run("mention "+tc.name, func(t *testing.T) {
			input, err := agentRoutineUpdateInput(request, "actor_room_agent", []byte(tc.raw))
			if err != nil {
				t.Fatal(err)
			}
			if tc.dropped {
				if input.MentionActorID != nil {
					t.Fatalf("mention was touched: %v", *input.MentionActorID)
				}
				return
			}
			if input.MentionActorID == nil {
				t.Fatal("mention was not sent")
			}
			got := *input.MentionActorID
			if (got == nil) != (tc.want == nil) || (got != nil && *got != *tc.want) {
				t.Fatalf("mention=%v want=%v", got, tc.want)
			}
		})
	}
}

func TestAgentRoutineUpdateRejectsAnInvalidSchedule(t *testing.T) {
	clock := "9:00"
	request := teamhubagentapi.AgentUpdateRoutineRequest{
		ExpectedRevision: 1, Schedule: &teamhubagentapi.AgentRoutineSchedule{Kind: "daily", Time: &clock},
	}
	if _, err := agentRoutineUpdateInput(request, "actor_room_agent", nil); !errors.Is(err, reminder.ErrInvalid) {
		t.Fatalf("err=%v want ErrInvalid", err)
	}
}

func TestAgentRoutineUpdateReportsRevisionConflict(t *testing.T) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/routines/updates", nil)
	c.Set("request_id", "routine-update-test")
	(&App{}).writeAgentRoutineError(c, reminder.ErrConflict)
	if recorder.Code != http.StatusConflict {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body)
	}
	var envelope teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Error.Code != teamhubagentapi.AgentApiErrorCodeVersionConflict {
		t.Fatalf("code=%q want=%q", envelope.Error.Code, teamhubagentapi.AgentApiErrorCodeVersionConflict)
	}
}

func TestWriteAgentRoutineErrorReturns403ForForbiddenAndTaskContext(t *testing.T) {
	t.Parallel()

	for name, err := range map[string]error{
		"reminder_forbidden": reminder.ErrForbidden,
		"task_context":       agentauth.ErrTaskContextForbidden,
		"external_non_owner": agentauth.ErrExternalNonOwnerForbidden,
		"read_only_sweep":    agentauth.ErrReadOnlySweepForbidden,
	} {
		t.Run(name, func(t *testing.T) {
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			c.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/routines/watch-pr", nil)
			c.Set("request_id", "routine-auth-test")
			(&App{}).writeAgentRoutineError(c, err)
			if recorder.Code != http.StatusForbidden {
				t.Fatalf("status=%d want 403 body=%s", recorder.Code, recorder.Body)
			}
		})
	}
}

func TestCrossAgentRoutineTargetSelection(t *testing.T) {
	t.Parallel()

	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{AgentActorID: "actor_self"},
	}
	str := func(s string) *string { return &s }
	if target, ok := crossAgentRoutineTarget(auth, nil); ok || target != "" {
		t.Fatalf("nil target = (%q, %v), want ('', false)", target, ok)
	}
	if target, ok := crossAgentRoutineTarget(auth, str("self")); ok || target != "" {
		t.Fatalf("self target = (%q, %v), want ('', false)", target, ok)
	}
	if target, ok := crossAgentRoutineTarget(auth, str("actor_self")); ok || target != "" {
		t.Fatalf("own actor target = (%q, %v), want ('', false)", target, ok)
	}
	if target, ok := crossAgentRoutineTarget(auth, str("actor_specialist")); !ok || target != "actor_specialist" {
		t.Fatalf("specialist target = (%q, %v), want (actor_specialist, true)", target, ok)
	}
}

func TestAgentRoutineModelIncludesCreatedByActorID(t *testing.T) {
	t.Parallel()

	model := agentRoutineModel(reminder.Reminder{
		ID:               "routine_1",
		RoomID:           "room_1",
		CreatedByActorID: "actor_creator",
		Name:             "Standup",
		Instruction:      "Post status",
		Enabled:          true,
		Revision:         3,
		Cadence:          reminder.Cadence{Kind: "daily", Timezone: "UTC"},
	})
	if model.CreatedByActorId == nil || *model.CreatedByActorId != "actor_creator" {
		t.Fatalf("created_by_actor_id=%v want actor_creator", model.CreatedByActorId)
	}
}

func TestBuildAgentRoutineTriggerOptionsCoversAllSourcesAndRedactsWebhooks(t *testing.T) {
	t.Parallel()

	resp := buildAgentRoutineTriggerOptions(
		"room_1",
		map[string]bool{"gmail": true, "slack": true},
		[]reminder.Reminder{
			{ID: "r1", Enabled: true, Listener: &reminder.Listener{App: "gmail"}},
			{ID: "r2", Enabled: false, Listener: &reminder.Listener{App: "slack"}},
		},
		[]teamhubagentapi.AgentRoutineWebhookSummary{
			{Id: "wh_0123456789abcdef0123456789abcdef", Name: "GitHub Hook", Adapter: teamhubagentapi.WebhookAdapterGitHub, Enabled: true},
		},
	)
	if resp.RoomId != "room_1" {
		t.Fatalf("room_id=%q", resp.RoomId)
	}
	if len(resp.Cadences) != 7 {
		t.Fatalf("expected 7 cadences, got %d", len(resp.Cadences))
	}
	if resp.Limits.MinIntervalMinutes != 10 || resp.Limits.OnceWaitDefaultTtlSeconds != int(reminder.DefaultOnceWaitTTL.Seconds()) {
		t.Fatalf("unexpected limits: %+v", resp.Limits)
	}
	if len(resp.AppListeners) != 6 {
		t.Fatalf("expected 6 app listeners, got %d", len(resp.AppListeners))
	}
	if !resp.AppListeners[0].Connected || !resp.AppListeners[0].ListenerEnabled || resp.AppListeners[0].ActiveListenerCount != 1 {
		t.Fatalf("unexpected gmail listener state: %+v", resp.AppListeners[0])
	}
	if len(resp.OnceWaitSources) != 4 {
		t.Fatalf("expected 4 once_wait sources, got %d", len(resp.OnceWaitSources))
	}
	if len(resp.OnceWaitSources[0].EventKinds) != 10 || !resp.OnceWaitSources[0].WatchPrSupported {
		t.Fatalf("expected 10 watch-pr github event kinds, got %+v", resp.OnceWaitSources[0])
	}
	if len(resp.Webhooks.SupportedAdapters) != 6 {
		t.Fatalf("expected 6 webhook adapters, got %d", len(resp.Webhooks.SupportedAdapters))
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(encoded)
	for _, forbidden := range []string{"ingest_path", "/hooks/v1/", "secret"} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("trigger-options JSON leaked forbidden token %q: %s", forbidden, raw)
		}
	}
}
