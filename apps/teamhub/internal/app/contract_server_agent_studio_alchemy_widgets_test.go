package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

var studioAlchemyWidgetsReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/studio/snapshot",
	http.MethodGet + " /api/agent/v1/studio/timelapse",
	http.MethodGet + " /api/agent/v1/alchemy/status",
	http.MethodGet + " /api/agent/v1/widgets",
}

type fakeAgentStudioService struct {
	snap             httpapi.LiveStudioSnapshotResponse
	timelapse        httpapi.LiveStudioTimelapseResponse
	lastRedact       bool
	lastAccountID    string
	lastOwnerActorID string
}

func (f *fakeAgentStudioService) Snapshot(_ context.Context, accountID, _, actorID string) (httpapi.LiveStudioSnapshotResponse, error) {
	f.lastAccountID = accountID
	f.lastOwnerActorID = actorID
	return f.snap, nil
}

func (f *fakeAgentStudioService) Timelapse(_ context.Context, accountID, _, actorID string, _, _ time.Time, redact bool) (httpapi.LiveStudioTimelapseResponse, error) {
	f.lastAccountID = accountID
	f.lastOwnerActorID = actorID
	f.lastRedact = redact
	out := f.timelapse
	out.Redacted = redact
	return out, nil
}

type fakeAgentLifeAlchemyService struct {
	overview         lifealchemy.OverviewResult
	ticket           lifealchemy.Ticket
	experiment       lifealchemy.UndercurrentExperiment
	err              error
	lastRedact       bool
	lastOwnerActorID string
	generateCalls    int
	updateCalls      int
	flashCalls       int
	underCalls       int
}

func (f *fakeAgentLifeAlchemyService) GetOverview(_ context.Context, _, ownerActorID string, input lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error) {
	f.lastOwnerActorID = ownerActorID
	f.lastRedact = input.Redact
	if f.err != nil {
		return lifealchemy.OverviewResult{}, f.err
	}
	out := f.overview
	out.Redacted = input.Redact
	return out, nil
}

func (f *fakeAgentLifeAlchemyService) GenerateTicket(_ context.Context, _, ownerActorID string, input lifealchemy.GenerateTicketInput) (lifealchemy.Ticket, error) {
	f.lastOwnerActorID = ownerActorID
	f.generateCalls++
	if f.err != nil {
		return lifealchemy.Ticket{}, f.err
	}
	out := f.ticket
	out.Redacted = input.Redact
	if input.MonthKey != "" {
		out.MonthKey = input.MonthKey
	}
	return out, nil
}

func (f *fakeAgentLifeAlchemyService) UpdateTicket(_ context.Context, _, _, ticketID string, input lifealchemy.UpdateTicketInput) (lifealchemy.Ticket, error) {
	f.updateCalls++
	if f.err != nil {
		return lifealchemy.Ticket{}, f.err
	}
	out := f.ticket
	out.ID = ticketID
	if input.FlippedNote != nil {
		out.FlippedNote = *input.FlippedNote
	}
	if input.StampKind != nil {
		out.StampKind = *input.StampKind
	}
	return out, nil
}

func (f *fakeAgentLifeAlchemyService) RecordFlashbackAction(_ context.Context, _, _ string, input lifealchemy.FlashbackActionInput) (lifealchemy.FlashbackActionResult, error) {
	f.flashCalls++
	if f.err != nil {
		return lifealchemy.FlashbackActionResult{}, f.err
	}
	return lifealchemy.FlashbackActionResult{
		SourceRef:     input.SourceRef,
		Action:        input.Action,
		FlashbackDate: "2026-12-14",
		SavedToPocket: input.Action == "save_note",
	}, nil
}

func (f *fakeAgentLifeAlchemyService) ApplyUndercurrentAction(_ context.Context, _, _, expID string, input lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error) {
	f.underCalls++
	if f.err != nil {
		return lifealchemy.UndercurrentExperiment{}, f.err
	}
	out := f.experiment
	out.ID = expID
	if input.Action == "try" {
		out.Status = "trying"
	} else if input.Action == "mute" {
		out.Status = "muted"
	}
	return out, nil
}

type fakeAgentPinnedWidgetsService struct {
	widgets          map[string]pinnedwidget.Widget
	lastOwnerActorID string
	createCalls      int
	updateCalls      int
	deleteCalls      int
}

func (f *fakeAgentPinnedWidgetsService) List(_ context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error) {
	f.lastOwnerActorID = ownerActorID
	items := make([]pinnedwidget.Widget, 0, len(f.widgets))
	desktop := 0
	for _, w := range f.widgets {
		if w.TenantID != tenantID {
			continue
		}
		if w.DesktopPinned {
			desktop++
		}
		items = append(items, w)
	}
	return pinnedwidget.ListResult{
		Items:              items,
		MaxWidgets:         pinnedwidget.MaxWidgetsPerOwner,
		MaxDesktopPinned:   pinnedwidget.MaxDesktopPinnedPerOwner,
		DesktopPinnedCount: desktop,
	}, nil
}

func (f *fakeAgentPinnedWidgetsService) Get(_ context.Context, tenantID, _, widgetID string) (pinnedwidget.Widget, error) {
	w, ok := f.widgets[widgetID]
	if !ok || w.TenantID != tenantID {
		return pinnedwidget.Widget{}, pinnedwidget.ErrNotFound
	}
	return w, nil
}

func (f *fakeAgentPinnedWidgetsService) Create(_ context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error) {
	f.createCalls++
	now := time.Date(2026, 12, 14, 15, 0, 0, 0, time.UTC)
	preset := pinnedwidget.SizePresetCompact
	if input.SizePreset != nil {
		preset = *input.SizePreset
	}
	desktop := input.DesktopPinned != nil && *input.DesktopPinned
	w := pinnedwidget.Widget{
		ID:              "pwid_created_1",
		TenantID:        tenantID,
		OwnerActorID:    ownerActorID,
		SourceRoomID:    input.SourceRoomID,
		SourceMessageID: input.SourceMessageID,
		Title:           input.Title,
		HTMLFragment:    input.HTMLFragment,
		SizePreset:      preset,
		DesktopPinned:   desktop,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	if input.Summary != nil {
		w.Summary = *input.Summary
	}
	if f.widgets == nil {
		f.widgets = map[string]pinnedwidget.Widget{}
	}
	f.widgets[w.ID] = w
	return w, nil
}

func (f *fakeAgentPinnedWidgetsService) Update(_ context.Context, tenantID, _, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error) {
	f.updateCalls++
	w, ok := f.widgets[widgetID]
	if !ok || w.TenantID != tenantID {
		return pinnedwidget.Widget{}, pinnedwidget.ErrNotFound
	}
	if input.Title != nil {
		w.Title = *input.Title
	}
	if input.SizePreset != nil {
		w.SizePreset = *input.SizePreset
	}
	if input.DesktopPinned != nil {
		w.DesktopPinned = *input.DesktopPinned
	}
	w.UpdatedAt = w.UpdatedAt.Add(time.Minute)
	f.widgets[widgetID] = w
	return w, nil
}

func (f *fakeAgentPinnedWidgetsService) Delete(_ context.Context, tenantID, _, widgetID string, _ *time.Time) error {
	f.deleteCalls++
	w, ok := f.widgets[widgetID]
	if !ok || w.TenantID != tenantID {
		return pinnedwidget.ErrNotFound
	}
	delete(f.widgets, widgetID)
	return nil
}

func newStudioAlchemyWidgetsTestApp(
	auth agentauth.Authorization,
	studioSvc agentStudioService,
	alchemySvc agentLifeAlchemyService,
	widgetsSvc agentPinnedWidgetsService,
) (*App, *[]typedcard.DecisionCommand) {
	createdCards := make([]typedcard.DecisionCommand, 0)
	exp := time.Date(2026, 12, 14, 15, 30, 0, 0, time.UTC)
	app := &App{
		logger:             slog.New(slog.NewTextHandler(io.Discard, nil)),
		agentAuth:          newParityAuthStub(auth),
		agentStudio:        studioSvc,
		agentLifeAlchemy:   alchemySvc,
		agentPinnedWidgets: widgetsSvc,
		cliActions:         NewCliActionRegistry(),
		cliConfirmationRoom: func(context.Context, agentauth.Authorization) (string, error) {
			return "room_confirm", nil
		},
		cliOwnershipVerifier: func(_ context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error {
			if tenantID != "tenant_1" || agentActorID != "actor_agent_1" || sponsorActorID != "actor_sponsor_1" || computerID != "" {
				return typedcard.ErrForbidden
			}
			return nil
		},
		cliCreateDecision: func(_ context.Context, _, _, _ string, _ []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			createdCards = append(createdCards, cmd)
			return typedcard.CreateResult{
				Status:     http.StatusCreated,
				MessageID:  "msg_wid_confirm_1",
				DecisionID: "dec_wid_confirm_1",
				ExpiresAt:  &exp,
			}, nil
		},
	}
	app.registerWidgetCliActionHandlers()
	return app, &createdCards
}

func TestAgentStudioSnapshotAndTimelapseRedaction(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 14, 0, 0, 0, time.UTC)
	rawActivity := "Editing /Users/alice/secret/repo.go"
	rawEdge := "Handoff /Users/alice/private.md"
	studioSvc := &fakeAgentStudioService{
		snap: httpapi.LiveStudioSnapshotResponse{
			GeneratedAt:    now,
			StudioLighting: httpapi.StudioLightingDay,
			Agents: []httpapi.LiveStudioAgentEntry{
				{
					ActorId:       "actor_agent_1",
					DisplayName:   "Builder",
					AvatarKey:     "builder",
					State:         httpapi.StudioAgentStateWorking,
					ActivityLabel: &rawActivity,
				},
			},
			HandoffEdges: []httpapi.LiveStudioHandoffEdge{
				{
					FromActorId: "actor_agent_1",
					ToActorId:   "actor_agent_2",
					RoomId:      "room_1",
					Kind:        httpapi.LiveStudioHandoffEdgeKindRecentHandoff,
					Label:       &rawEdge,
				},
			},
		},
		timelapse: httpapi.LiveStudioTimelapseResponse{
			WindowStart: now.Add(-time.Hour),
			WindowEnd:   now,
			Summary: httpapi.LiveStudioTimelapseSummary{
				ActiveDurationSec:  1200,
				CompletedWorkItems: 2,
				MergedPrs:          1,
			},
			Events: []httpapi.LiveStudioTimelapseEvent{
				{
					Id:            "ev_1",
					OccurredAt:    now,
					ActorId:       "actor_agent_1",
					DisplayName:   "Builder",
					AvatarKey:     "builder",
					EventKind:     httpapi.LiveStudioTimelapseEventKindWorking,
					Label:         "Edited /Users/alice/secret.txt",
					RedactedLabel: "Builder worked on a task",
				},
			},
		},
	}

	app, _ := newStudioAlchemyWidgetsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		studioSvc, nil, nil,
	)

	// Default redact=true omits raw sensitive labels.
	snapRec := invokeAgentGET(app.getAgentStudioSnapshot, "/api/agent/v1/studio/snapshot")
	if snapRec.Code != http.StatusOK {
		t.Fatalf("snapshot status=%d body=%s", snapRec.Code, snapRec.Body.String())
	}
	var snapResp teamhubagentapi.AgentStudioSnapshotResponse
	if err := json.Unmarshal(snapRec.Body.Bytes(), &snapResp); err != nil {
		t.Fatalf("decode snapshot: %v", err)
	}
	if !snapResp.Redacted || snapResp.Agents[0].ActivityLabel != nil || snapResp.HandoffEdges[0].Label != nil {
		t.Fatalf("expected redacted snapshot without raw labels: %+v", snapResp)
	}

	// Direct AnotherMe can request redact=false and host paths remain stripped.
	unredRec := invokeAgentGET(app.getAgentStudioSnapshot, "/api/agent/v1/studio/snapshot?redact=false")
	if unredRec.Code != http.StatusOK {
		t.Fatalf("unredacted snapshot status=%d body=%s", unredRec.Code, unredRec.Body.String())
	}
	if strings.Contains(unredRec.Body.String(), "/Users/alice") {
		t.Fatalf("host path leaked in unredacted snapshot: %s", unredRec.Body.String())
	}

	// Timelapse default redact=true uses redacted_label and rejects >72h window.
	tlRec := invokeAgentGET(app.getAgentStudioTimelapse, "/api/agent/v1/studio/timelapse")
	if tlRec.Code != http.StatusOK {
		t.Fatalf("timelapse status=%d body=%s", tlRec.Code, tlRec.Body.String())
	}
	var tlResp teamhubagentapi.AgentStudioTimelapseResponse
	if err := json.Unmarshal(tlRec.Body.Bytes(), &tlResp); err != nil || !tlResp.Redacted || tlResp.Events[0].Label != "Builder worked on a task" {
		t.Fatalf("unexpected timelapse: %+v err=%v", tlResp, err)
	}
	if badWin := invokeAgentGET(app.getAgentStudioTimelapse, "/api/agent/v1/studio/timelapse?from=2026-12-01T00:00:00Z&to=2026-12-10T00:00:00Z"); badWin.Code != http.StatusBadRequest {
		t.Fatalf("oversized window status=%d want 400", badWin.Code)
	}

	// Restricted contexts must reject redact=false with 403.
	for _, restrictedAuth := range []agentauth.Authorization{
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false),
		newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false),
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false),
	} {
		restrictedApp, _ := newStudioAlchemyWidgetsTestApp(restrictedAuth, studioSvc, nil, nil)
		if rec := invokeAgentGET(restrictedApp.getAgentStudioSnapshot, "/api/agent/v1/studio/snapshot?redact=false"); rec.Code != http.StatusForbidden {
			t.Fatalf("restricted snapshot redact=false status=%d want 403", rec.Code)
		}
		if rec := invokeAgentGET(restrictedApp.getAgentStudioTimelapse, "/api/agent/v1/studio/timelapse?redact=false"); rec.Code != http.StatusForbidden {
			t.Fatalf("restricted timelapse redact=false status=%d want 403", rec.Code)
		}
	}
}

func TestAgentLifeAlchemyOverviewAndMutations(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	sampleTicket := lifealchemy.Ticket{
		ID:            "ltick_1",
		TenantID:      "tenant_1",
		OwnerActorID:  "actor_sponsor_1",
		MonthKey:      "2026-12",
		SerialNo:      "NO.202612-01",
		Title:         "Quiet December",
		RedactedTitle: "Quiet Month",
		Subtitle:      "12 active days",
		StampKind:     "lantern",
		Redacted:      true,
		GeneratedAt:   now,
		UpdatedAt:     now,
	}
	sampleExp := lifealchemy.UndercurrentExperiment{
		ID:              "lexp_1",
		PatternKey:      "deep_morning_focus",
		Title:           "Morning Focus Window",
		Hypothesis:      "Protected mornings increase throughput",
		EvidenceSummary: "Observed across 18 days",
		EvidenceDays:    18,
		RequiredDays:    14,
		Status:          "surfaced",
		Signal:          lifealchemy.UndercurrentSignal{Metric: "focus_blocks", RequiredDays: 14, EvidenceDays: 18},
		UpdatedAt:       now,
	}
	alchemySvc := &fakeAgentLifeAlchemyService{
		overview: lifealchemy.OverviewResult{
			ReferenceDay: "2026-12-14",
			Redacted:     true,
			MaxTickets:   24,
			Tickets:      []lifealchemy.Ticket{sampleTicket},
			Undercurrent: lifealchemy.UndercurrentSummary{Status: "surfaced", EvidenceDays: 18, RequiredDays: 14, Experiment: &sampleExp},
		},
		ticket:     sampleTicket,
		experiment: sampleExp,
	}
	app, _ := newStudioAlchemyWidgetsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		nil, alchemySvc, nil,
	)

	// Overview defaults to redact=true; restricted context rejects redact=false.
	ovRec := invokeAgentGET(app.getAgentAlchemyStatus, "/api/agent/v1/alchemy/status?months=6&day=2026-12-14")
	if ovRec.Code != http.StatusOK || !alchemySvc.lastRedact {
		t.Fatalf("overview status=%d redact=%v body=%s", ovRec.Code, alchemySvc.lastRedact, ovRec.Body.String())
	}
	restrictedApp, _ := newStudioAlchemyWidgetsTestApp(
		newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false),
		nil, alchemySvc, nil,
	)
	if rec := invokeAgentGET(restrictedApp.getAgentAlchemyStatus, "/api/agent/v1/alchemy/status?redact=false"); rec.Code != http.StatusForbidden {
		t.Fatalf("restricted alchemy redact=false status=%d want 403", rec.Code)
	}

	// Ticket generate, ticket update, flashback act, undercurrent act happy paths.
	if rec := invokeAgentJSON(app.generateAgentAlchemyTicket, http.MethodPost, "/api/agent/v1/alchemy/tickets/generate", map[string]any{"month_key": "2026-11"}); rec.Code != http.StatusOK {
		t.Fatalf("generate ticket status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(app.updateAgentAlchemyTicket, http.MethodPost, "/api/agent/v1/alchemy/tickets/update", map[string]any{"ticket_id": "ltick_1", "stamp_kind": "spark"}); rec.Code != http.StatusOK {
		t.Fatalf("update ticket status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(app.actAgentAlchemyFlashback, http.MethodPost, "/api/agent/v1/alchemy/flashback/act", map[string]any{"source_ref": "memory_1", "action": "save_note", "note_excerpt": "Keep momentum"}); rec.Code != http.StatusOK {
		t.Fatalf("flashback act status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(app.actAgentAlchemyUndercurrent, http.MethodPost, "/api/agent/v1/alchemy/undercurrents/act", map[string]any{"experiment_id": "lexp_1", "action": "try"}); rec.Code != http.StatusOK {
		t.Fatalf("undercurrent act status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Error mappings: ErrSensitiveInput -> 422, ErrUndercurrentLocked -> 409.
	alchemySvc.err = lifealchemy.ErrSensitiveInput
	if rec := invokeAgentJSON(app.updateAgentAlchemyTicket, http.MethodPost, "/api/agent/v1/alchemy/tickets/update", map[string]any{"ticket_id": "ltick_1", "flipped_note": "secret"}); rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("sensitive input status=%d want 422", rec.Code)
	}
	alchemySvc.err = lifealchemy.ErrUndercurrentLocked
	if rec := invokeAgentJSON(app.actAgentAlchemyUndercurrent, http.MethodPost, "/api/agent/v1/alchemy/undercurrents/act", map[string]any{"experiment_id": "lexp_1", "action": "try"}); rec.Code != http.StatusConflict {
		t.Fatalf("locked undercurrent status=%d want 409", rec.Code)
	}
}

func TestAgentPinnedWidgetsListAndTierCConfirmationFlow(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 14, 30, 0, 0, time.UTC)
	seedWidget := pinnedwidget.Widget{
		ID:              "pwid_1",
		TenantID:        "tenant_1",
		OwnerActorID:    "actor_sponsor_1",
		SourceRoomID:    "room_ctx",
		SourceMessageID: "msg_1",
		Title:           "Sprint Burndown",
		HTMLFragment:    "<div>80% complete</div>",
		SizePreset:      pinnedwidget.SizePresetCompact,
		DesktopPinned:   false,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	widgetsSvc := &fakeAgentPinnedWidgetsService{
		widgets: map[string]pinnedwidget.Widget{
			"pwid_1": seedWidget,
			"pwid_other_tenant": {
				ID:           "pwid_other_tenant",
				TenantID:     "tenant_2",
				OwnerActorID: "actor_other",
				Title:        "Secret Widget",
				HTMLFragment: "<div>other</div>",
				SizePreset:   pinnedwidget.SizePresetCompact,
				CreatedAt:    now,
				UpdatedAt:    now,
			},
		},
	}
	app, cards := newStudioAlchemyWidgetsTestApp(
		newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false),
		nil, nil, widgetsSvc,
	)

	// List defaults to compact metadata (no html_fragment) and isolates tenant_1.
	listRec := invokeAgentGET(app.listAgentPinnedWidgets, "/api/agent/v1/widgets")
	if listRec.Code != http.StatusOK {
		t.Fatalf("widgets list status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listResp teamhubagentapi.AgentWidgetListResponse
	if err := json.Unmarshal(listRec.Body.Bytes(), &listResp); err != nil || len(listResp.Items) != 1 || listResp.Items[0].HtmlFragment != nil || listResp.Items[0].HtmlBytes == 0 {
		t.Fatalf("unexpected compact widgets list: %+v err=%v", listResp, err)
	}

	// Secret scanning blocks credentials in html_fragment BEFORE creating any confirmation card.
	secretHTML := "<div>OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop</div>"
	if badCreate := invokeAgentJSON(app.createAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets", map[string]any{
		"source_room_id":    "room_ctx",
		"source_message_id": "msg_1",
		"title":             "Leaked Card",
		"html_fragment":     secretHTML,
	}); badCreate.Code != http.StatusUnprocessableEntity {
		t.Fatalf("secret html_fragment status=%d want 422 body=%s", badCreate.Code, badCreate.Body.String())
	}
	if len(*cards) != 0 {
		t.Fatalf("secret scan failure must not create confirmation card, got %d", len(*cards))
	}

	// Clean create posts Tier C confirmation card and executes on approval.
	createRec := invokeAgentJSON(app.createAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets", map[string]any{
		"source_room_id":    "room_ctx",
		"source_message_id": "msg_1",
		"title":             "Release Tracker",
		"html_fragment":     "<section>All green</section>",
		"desktop_pinned":    true,
		"size_preset":       "medium",
	})
	if createRec.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("create widget status=%d cards=%d body=%s", createRec.Code, len(*cards), createRec.Body.String())
	}
	createCard := (*cards)[0].CliActionConfirmation
	createReqBytes, _ := json.Marshal(createCard.Request)
	createRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wid_create",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            createReqBytes,
	})
	if err != nil || createRes.Status != "succeeded" || widgetsSvc.createCalls != 1 {
		t.Fatalf("expected widget create approval success, status=%q calls=%d err=%v", createRes.Status, widgetsSvc.createCalls, err)
	}

	// Cross-tenant update/delete preflight rejects with 404 before opening a card.
	if rec := invokeAgentJSON(app.updateAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/update", map[string]any{
		"widget_id": "pwid_other_tenant",
		"title":     "Hijack",
	}); rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant update status=%d want 404", rec.Code)
	}
	if rec := invokeAgentJSON(app.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id": "pwid_other_tenant",
	}); rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant delete status=%d want 404", rec.Code)
	}

	// Update + TOCTOU drift check + approval execution.
	updRec := invokeAgentJSON(app.updateAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/update", map[string]any{
		"widget_id":      "pwid_1",
		"desktop_pinned": true,
	})
	if updRec.Code != http.StatusOK || len(*cards) != 2 {
		t.Fatalf("update widget status=%d cards=%d body=%s", updRec.Code, len(*cards), updRec.Body.String())
	}
	updCard := (*cards)[1].CliActionConfirmation
	updReqBytes, _ := json.Marshal(updCard.Request)
	drifted := widgetsSvc.widgets["pwid_1"]
	drifted.Title = "Changed concurrently"
	drifted.UpdatedAt = drifted.UpdatedAt.Add(2 * time.Minute)
	widgetsSvc.widgets["pwid_1"] = drifted

	driftRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wid_upd_drift",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            updReqBytes,
	})
	if err != nil || driftRes.Status != "failed" || !strings.Contains(driftRes.Outcome, "state_conflict") || widgetsSvc.updateCalls != 0 {
		t.Fatalf("expected TOCTOU drift on widget update: status=%q outcome=%q calls=%d err=%v", driftRes.Status, driftRes.Outcome, widgetsSvc.updateCalls, err)
	}

	widgetsSvc.widgets["pwid_1"] = seedWidget
	updOk, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wid_upd_ok",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            updReqBytes,
	})
	if err != nil || updOk.Status != "succeeded" || widgetsSvc.updateCalls != 1 {
		t.Fatalf("expected widget update approval success: status=%q calls=%d err=%v", updOk.Status, widgetsSvc.updateCalls, err)
	}

	// Delete + approval execution.
	delRec := invokeAgentJSON(app.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id": "pwid_1",
	})
	if delRec.Code != http.StatusOK || len(*cards) != 3 {
		t.Fatalf("delete widget status=%d cards=%d body=%s", delRec.Code, len(*cards), delRec.Body.String())
	}
	delCard := (*cards)[2].CliActionConfirmation
	delReqBytes, _ := json.Marshal(delCard.Request)
	delOk, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_wid_del_ok",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            delReqBytes,
	})
	if err != nil || delOk.Status != "succeeded" || widgetsSvc.deleteCalls != 1 {
		t.Fatalf("expected widget delete approval success: status=%q calls=%d err=%v", delOk.Status, widgetsSvc.deleteCalls, err)
	}
}

func TestAgentStudioAlchemyWidgetsSecurityPolicyMatrix(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 15, 0, 0, 0, time.UTC)
	cases := []struct {
		name      string
		auth      agentauth.Authorization
		wantRead  int
		wantWrite int
	}{
		{"read_only_sweep", newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false), http.StatusOK, http.StatusForbidden},
		{"general_agent", newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false), http.StatusOK, http.StatusForbidden},
		{"task_context", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false), http.StatusOK, http.StatusForbidden},
		{"external_non_owner", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", true), http.StatusForbidden, http.StatusForbidden},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			studioSvc := &fakeAgentStudioService{
				snap:      httpapi.LiveStudioSnapshotResponse{GeneratedAt: now, StudioLighting: httpapi.StudioLightingDay},
				timelapse: httpapi.LiveStudioTimelapseResponse{WindowStart: now.Add(-time.Hour), WindowEnd: now},
			}
			alchemySvc := &fakeAgentLifeAlchemyService{
				overview: lifealchemy.OverviewResult{ReferenceDay: "2026-12-14", MaxTickets: 24, Undercurrent: lifealchemy.UndercurrentSummary{Status: "collecting", RequiredDays: 14}},
			}
			widgetsSvc := &fakeAgentPinnedWidgetsService{
				widgets: map[string]pinnedwidget.Widget{
					"pwid_1": {ID: "pwid_1", TenantID: "tenant_1", OwnerActorID: "actor_sponsor_1", Title: "Card", HTMLFragment: "<div/>", SizePreset: "compact", CreatedAt: now, UpdatedAt: now},
				},
			}
			app, cards := newStudioAlchemyWidgetsTestApp(tc.auth, studioSvc, alchemySvc, widgetsSvc)

			reads := []struct {
				label string
				code  int
			}{
				{"studio_snapshot", invokeAgentGET(app.getAgentStudioSnapshot, "/api/agent/v1/studio/snapshot").Code},
				{"studio_timelapse", invokeAgentGET(app.getAgentStudioTimelapse, "/api/agent/v1/studio/timelapse").Code},
				{"alchemy_status", invokeAgentGET(app.getAgentAlchemyStatus, "/api/agent/v1/alchemy/status").Code},
				{"widgets_list", invokeAgentGET(app.listAgentPinnedWidgets, "/api/agent/v1/widgets").Code},
			}
			for _, r := range reads {
				if r.code != tc.wantRead {
					t.Errorf("%s read %s status=%d want %d", tc.name, r.label, r.code, tc.wantRead)
				}
			}

			writes := []struct {
				label string
				code  int
			}{
				{"alchemy_generate", invokeAgentJSON(app.generateAgentAlchemyTicket, http.MethodPost, "/api/agent/v1/alchemy/tickets/generate", map[string]any{}).Code},
				{"alchemy_update", invokeAgentJSON(app.updateAgentAlchemyTicket, http.MethodPost, "/api/agent/v1/alchemy/tickets/update", map[string]any{"ticket_id": "ltick_1", "stamp_kind": "spark"}).Code},
				{"alchemy_flashback", invokeAgentJSON(app.actAgentAlchemyFlashback, http.MethodPost, "/api/agent/v1/alchemy/flashback/act", map[string]any{"source_ref": "m1", "action": "skip"}).Code},
				{"alchemy_undercurrent", invokeAgentJSON(app.actAgentAlchemyUndercurrent, http.MethodPost, "/api/agent/v1/alchemy/undercurrents/act", map[string]any{"experiment_id": "e1", "action": "mute"}).Code},
				{"widgets_create", invokeAgentJSON(app.createAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets", map[string]any{"source_room_id": "r1", "source_message_id": "m1", "title": "T", "html_fragment": "<div/>"}).Code},
				{"widgets_update", invokeAgentJSON(app.updateAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/update", map[string]any{"widget_id": "pwid_1", "title": "New"}).Code},
				{"widgets_delete", invokeAgentJSON(app.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{"widget_id": "pwid_1"}).Code},
			}
			for _, w := range writes {
				if w.code != tc.wantWrite {
					t.Errorf("%s write %s status=%d want %d", tc.name, w.label, w.code, tc.wantWrite)
				}
			}
			if alchemySvc.generateCalls != 0 || alchemySvc.updateCalls != 0 || alchemySvc.flashCalls != 0 || alchemySvc.underCalls != 0 ||
				widgetsSvc.createCalls != 0 || widgetsSvc.updateCalls != 0 || widgetsSvc.deleteCalls != 0 || len(*cards) != 0 {
				t.Errorf("%s unexpectedly mutated state or opened confirmation cards", tc.name)
			}
		})
	}
}

func TestAgentStudioAlchemyWidgetsUserArtifactOwnerIsolation(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 15, 0, 0, 0, time.UTC)

	makeDeps := func() (*fakeAgentStudioService, *fakeAgentLifeAlchemyService, *fakeAgentPinnedWidgetsService) {
		studioSvc := &fakeAgentStudioService{
			snap:      httpapi.LiveStudioSnapshotResponse{GeneratedAt: now, StudioLighting: httpapi.StudioLightingDay},
			timelapse: httpapi.LiveStudioTimelapseResponse{WindowStart: now.Add(-time.Hour), WindowEnd: now},
		}
		alchemySvc := &fakeAgentLifeAlchemyService{
			overview: lifealchemy.OverviewResult{ReferenceDay: "2026-12-14", MaxTickets: 24, Undercurrent: lifealchemy.UndercurrentSummary{Status: "collecting", RequiredDays: 14}},
			ticket:   lifealchemy.Ticket{ID: "ltick_bob", TenantID: "tenant_1", OwnerActorID: "actor_bob", MonthKey: "2026-12", GeneratedAt: now, UpdatedAt: now},
		}
		widgetsSvc := &fakeAgentPinnedWidgetsService{
			widgets: map[string]pinnedwidget.Widget{
				"pwid_1": {ID: "pwid_1", TenantID: "tenant_1", OwnerActorID: "actor_bob", Title: "Card", HTMLFragment: "<div/>", SizePreset: "compact", CreatedAt: now, UpdatedAt: now},
			},
		}
		return studioSvc, alchemySvc, widgetsSvc
	}

	// Unbound General Agent and cross-human mismatch must both fail closed with 403 (#1274).
	unboundGen := newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false)
	unboundGen.UserArtifactOwnerActorID = ""
	unboundGen.UserArtifactOwnerAccountID = ""

	crossHuman := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	crossHuman.UserArtifactOwnerActorID = "actor_bob"
	crossHuman.UserArtifactOwnerAccountID = "account_bob"
	crossHuman.SponsorActorID = "actor_admin"
	crossHuman.SponsorAccountID = "account_admin"

	for name, badAuth := range map[string]agentauth.Authorization{
		"unbound_general":      unboundGen,
		"cross_human_mismatch": crossHuman,
	} {
		studioSvc, alchemySvc, widgetsSvc := makeDeps()
		app, _ := newStudioAlchemyWidgetsTestApp(badAuth, studioSvc, alchemySvc, widgetsSvc)
		for endpoint, code := range map[string]int{
			"studio_snapshot":  invokeAgentGET(app.getAgentStudioSnapshot, "/api/agent/v1/studio/snapshot").Code,
			"studio_timelapse": invokeAgentGET(app.getAgentStudioTimelapse, "/api/agent/v1/studio/timelapse").Code,
			"alchemy_status":   invokeAgentGET(app.getAgentAlchemyStatus, "/api/agent/v1/alchemy/status").Code,
			"alchemy_generate": invokeAgentJSON(app.generateAgentAlchemyTicket, http.MethodPost, "/api/agent/v1/alchemy/tickets/generate", map[string]any{}).Code,
			"widgets_list":     invokeAgentGET(app.listAgentPinnedWidgets, "/api/agent/v1/widgets").Code,
			"widgets_create":   invokeAgentJSON(app.createAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets", map[string]any{"source_room_id": "r1", "source_message_id": "m1", "title": "T", "html_fragment": "<div/>"}).Code,
		} {
			if code != http.StatusForbidden {
				t.Errorf("%s %s: status=%d want 403", name, endpoint, code)
			}
		}
		if studioSvc.lastOwnerActorID != "" || alchemySvc.lastOwnerActorID != "" || widgetsSvc.lastOwnerActorID != "" {
			t.Errorf("%s leaked call to underlying service: studio=%q alchemy=%q widgets=%q", name, studioSvc.lastOwnerActorID, alchemySvc.lastOwnerActorID, widgetsSvc.lastOwnerActorID)
		}
	}

	// Bound Bob AnotherMe strictly routes every call to Bob's owner actor & account (#1274).
	bobAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	bobAuth.UserArtifactOwnerActorID = "actor_bob"
	bobAuth.UserArtifactOwnerAccountID = "account_bob"
	bobAuth.SponsorActorID = "actor_bob"
	bobAuth.SponsorAccountID = "account_bob"
	studioSvc, alchemySvc, widgetsSvc := makeDeps()
	bobApp, _ := newStudioAlchemyWidgetsTestApp(bobAuth, studioSvc, alchemySvc, widgetsSvc)

	if rec := invokeAgentGET(bobApp.getAgentStudioSnapshot, "/api/agent/v1/studio/snapshot"); rec.Code != http.StatusOK || studioSvc.lastAccountID != "account_bob" || studioSvc.lastOwnerActorID != "actor_bob" {
		t.Fatalf("bob studio snapshot: status=%d acct=%q actor=%q", rec.Code, studioSvc.lastAccountID, studioSvc.lastOwnerActorID)
	}
	if rec := invokeAgentGET(bobApp.getAgentAlchemyStatus, "/api/agent/v1/alchemy/status"); rec.Code != http.StatusOK || alchemySvc.lastOwnerActorID != "actor_bob" {
		t.Fatalf("bob alchemy status: status=%d actor=%q", rec.Code, alchemySvc.lastOwnerActorID)
	}
	if rec := invokeAgentGET(bobApp.listAgentPinnedWidgets, "/api/agent/v1/widgets"); rec.Code != http.StatusOK || widgetsSvc.lastOwnerActorID != "actor_bob" {
		t.Fatalf("bob widgets list: status=%d actor=%q", rec.Code, widgetsSvc.lastOwnerActorID)
	}
}

type fakeAgentPinnedWidgetsServiceWithMembership struct {
	*fakeAgentPinnedWidgetsService
	memberRooms map[string]bool
}

func (f *fakeAgentPinnedWidgetsServiceWithMembership) IsAgentActiveRoomMember(_ context.Context, _, _, roomID string) (bool, error) {
	return f.memberRooms[roomID], nil
}

func TestAgentPinnedWidgetsIncludeHTMLAndCrossRoomIsolation1258(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 16, 0, 0, 0, time.UTC)
	baseWidgets := map[string]pinnedwidget.Widget{
		"pwid_member": {
			ID:              "pwid_member",
			TenantID:        "tenant_1",
			OwnerActorID:    "actor_sponsor_1",
			SourceRoomID:    "room_member",
			SourceMessageID: "msg_member",
			Title:           "Sprint status from /Users/alice/My Projects/sprint",
			HTMLFragment:    "<div>CONFIDENTIAL from /Users/alice/private: OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop and ~/projects/prod/keys.env</div>",
			Summary: pinnedwidget.Summary{
				Headline:     "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload123.sig456 at /users/alice/code",
				UpdatedLabel: `Synced \\fileserver\finance\payroll.xlsx`,
				Metrics: []pinnedwidget.SummaryMetric{
					{Label: "Host /Users/alice/dev", Value: "whsec_SUPERSECRET999"},
				},
			},
			SizePreset:    pinnedwidget.SizePresetCompact,
			DesktopPinned: true,
			CreatedAt:     now,
			UpdatedAt:     now,
		},
		"pwid_secret_nonmember": {
			ID:              "pwid_secret_nonmember",
			TenantID:        "tenant_1",
			OwnerActorID:    "actor_sponsor_1",
			SourceRoomID:    "room_executive_secret_nonmember",
			SourceMessageID: "msg_secret",
			Title:           "Board M&A Acquisition Plan",
			HTMLFragment:    "<div>CONFIDENTIAL M&A from /Users/alice/private: OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop</div>",
			SizePreset:      pinnedwidget.SizePresetCompact,
			DesktopPinned:   true,
			CreatedAt:       now,
			UpdatedAt:       now,
		},
		"pwid_briefing_cross_room": {
			ID:              "pwid_briefing_cross_room",
			TenantID:        "tenant_1",
			OwnerActorID:    "actor_sponsor_1",
			SourceRoomID:    "room_member",
			SourceMessageID: "msg_brief",
			Title:           "Executive Briefing",
			HTMLFragment:    "<div>briefing</div>",
			Summary: pinnedwidget.Summary{
				Briefing: &pinnedwidget.Briefing{
					Days:    7,
					Seconds: 60,
					RoomIDs: []string{"room_member", "room_executive_secret_nonmember"},
				},
			},
			SizePreset:    pinnedwidget.SizePresetWide,
			DesktopPinned: true,
			CreatedAt:     now,
			UpdatedAt:     now,
		},
		"pwid_other_member_room": {
			ID:              "pwid_other_member_room",
			TenantID:        "tenant_1",
			OwnerActorID:    "actor_sponsor_1",
			SourceRoomID:    "room_other_joined",
			SourceMessageID: "msg_other",
			Title:           "Other Joined Room Card",
			HTMLFragment:    "<div>other room</div>",
			SizePreset:      pinnedwidget.SizePresetCompact,
			DesktopPinned:   false,
			CreatedAt:       now,
			UpdatedAt:       now,
		},
	}

	makeSvc := func() *fakeAgentPinnedWidgetsServiceWithMembership {
		cloned := make(map[string]pinnedwidget.Widget, len(baseWidgets))
		for k, v := range baseWidgets {
			cloned[k] = v
		}
		return &fakeAgentPinnedWidgetsServiceWithMembership{
			fakeAgentPinnedWidgetsService: &fakeAgentPinnedWidgetsService{widgets: cloned},
			memberRooms: map[string]bool{
				"room_member":       true,
				"room_other_joined": true,
			},
		}
	}

	// 1. Restricted contexts MUST reject ?include_html=true with 403 OPERATION_FORBIDDEN (#1258).
	restrictedCases := []struct {
		name string
		auth agentauth.Authorization
	}{
		{"general_agent", newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false)},
		{"task_context_alter_ego", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false)},
		{"read_only_sweep", newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false)},
		{"external_non_owner", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", true)},
	}
	for _, tc := range restrictedCases {
		t.Run("reject_include_html_"+tc.name, func(t *testing.T) {
			t.Parallel()
			tc.auth.RoomID = "room_member"
			app, _ := newStudioAlchemyWidgetsTestApp(tc.auth, nil, nil, makeSvc())
			rec := invokeAgentGET(app.listAgentPinnedWidgets, "/api/agent/v1/widgets?include_html=true")
			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s ?include_html=true status=%d want 403 body=%s", tc.name, rec.Code, rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "CONFIDENTIAL") || strings.Contains(rec.Body.String(), "sk-proj-") {
				t.Fatalf("%s ?include_html=true leaked widget content: %s", tc.name, rec.Body.String())
			}
		})
	}

	// 2. Bound General Agent without include_html only sees widgets whose SourceRoomID and Briefing.RoomIDs it belongs to.
	genAuth := newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false)
	genAuth.RoomID = "room_member"
	genApp, _ := newStudioAlchemyWidgetsTestApp(genAuth, nil, nil, makeSvc())
	genRec := invokeAgentGET(genApp.listAgentPinnedWidgets, "/api/agent/v1/widgets")
	if genRec.Code != http.StatusOK {
		t.Fatalf("general widgets list status=%d body=%s", genRec.Code, genRec.Body.String())
	}
	var genResp teamhubagentapi.AgentWidgetListResponse
	if err := json.Unmarshal(genRec.Body.Bytes(), &genResp); err != nil {
		t.Fatalf("decode general widgets list: %v", err)
	}
	if len(genResp.Items) != 2 || genResp.DesktopPinnedCount != 1 {
		t.Fatalf("general widgets list got %d items (desktop=%d), want 2 items (desktop=1): %+v", len(genResp.Items), genResp.DesktopPinnedCount, genResp.Items)
	}
	genBody := genRec.Body.String()
	for _, forbidden := range []string{
		"room_executive_secret_nonmember",
		"Board M&A Acquisition Plan",
		"Executive Briefing",
		"/Users/alice",
		"/users/alice",
		"fileserver",
		"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
		"whsec_SUPERSECRET999",
		"sk-proj-1234567890abcdefghijklmnop",
	} {
		if strings.Contains(genBody, forbidden) {
			t.Fatalf("general widgets list leaked %q: %s", forbidden, genBody)
		}
	}

	// 3. alter_ego Task scoped to room_member only sees widgets from room_member (not room_other_joined or non-member rooms).
	taskAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_1", false)
	taskAuth.RoomID = "room_member"
	taskApp, _ := newStudioAlchemyWidgetsTestApp(taskAuth, nil, nil, makeSvc())
	taskRec := invokeAgentGET(taskApp.listAgentPinnedWidgets, "/api/agent/v1/widgets")
	if taskRec.Code != http.StatusOK {
		t.Fatalf("task widgets list status=%d body=%s", taskRec.Code, taskRec.Body.String())
	}
	var taskResp teamhubagentapi.AgentWidgetListResponse
	if err := json.Unmarshal(taskRec.Body.Bytes(), &taskResp); err != nil {
		t.Fatalf("decode task widgets list: %v", err)
	}
	if len(taskResp.Items) != 1 || taskResp.Items[0].Id != "pwid_member" || taskResp.Items[0].HtmlFragment != nil {
		t.Fatalf("task widgets list expected only pwid_member without html_fragment, got %+v", taskResp.Items)
	}

	// 4. Fail-closed: General Agent without a room-membership checker sees zero widgets.
	noCheckerSvc := &fakeAgentPinnedWidgetsService{widgets: baseWidgets}
	noCheckerApp, _ := newStudioAlchemyWidgetsTestApp(genAuth, nil, nil, noCheckerSvc)
	noCheckerRec := invokeAgentGET(noCheckerApp.listAgentPinnedWidgets, "/api/agent/v1/widgets")
	if noCheckerRec.Code != http.StatusOK {
		t.Fatalf("fail-closed widgets list status=%d body=%s", noCheckerRec.Code, noCheckerRec.Body.String())
	}
	var noCheckerResp teamhubagentapi.AgentWidgetListResponse
	if err := json.Unmarshal(noCheckerRec.Body.Bytes(), &noCheckerResp); err != nil || len(noCheckerResp.Items) != 0 {
		t.Fatalf("fail-closed widgets list expected 0 items, got %+v err=%v", noCheckerResp, err)
	}

	// 5. Unrestricted AnotherMe can request ?include_html=true, and secrets + host paths are sanitized in HTML and metadata.
	metaAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	metaApp, _ := newStudioAlchemyWidgetsTestApp(metaAuth, nil, nil, makeSvc())
	metaRec := invokeAgentGET(metaApp.listAgentPinnedWidgets, "/api/agent/v1/widgets?include_html=true")
	if metaRec.Code != http.StatusOK {
		t.Fatalf("anotherme ?include_html=true status=%d body=%s", metaRec.Code, metaRec.Body.String())
	}
	metaBody := metaRec.Body.String()
	for _, forbidden := range []string{
		"sk-proj-1234567890abcdefghijklmnop",
		"/Users/alice",
		"/users/alice",
		"~/projects/prod/keys.env",
		"fileserver",
		"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
		"whsec_SUPERSECRET999",
	} {
		if strings.Contains(metaBody, forbidden) {
			t.Fatalf("anotherme ?include_html=true leaked %q: %s", forbidden, metaBody)
		}
	}
	var metaResp teamhubagentapi.AgentWidgetListResponse
	if err := json.Unmarshal(metaRec.Body.Bytes(), &metaResp); err != nil || len(metaResp.Items) != 4 {
		t.Fatalf("anotherme ?include_html=true expected 4 widgets, got %+v err=%v", metaResp, err)
	}
	foundMemberHTML := false
	for _, item := range metaResp.Items {
		if item.Id == "pwid_member" && item.HtmlFragment != nil && strings.Contains(*item.HtmlFragment, "[redacted-path]") && strings.Contains(*item.HtmlFragment, "[REDACTED]") {
			foundMemberHTML = true
		}
	}
	if !foundMemberHTML {
		t.Fatalf("expected sanitized html_fragment with placeholders on pwid_member: %s", metaBody)
	}
}
