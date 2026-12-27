package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

// An update carries only the fields the caller sent, and a mention is absent,
// replaced or cleared by the raw body rather than by a decoded empty string.
func TestAgentRoutineUpdateInputCarriesOnlyProvidedFields(t *testing.T) {
	t.Parallel()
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
	request.Schedule = &teamhubagentapi.AgentRoutineScheduleInput{
		Kind: teamhubagentapi.AgentRoutineScheduleInputKind("daily"), Time: &clock, Timezone: &timezone,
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
	t.Parallel()
	clock := "9:00"
	request := teamhubagentapi.AgentUpdateRoutineRequest{
		ExpectedRevision: 1, Schedule: &teamhubagentapi.AgentRoutineScheduleInput{Kind: "daily", Time: &clock},
	}
	if _, err := agentRoutineUpdateInput(request, "actor_room_agent", nil); !errors.Is(err, reminder.ErrInvalid) {
		t.Fatalf("err=%v want ErrInvalid", err)
	}
}

func TestAgentRoutineUpdateReportsRevisionConflict(t *testing.T) {
	t.Parallel()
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
		"system_managed":     reminder.ErrSystemManaged,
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

func TestAgentRoutineExternalNonOwnerOmitsPrivateEventMetadata(t *testing.T) {
	t.Parallel()
	value := reminder.Reminder{ID: "routine", CreatedByActorID: "alice", EventOwnerActorID: "alice",
		LastFireDetail: "private endpoint", Instruction: "Check private endpoint",
		Cadence: reminder.Cadence{Kind: "event_listener", Timezone: "UTC", EventRules: []reminder.EventRule{
			{Source: "webhook", Event: "call", WebhookID: "wh_0123456789abcdef", Contains: "private"},
			{Source: "gmail", Event: "new_mail", From: []string{"private@example.com"}, Subject: "confidential"},
		}}, EventUpgradeSuggestion: &eventupgrade.Suggestion{SourceLabel: "private", WaitEventKey: "hook:private"}}
	auth := agentauth.Authorization{Principal: &agentcredential.Principal{UserArtifactOwnerActorID: "alice"}}
	auth.ExternalAttribution.ExternalNonOwner = true
	model := (&App{}).agentRoutineModelForAuth(auth, value)
	raw, err := json.Marshal(model)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"event_rules", "event_upgrade_suggestion", "last_fire_detail", "wh_", "private", "confidential"} {
		if strings.Contains(string(raw), key) {
			t.Fatalf("unexpected %s in response %s", key, raw)
		}
	}
	if len(value.Cadence.EventRules) != 2 || value.EventUpgradeSuggestion == nil {
		t.Fatal("projection mutated source")
	}
}

func TestRoutineInvalidPrecheckReturnsBadRequest(t *testing.T) {
	t.Parallel()
	for _, action := range []string{"create", "update"} {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Set("request_id", "precheck-test")
		c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
		if !(&App{}).writeReminderError(c, action, reminder.ErrPrecheckInvalid) || recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "single-quoted") {
			t.Fatalf("%s: %d %s", action, recorder.Code, recorder.Body.String())
		}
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
			{ID: "r3", Enabled: false, Listener: &reminder.Listener{App: "gmail"}},
		},
		[]teamhubagentapi.AgentRoutineWebhookSummary{
			{Id: "wh_0123456789abcdef0123456789abcdef", Name: "GitHub Hook", Adapter: teamhubagentapi.WebhookAdapterGitHub, Enabled: true},
		},
		teamhubagentapi.AgentRoutineTriggerAvailability{
			ConnectedApps: teamhubagentapi.Available,
			RoomRoutines:  teamhubagentapi.Available,
			Webhooks:      teamhubagentapi.Available,
		},
	)
	if resp.RoomId != "room_1" {
		t.Fatalf("room_id=%q", resp.RoomId)
	}
	if len(resp.Cadences) != 9 {
		t.Fatalf("expected 9 cadences (including rrule and event_listener), got %d", len(resp.Cadences))
	}
	hasRRuleCadence := false
	for _, cadence := range resp.Cadences {
		if cadence.Kind == teamhubagentapi.AgentRoutineCadenceOptionKindRrule {
			hasRRuleCadence = true
		}
	}
	if !hasRRuleCadence {
		t.Fatalf("expected rrule cadence in trigger-options")
	}
	if resp.Limits.MaxEventRulesPerRoutine == nil || *resp.Limits.MaxEventRulesPerRoutine != reminder.MaxEventRulesPerRoutine ||
		resp.Limits.MaxFoldedEventsPerRun == nil || *resp.Limits.MaxFoldedEventsPerRun != reminder.MaxFoldedEventsPerRun {
		t.Fatalf("unexpected event_listener limits: %+v", resp.Limits)
	}
	if resp.EventListenerSources == nil || len(*resp.EventListenerSources) != 8 {
		t.Fatalf("expected 8 event_listener_sources, got %+v", resp.EventListenerSources)
	}
	eventSourcesByName := map[string]teamhubagentapi.AgentRoutineEventListenerSourceOption{}
	for _, src := range *resp.EventListenerSources {
		eventSourcesByName[string(src.Source)] = src
	}
	slackEvents := map[string]bool{}
	for _, ev := range eventSourcesByName["slack"].Events {
		slackEvents[ev.Kind] = true
	}
	for _, want := range []string{"mention", "message", "reaction"} {
		if !slackEvents[want] {
			t.Fatalf("trigger-options slack source missing event %q: %+v", want, eventSourcesByName["slack"].Events)
		}
	}
	linearEvents := map[string]bool{}
	for _, ev := range eventSourcesByName["linear"].Events {
		linearEvents[ev.Kind] = true
	}
	for _, want := range []string{"assigned", "mentioned", "issue_created", "issue_moved"} {
		if !linearEvents[want] {
			t.Fatalf("trigger-options linear source missing event %q: %+v", want, eventSourcesByName["linear"].Events)
		}
	}
	if resp.Limits.MinIntervalMinutes != 10 || resp.Limits.OnceWaitDefaultTtlSeconds != int(reminder.DefaultOnceWaitTTL.Seconds()) {
		t.Fatalf("unexpected limits: %+v", resp.Limits)
	}
	if len(resp.AppListeners) != 6 {
		t.Fatalf("expected 6 app listeners, got %d", len(resp.AppListeners))
	}
	listenersByApp := map[teamhubagentapi.AgentRoutineAppListenerOptionApp]teamhubagentapi.AgentRoutineAppListenerOption{}
	for _, l := range resp.AppListeners {
		listenersByApp[l.App] = l
	}
	gmail := listenersByApp[teamhubagentapi.AgentRoutineAppListenerOptionAppGmail]
	if !gmail.Connected || !gmail.ListenerEnabled || gmail.ActiveListenerCount != 1 {
		t.Fatalf("gmail should count only enabled listeners (1 enabled, 1 paused): %+v", gmail)
	}
	slack := listenersByApp[teamhubagentapi.AgentRoutineAppListenerOptionAppSlack]
	if !slack.Connected || slack.ListenerEnabled || slack.ActiveListenerCount != 0 {
		t.Fatalf("paused slack listener must NOT be counted in active_listener_count: %+v", slack)
	}
	if len(resp.OnceWaitSources) != 3 {
		t.Fatalf("expected 3 creatable once_wait sources (no quota_reset), got %d: %+v", len(resp.OnceWaitSources), resp.OnceWaitSources)
	}
	for _, src := range resp.OnceWaitSources {
		if string(src.Source) == reminder.QuotaWaitEventSource {
			t.Fatalf("trigger-options must not expose internal quota_reset source")
		}
	}
	if !resp.OnceWaitSources[0].WatchPrSupported || len(resp.OnceWaitSources[0].EventKinds) != 21 {
		t.Fatalf("expected 21 plain once_wait github event kinds (11 canonical + 10 raw), got %d: %+v", len(resp.OnceWaitSources[0].EventKinds), resp.OnceWaitSources[0])
	}
	ghKinds := map[string]bool{}
	for _, k := range resp.OnceWaitSources[0].EventKinds {
		ghKinds[k.Kind] = true
		if k.Kind == "ci_failed" || k.Kind == "ci_passed" || k.Kind == "pr_merged" {
			t.Fatalf("plain github once_wait must not list watch-pr normalized kind %q", k.Kind)
		}
	}
	for _, required := range []string{
		"issue_opened", "issue_closed", "pr_opened", "pr_ready", "labeled",
		"mentioned", "review_requested", "assigned", "deploy_finished",
		"security_alert", "workflow_finished", "workflow_run", "deployment_status",
	} {
		if !ghKinds[required] {
			t.Fatalf("plain github once_wait missing expected event kind %q", required)
		}
	}
	if len(resp.WatchPrEventKinds) != 10 {
		t.Fatalf("expected 10 dedicated watch-pr normalized event kinds, got %d", len(resp.WatchPrEventKinds))
	}
	watchPRDescByKind := map[string]string{}
	for _, k := range resp.WatchPrEventKinds {
		watchPRDescByKind[k.Kind] = k.Description
	}
	if !strings.Contains(strings.ToLower(watchPRDescByKind["ci_finished"]), "neutral") ||
		!strings.Contains(strings.ToLower(watchPRDescByKind["ci_finished"]), "skipped") {
		t.Fatalf("ci_finished description must document neutral/skipped conclusion mapping, got %q", watchPRDescByKind["ci_finished"])
	}
	if strings.Contains(strings.ToLower(watchPRDescByKind["ci_passed"]), "neutral") ||
		strings.Contains(strings.ToLower(watchPRDescByKind["ci_passed"]), "skipped") {
		t.Fatalf("ci_passed description must not claim neutral/skipped maps to ci_passed, got %q", watchPRDescByKind["ci_passed"])
	}
	for _, tc := range []struct {
		eventKind  string
		conclusion string
		wantKind   string
	}{
		{"check_suite", "success", "ci_passed"},
		{"workflow_run", "success", "ci_passed"},
		{"check_run", "success", "ci_finished"},
		{"check_suite", "neutral", "ci_finished"},
		{"workflow_run", "skipped", "ci_finished"},
		{"check_run", "cancelled", "ci_finished"},
	} {
		ev := proactive.NormalizeWatchPREvent(proactive.Event{
			Kind: tc.eventKind,
			GitHub: &proactive.GitHubRef{
				EventType:  tc.eventKind,
				Action:     "completed",
				Conclusion: tc.conclusion,
			},
		}, proactive.SubscriptionKey{
			SourceType:    proactive.SubscriptionSourceGitHub,
			NormalizedKey: "oldwinter/linger#42",
		})
		if ev == nil || ev.EventKind != tc.wantKind {
			t.Fatalf("NormalizeWatchPREvent(kind=%q, conclusion=%q) = %+v, want kind %q", tc.eventKind, tc.conclusion, ev, tc.wantKind)
		}
	}
	for _, k := range resp.OnceWaitSources[1].EventKinds {
		if k.Kind == "issue_updated" || k.Kind == "comment_created" || k.Kind == "state_changed" || k.Kind == "assigned" {
			t.Fatalf("plain linear once_wait must not list non-matching kind %q", k.Kind)
		}
	}
	if len(resp.Webhooks.SupportedAdapters) != 6 {
		t.Fatalf("expected 6 webhook adapters, got %d", len(resp.Webhooks.SupportedAdapters))
	}
	encoded, err := json.Marshal(resp)
	if err != nil {
		t.Fatal(err)
	}
	raw := string(encoded)
	for _, forbidden := range []string{"ingest_path", "/hooks/v1/", "secret", "quota_reset"} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("trigger-options JSON leaked forbidden token %q: %s", forbidden, raw)
		}
	}
}

func TestTriggerOptionsOnceWaitDeclaredKindsMatchRealParsedWebhooksEndToEnd(t *testing.T) {
	t.Parallel()

	resp := buildAgentRoutineTriggerOptions(
		"room_1",
		nil,
		nil,
		nil,
		teamhubagentapi.AgentRoutineTriggerAvailability{
			ConnectedApps: teamhubagentapi.Available,
			RoomRoutines:  teamhubagentapi.Available,
			Webhooks:      teamhubagentapi.Available,
		},
	)
	sourceKinds := map[string]map[string]bool{}
	for _, src := range resp.OnceWaitSources {
		set := map[string]bool{}
		for _, k := range src.EventKinds {
			set[k.Kind] = true
		}
		sourceKinds[string(src.Source)] = set
	}
	watchPRKindSet := map[string]bool{}
	for _, k := range resp.WatchPrEventKinds {
		watchPRKindSet[k.Kind] = true
	}

	owner := proactive.Owner{TenantID: "tenant_1", ActorID: "actor_owner"}
	deadline := time.Now().UTC().Add(24 * time.Hour)

	ghEndpoint := webhook.Endpoint{
		ID:           "wh_0123456789abcdef0123456789abcdef",
		TenantID:     owner.TenantID,
		OwnerActorID: owner.ActorID,
		Name:         "GitHub",
		Adapter:      webhook.AdapterGitHub,
	}
	ghDoc := map[string]any{
		"action":     "completed",
		"repository": map[string]any{"full_name": "OldWinter/Linger"},
		"check_run": map[string]any{
			"id":            float64(77),
			"name":          "ci",
			"conclusion":    "failure",
			"head_sha":      "abcdef1",
			"pull_requests": []any{map[string]any{"number": float64(42)}},
		},
		"sender": map[string]any{"login": "github-actions[bot]", "type": "Bot"},
	}
	ghRaw, _ := json.Marshal(ghDoc)
	ghHdr := http.Header{}
	ghHdr.Set("X-GitHub-Event", "check_run")
	ghHdr.Set("X-GitHub-Delivery", "gh-e2e-1")

	ghParsed, err := webhook.ParseEvent(ghEndpoint, ghHdr, ghRaw, ghDoc, webhook.ApplyPick(ghDoc, nil), "whd_gh_1")
	if err != nil {
		t.Fatalf("webhook.ParseEvent(github): %v", err)
	}
	ghOnceWait, ok := proactive.BuildOnceWaitEvent(owner, ghParsed)
	if !ok {
		t.Fatalf("BuildOnceWaitEvent(github) returned ok=false")
	}
	if !sourceKinds["github"]["check_run"] {
		t.Fatalf("trigger-options github event_kinds missing real kind check_run: %+v", sourceKinds["github"])
	}
	if !watchPRKindSet["ci_failed"] {
		t.Fatalf("trigger-options watch_pr_event_kinds missing ci_failed")
	}
	ghSched, err := reminder.ParseSchedule(reminder.Schedule{
		Kind:            "once_wait",
		WaitEventSource: "github",
		WaitEventKey:    "oldwinter/linger#42",
		WaitEventKinds:  []string{"check_run"},
		RunAt:           &deadline,
	})
	if err != nil {
		t.Fatalf("ParseSchedule(github once_wait): %v", err)
	}
	if ghOnceWait.Source != ghSched.WaitEventSource || ghOnceWait.Key != ghSched.WaitEventKey {
		t.Fatalf("once_wait routing mismatch: event=(%q,%q) sched=(%q,%q)", ghOnceWait.Source, ghOnceWait.Key, ghSched.WaitEventSource, ghSched.WaitEventKey)
	}
	if !reminder.MatchesWaitEventKind(ghSched.WaitEventKinds, ghOnceWait.EventKind) {
		t.Fatalf("plain once_wait declared kind %v failed to match real parsed GitHub EventKind %q", ghSched.WaitEventKinds, ghOnceWait.EventKind)
	}
	if reminder.MatchesWaitEventKind([]string{"ci_failed"}, ghOnceWait.EventKind) {
		t.Fatalf("watch-pr normalized kind ci_failed unexpectedly matched raw GitHub EventKind %q", ghOnceWait.EventKind)
	}
	if ghOnceWait.WatchPR == nil || !reminder.MatchesWaitEventKind([]string{"ci_failed"}, ghOnceWait.WatchPR.EventKind) {
		t.Fatalf("watch-pr normalized event did not match ci_failed: %+v", ghOnceWait.WatchPR)
	}

	// Real Linear webhook (Issue update + Comment create) must match trigger-options linear kinds.
	linearEndpoint := webhook.Endpoint{
		ID:           "wh_abcdef0123456789abcdef0123456789",
		TenantID:     owner.TenantID,
		OwnerActorID: owner.ActorID,
		Name:         "Linear",
		Adapter:      webhook.AdapterLinear,
	}
	linearCases := []struct {
		headerEvent  string
		action       string
		expectedKind string
	}{
		{"Issue", "update", "issue.update"},
		{"Comment", "create", "comment.create"},
	}
	for _, tc := range linearCases {
		if !sourceKinds["linear"][tc.expectedKind] {
			t.Fatalf("trigger-options linear event_kinds missing real kind %q", tc.expectedKind)
		}
		linDoc := map[string]any{
			"type":   tc.headerEvent,
			"action": tc.action,
			"data": map[string]any{
				"id":         "item_1",
				"identifier": "ENG-123",
				"issue":      map[string]any{"identifier": "ENG-123"},
			},
		}
		linRaw, _ := json.Marshal(linDoc)
		linHdr := http.Header{}
		linHdr.Set("Linear-Event", tc.headerEvent)
		linHdr.Set("Linear-Delivery", "lin-e2e-"+tc.expectedKind)
		linParsed, parseErr := webhook.ParseEvent(linearEndpoint, linHdr, linRaw, linDoc, webhook.ApplyPick(linDoc, nil), "whd_lin_1")
		if parseErr != nil {
			t.Fatalf("webhook.ParseEvent(linear %s): %v", tc.expectedKind, parseErr)
		}
		linOnceWait, ok := proactive.BuildOnceWaitEvent(owner, linParsed)
		if !ok {
			t.Fatalf("BuildOnceWaitEvent(linear %s) returned ok=false", tc.expectedKind)
		}
		linSched, schedErr := reminder.ParseSchedule(reminder.Schedule{
			Kind:            "once_wait",
			WaitEventSource: "linear",
			WaitEventKey:    "eng-123",
			WaitEventKinds:  []string{tc.expectedKind},
			RunAt:           &deadline,
		})
		if schedErr != nil {
			t.Fatalf("ParseSchedule(linear %s): %v", tc.expectedKind, schedErr)
		}
		if linOnceWait.Source != linSched.WaitEventSource || linOnceWait.Key != linSched.WaitEventKey {
			t.Fatalf("linear routing mismatch: event=(%q,%q) sched=(%q,%q)", linOnceWait.Source, linOnceWait.Key, linSched.WaitEventSource, linSched.WaitEventKey)
		}
		if !reminder.MatchesWaitEventKind(linSched.WaitEventKinds, linOnceWait.EventKind) {
			t.Fatalf("plain linear once_wait declared kind %q failed to match real parsed EventKind %q", tc.expectedKind, linOnceWait.EventKind)
		}
	}
}

func TestAgentRoutineRejectsQuotaResetOnWriteWhileReadModelPreservesIt(t *testing.T) {
	t.Parallel()

	deadline := time.Now().UTC().Add(time.Hour)
	// OpenAPI write input enum must reject quota_reset while allowing github/linear/webhook.
	rawQuotaInput := teamhubagentapi.AgentRoutineScheduleInputWaitEventSource(reminder.QuotaWaitEventSource)
	if rawQuotaInput.Valid() {
		t.Fatalf("AgentRoutineScheduleInputWaitEventSource must reject %q", reminder.QuotaWaitEventSource)
	}
	for _, validSrc := range []teamhubagentapi.AgentRoutineScheduleInputWaitEventSource{
		teamhubagentapi.Github,
		teamhubagentapi.Linear,
		teamhubagentapi.Webhook,
	} {
		if !validSrc.Valid() {
			t.Fatalf("AgentRoutineScheduleInputWaitEventSource unexpectedly rejected %q", validSrc)
		}
	}
	key := "claude:acct_1"
	if _, err := reminder.ParseSchedule(reminderSchedule(teamhubagentapi.AgentRoutineScheduleInput{
		Kind:            teamhubagentapi.OnceWait,
		WaitEventSource: &rawQuotaInput,
		WaitEventKey:    &key,
		RunAt:           &deadline,
	})); !errors.Is(err, reminder.ErrWaitEventInvalid) {
		t.Fatalf("create/update ParseSchedule(quota_reset) err=%v want ErrWaitEventInvalid", err)
	}

	// Read-only projection for existing internal quota_reset routines stays intact.
	quotaReadSource := teamhubagentapi.AgentRoutineScheduleWaitEventSourceQuotaReset
	if !quotaReadSource.Valid() {
		t.Fatalf("read-only AgentRoutineScheduleWaitEventSource must retain quota_reset")
	}
	model := agentRoutineModel(reminder.Reminder{
		ID:          "routine_quota_internal",
		RoomID:      "room_1",
		Name:        "Resume after quota reset: Deploy",
		Instruction: "Resume task",
		Enabled:     true,
		Revision:    1,
		Cadence: reminder.Cadence{
			Kind:            "once_wait",
			Timezone:        "UTC",
			RunAt:           &deadline,
			WaitEventSource: reminder.QuotaWaitEventSource,
			WaitEventKey:    "task_999",
		},
	})
	if model.Schedule == nil || model.Schedule.WaitEventSource == nil || *model.Schedule.WaitEventSource != quotaReadSource {
		t.Fatalf("expected read-only quota_reset schedule projection, got %+v", model.Schedule)
	}
}

func TestGetAgentRoutineTriggerOptionsAuthAndDependencyAvailability(t *testing.T) {
	t.Parallel()

	// Task Context and external non-Owner are rejected with 403.
	for name, authErr := range map[string]error{
		"task_context":       agentauth.ErrTaskContextForbidden,
		"external_non_owner": agentauth.ErrExternalNonOwnerForbidden,
	} {
		t.Run(name, func(t *testing.T) {
			a := &App{agentAuth: stubWatchPRAuthorizer{err: authErr}}
			recorder := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(recorder)
			req := httptest.NewRequest(http.MethodGet, "/api/agent/v1/routines/trigger-options", nil)
			req.Header.Set("Authorization", "Bearer th_agent_test")
			c.Request = req
			a.getAgentRoutineTriggerOptions(c)
			if recorder.Code != http.StatusForbidden {
				t.Fatalf("status=%d want 403 body=%s", recorder.Code, recorder.Body.String())
			}
		})
	}

	// Dependency query failures must be reported explicitly via availability/warnings,
	// never silently masquerading as available empty lists.
	a := &App{
		cfg: config.Config{SigningKey: "test-signing-key-trigger-options"},
	}
	auth := agentauth.Authorization{
		RoomID: "room_1",
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_agent",
			UserArtifactOwnerActorID: "actor_owner",
		},
	}
	room := reminder.Authority{TenantID: "tenant_1", RoomID: "room_1", ActorID: "actor_agent"}

	t.Run("all dependencies failed", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/routines/trigger-options", nil)
		a.respondAgentRoutineTriggerOptions(c, "tok", auth, room, triggerOptionsDeps{
			listConnectedApps: func(context.Context, string) ([]string, bool, error) {
				return nil, true, errors.New("connected apps db down")
			},
			listRoomRoutinesPage: func(context.Context, reminder.Authority, string, int32) (reminder.Page, bool, error) {
				return reminder.Page{}, true, errors.New("reminders db down")
			},
			listWebhooks: func(context.Context, webhook.Authority) ([]webhook.Endpoint, bool, error) {
				return nil, true, errors.New("webhooks db down")
			},
		})
		if recorder.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
		var resp teamhubagentapi.AgentRoutineTriggerOptionsResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Availability.ConnectedApps != teamhubagentapi.Unavailable ||
			resp.Availability.RoomRoutines != teamhubagentapi.Unavailable ||
			resp.Availability.Webhooks != teamhubagentapi.Unavailable {
			t.Fatalf("expected all dependencies unavailable, got %+v", resp.Availability)
		}
		if resp.Availability.Warnings == nil || len(*resp.Availability.Warnings) != 3 {
			t.Fatalf("expected 3 warnings, got %+v", resp.Availability.Warnings)
		}
	})

	t.Run("all dependencies healthy and genuinely empty", func(t *testing.T) {
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/routines/trigger-options", nil)
		a.respondAgentRoutineTriggerOptions(c, "tok", auth, room, triggerOptionsDeps{
			listConnectedApps: func(context.Context, string) ([]string, bool, error) {
				return []string{}, true, nil
			},
			listRoomRoutinesPage: func(context.Context, reminder.Authority, string, int32) (reminder.Page, bool, error) {
				return reminder.Page{Items: []reminder.Reminder{}}, true, nil
			},
			listWebhooks: func(context.Context, webhook.Authority) ([]webhook.Endpoint, bool, error) {
				return []webhook.Endpoint{}, true, nil
			},
		})
		if recorder.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
		var resp teamhubagentapi.AgentRoutineTriggerOptionsResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Availability.ConnectedApps != teamhubagentapi.Available ||
			resp.Availability.RoomRoutines != teamhubagentapi.Available ||
			resp.Availability.Webhooks != teamhubagentapi.Available {
			t.Fatalf("expected all dependencies available, got %+v", resp.Availability)
		}
		if resp.Availability.Warnings != nil && len(*resp.Availability.Warnings) > 0 {
			t.Fatalf("expected no warnings when healthy, got %+v", *resp.Availability.Warnings)
		}
	})

	t.Run("paginates past 100 completed once routines to count 101st enabled listener", func(t *testing.T) {
		completedOnce := make([]reminder.Reminder, 0, reminder.MaxRemindersPerRoom)
		for i := range reminder.MaxRemindersPerRoom {
			completedOnce = append(completedOnce, reminder.Reminder{
				ID:      fmt.Sprintf("routine_done_%03d", i),
				Enabled: false,
				Cadence: reminder.Cadence{Kind: "once", Timezone: "UTC"},
			})
		}
		enabledListener := reminder.Reminder{
			ID:       "routine_listener_101",
			Enabled:  true,
			Listener: &reminder.Listener{App: "gmail"},
		}
		pagesSeen := 0
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/routines/trigger-options", nil)
		a.respondAgentRoutineTriggerOptions(c, "tok", auth, room, triggerOptionsDeps{
			listConnectedApps: func(context.Context, string) ([]string, bool, error) {
				return []string{"gmail"}, true, nil
			},
			listRoomRoutinesPage: func(_ context.Context, _ reminder.Authority, cursor string, limit int32) (reminder.Page, bool, error) {
				pagesSeen++
				if limit != reminder.MaxRemindersPerRoom {
					t.Fatalf("unexpected page limit=%d want %d", limit, reminder.MaxRemindersPerRoom)
				}
				if cursor == "" {
					return reminder.Page{
						Items:      completedOnce,
						HasMore:    true,
						NextCursor: "cursor_page_2",
					}, true, nil
				}
				if cursor == "cursor_page_2" {
					return reminder.Page{
						Items:   []reminder.Reminder{enabledListener},
						HasMore: false,
					}, true, nil
				}
				t.Fatalf("unexpected cursor %q", cursor)
				return reminder.Page{}, true, nil
			},
			listWebhooks: func(context.Context, webhook.Authority) ([]webhook.Endpoint, bool, error) {
				return []webhook.Endpoint{}, true, nil
			},
		})
		if recorder.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
		if pagesSeen != 2 {
			t.Fatalf("expected 2 pages scanned, got %d", pagesSeen)
		}
		var resp teamhubagentapi.AgentRoutineTriggerOptionsResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Availability.RoomRoutines != teamhubagentapi.Available {
			t.Fatalf("expected room_routines=available after full pagination, got %+v", resp.Availability)
		}
		if resp.Availability.Warnings != nil && len(*resp.Availability.Warnings) > 0 {
			t.Fatalf("expected no warnings after full pagination, got %+v", *resp.Availability.Warnings)
		}
		var gmail *teamhubagentapi.AgentRoutineAppListenerOption
		for i := range resp.AppListeners {
			if resp.AppListeners[i].App == teamhubagentapi.AgentRoutineAppListenerOptionAppGmail {
				gmail = &resp.AppListeners[i]
				break
			}
		}
		if gmail == nil || !gmail.Connected || !gmail.ListenerEnabled || gmail.ActiveListenerCount != 1 {
			t.Fatalf("expected gmail active_listener_count=1 after paginating past 100 once rows, got %+v", gmail)
		}
	})

	t.Run("marks room_routines unavailable with warning if pagination cap is hit", func(t *testing.T) {
		pageNum := 0
		recorder := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(recorder)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/agent/v1/routines/trigger-options", nil)
		a.respondAgentRoutineTriggerOptions(c, "tok", auth, room, triggerOptionsDeps{
			listConnectedApps: func(context.Context, string) ([]string, bool, error) {
				return []string{}, true, nil
			},
			listRoomRoutinesPage: func(_ context.Context, _ reminder.Authority, _ string, _ int32) (reminder.Page, bool, error) {
				pageNum++
				return reminder.Page{
					Items:      []reminder.Reminder{{ID: fmt.Sprintf("once_%d", pageNum), Enabled: false}},
					HasMore:    true,
					NextCursor: fmt.Sprintf("cursor_%d", pageNum),
				}, true, nil
			},
			listWebhooks: func(context.Context, webhook.Authority) ([]webhook.Endpoint, bool, error) {
				return []webhook.Endpoint{}, true, nil
			},
		})
		if recorder.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
		}
		var resp teamhubagentapi.AgentRoutineTriggerOptionsResponse
		if err := json.Unmarshal(recorder.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Availability.RoomRoutines != teamhubagentapi.Unavailable {
			t.Fatalf("truncated scan must mark room_routines=unavailable, got %+v", resp.Availability)
		}
		if resp.Availability.Warnings == nil || len(*resp.Availability.Warnings) == 0 || !strings.Contains((*resp.Availability.Warnings)[0], "pagination") {
			t.Fatalf("expected pagination truncation warning, got %+v", resp.Availability.Warnings)
		}
	})
}
