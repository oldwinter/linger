package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubLifeAlchemyService struct {
	overviewFn           func(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error)
	generateFn           func(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.GenerateTicketInput) (lifealchemy.Ticket, error)
	updateTicketFn       func(ctx context.Context, tenantID, ownerActorID, ticketID string, input lifealchemy.UpdateTicketInput) (lifealchemy.Ticket, error)
	flashbackActionFn    func(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.FlashbackActionInput) (lifealchemy.FlashbackActionResult, error)
	undercurrentActionFn func(ctx context.Context, tenantID, ownerActorID, experimentID string, input lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error)
}

func (s *stubLifeAlchemyService) GetOverview(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error) {
	return s.overviewFn(ctx, tenantID, ownerActorID, input)
}

func (s *stubLifeAlchemyService) GenerateTicket(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.GenerateTicketInput) (lifealchemy.Ticket, error) {
	return s.generateFn(ctx, tenantID, ownerActorID, input)
}

func (s *stubLifeAlchemyService) UpdateTicket(ctx context.Context, tenantID, ownerActorID, ticketID string, input lifealchemy.UpdateTicketInput) (lifealchemy.Ticket, error) {
	return s.updateTicketFn(ctx, tenantID, ownerActorID, ticketID, input)
}

func (s *stubLifeAlchemyService) RecordFlashbackAction(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.FlashbackActionInput) (lifealchemy.FlashbackActionResult, error) {
	return s.flashbackActionFn(ctx, tenantID, ownerActorID, input)
}

func (s *stubLifeAlchemyService) ApplyUndercurrentAction(ctx context.Context, tenantID, ownerActorID, experimentID string, input lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error) {
	return s.undercurrentActionFn(ctx, tenantID, ownerActorID, experimentID, input)
}

func newLifeAlchemyTestContext(method, path, body, tenantParam, idParamKey, idParamVal, sessionTenant, sessionActor string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	params := gin.Params{{Key: "tenantId", Value: tenantParam}}
	if idParamKey != "" {
		params = append(params, gin.Param{Key: idParamKey, Value: idParamVal})
	}
	c.Params = params
	c.Set("request_id", "req_test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_1",
			HumanTenantID: sessionTenant,
			HumanActorID:  sessionActor,
		},
	})
	return c, rec
}

func TestLifeAlchemyOverviewDefaultsToRedactedAndSetsSecurityHeaders(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC)
	var seenInput lifealchemy.OverviewInput
	var seenTenant, seenOwner string
	app := &App{
		lifeAlchemy: &stubLifeAlchemyService{
			overviewFn: func(_ context.Context, tenantID, ownerActorID string, input lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error) {
				seenTenant = tenantID
				seenOwner = ownerActorID
				seenInput = input
				return lifealchemy.OverviewResult{
					ReferenceDay:  "2026-12-07",
					Redacted:      input.Redact,
					SamplePreview: true,
					MaxTickets:    lifealchemy.MaxTicketsPerOwner,
					Tickets:       []lifealchemy.Ticket{lifealchemy.BuildSampleTicket(tenantID, ownerActorID, now)},
					Undercurrent: lifealchemy.UndercurrentSummary{
						Status:       lifealchemy.StatusCollecting,
						EvidenceDays: 5,
						RequiredDays: 14,
					},
				}, nil
			},
		},
	}

	c, rec := newLifeAlchemyTestContext(http.MethodGet, "/v0/tenants/ten_1/life-alchemy/overview", "", "ten_1", "", "", "ten_1", "act_human")
	c.Set(contractParamsKey, httpapi.GetLifeAlchemyOverviewParams{})
	app.getLifeAlchemyOverview(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
	if seenTenant != "ten_1" || seenOwner != "act_human" {
		t.Fatalf("unexpected owner binding: %s / %s", seenTenant, seenOwner)
	}
	if !seenInput.Redact || seenInput.Months != lifealchemy.DefaultOverviewMonths {
		t.Fatalf("expected default redact=true and months=6, got %+v", seenInput)
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers: %v", rec.Header())
	}
	var payload httpapi.LifeAlchemyOverviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !payload.Redacted || !payload.SamplePreview || payload.Undercurrent.Status != httpapi.LifeUndercurrentStatusCollecting || payload.Undercurrent.EvidenceDays != 5 {
		t.Fatalf("unexpected payload: %+v", payload)
	}
}

func TestLifeAlchemyRejectsCrossTenantAccess(t *testing.T) {
	t.Parallel()
	called := false
	app := &App{
		lifeAlchemy: &stubLifeAlchemyService{
			overviewFn: func(context.Context, string, string, lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error) {
				called = true
				return lifealchemy.OverviewResult{}, nil
			},
		},
	}

	c, rec := newLifeAlchemyTestContext(http.MethodGet, "/v0/tenants/ten_other/life-alchemy/overview", "", "ten_other", "", "", "ten_mine", "act_mine")
	c.Set(contractParamsKey, httpapi.GetLifeAlchemyOverviewParams{})
	app.getLifeAlchemyOverview(c)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404", rec.Code)
	}
	if called {
		t.Fatal("service must not be invoked for cross-tenant request")
	}
}

func TestLifeAlchemyErrorMappingsAndPayloadLimits(t *testing.T) {
	t.Parallel()
	app := &App{
		lifeAlchemy: &stubLifeAlchemyService{
			generateFn: func(_ context.Context, tenantID, ownerActorID string, input lifealchemy.GenerateTicketInput) (lifealchemy.Ticket, error) {
				if !input.Redact {
					t.Fatal("generate should default redact=true")
				}
				return lifealchemy.BuildSampleTicket(tenantID, ownerActorID, time.Now().UTC()), nil
			},
			updateTicketFn: func(context.Context, string, string, string, lifealchemy.UpdateTicketInput) (lifealchemy.Ticket, error) {
				return lifealchemy.Ticket{}, lifealchemy.ErrSensitiveInput
			},
			undercurrentActionFn: func(context.Context, string, string, string, lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error) {
				return lifealchemy.UndercurrentExperiment{}, lifealchemy.ErrUndercurrentLocked
			},
			flashbackActionFn: func(_ context.Context, _, _ string, input lifealchemy.FlashbackActionInput) (lifealchemy.FlashbackActionResult, error) {
				return lifealchemy.FlashbackActionResult{
					SourceRef:     input.SourceRef,
					Action:        input.Action,
					FlashbackDate: "2026-12-07",
					SavedToPocket: input.Action == lifealchemy.FlashbackActionSaveNote,
				}, nil
			},
		},
	}

	// Empty body allowed for POST /tickets/generate (defaults to current month, redact=true).
	cGen, recGen := newLifeAlchemyTestContext(http.MethodPost, "/v0/tenants/ten_1/life-alchemy/tickets/generate", "", "ten_1", "", "", "ten_1", "act_1")
	app.generateLifeAlchemyTicket(cGen)
	if recGen.Code != http.StatusOK {
		t.Fatalf("generate empty body status=%d want 200 body=%s", recGen.Code, recGen.Body.String())
	}

	// Secret pasted into flipped_note returns 422.
	cUpd, recUpd := newLifeAlchemyTestContext(http.MethodPatch, "/v0/tenants/ten_1/life-alchemy/tickets/lt_1", `{"flipped_note":"sk-proj-secret"}`, "ten_1", "ticketId", "lt_1", "ten_1", "act_1")
	app.updateLifeAlchemyTicket(cUpd)
	if recUpd.Code != http.StatusUnprocessableEntity {
		t.Fatalf("sensitive note status=%d want 422", recUpd.Code)
	}

	// Trying an undercurrent before 14 evidence days returns 409.
	cAct, recAct := newLifeAlchemyTestContext(http.MethodPost, "/v0/tenants/ten_1/life-alchemy/undercurrents/lue_1/action", `{"action":"try"}`, "ten_1", "experimentId", "lue_1", "ten_1", "act_1")
	app.applyLifeAlchemyUndercurrentAction(cAct)
	if recAct.Code != http.StatusConflict {
		t.Fatalf("locked undercurrent status=%d want 409", recAct.Code)
	}

	// Oversized request returns 413.
	huge := `{"flipped_note":"` + strings.Repeat("x", maxLifeAlchemyRequestBytes+64) + `"}`
	cBig, recBig := newLifeAlchemyTestContext(http.MethodPatch, "/v0/tenants/ten_1/life-alchemy/tickets/lt_1", huge, "ten_1", "ticketId", "lt_1", "ten_1", "act_1")
	app.updateLifeAlchemyTicket(cBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status=%d want 413", recBig.Code)
	}

	// Flashback save_note action succeeds with no-store header.
	cFb, recFb := newLifeAlchemyTestContext(http.MethodPost, "/v0/tenants/ten_1/life-alchemy/flashback/action", `{"source_ref":"pocket_note:2026-11-01","action":"save_note","note_excerpt":"Keep mornings light"}`, "ten_1", "", "", "ten_1", "act_1")
	app.recordLifeAlchemyFlashbackAction(cFb)
	if recFb.Code != http.StatusOK {
		t.Fatalf("flashback action status=%d want 200 body=%s", recFb.Code, recFb.Body.String())
	}
	if recFb.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing no-store header on flashback action")
	}
}

func TestLifeAlchemyMutedUndercurrentOverviewAndUnmuteAction(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 7, 15, 0, 0, 0, time.UTC)
	var seenAction string
	var seenExperimentID string

	app := &App{
		lifeAlchemy: &stubLifeAlchemyService{
			overviewFn: func(_ context.Context, tenantID, ownerActorID string, input lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error) {
				return lifealchemy.OverviewResult{
					ReferenceDay:  "2026-12-07",
					Redacted:      input.Redact,
					SamplePreview: false,
					MaxTickets:    lifealchemy.MaxTicketsPerOwner,
					Tickets:       []lifealchemy.Ticket{lifealchemy.BuildSampleTicket(tenantID, ownerActorID, now)},
					Undercurrent: lifealchemy.UndercurrentSummary{
						Status:            lifealchemy.StatusMuted,
						EvidenceDays:      9,
						RequiredDays:      14,
						MutedExperimentID: "lue_muted_1",
					},
				}, nil
			},
			undercurrentActionFn: func(_ context.Context, _, _, experimentID string, input lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error) {
				seenExperimentID = experimentID
				seenAction = input.Action
				return lifealchemy.UndercurrentExperiment{
					ID:           experimentID,
					PatternKey:   "weekly_rhythm_peak",
					Title:        "Tuesdays carry the densest trace",
					Hypothesis:   "Calm observation.",
					EvidenceDays: 9,
					RequiredDays: 14,
					Status:       lifealchemy.StatusCollecting,
					UpdatedAt:    now,
				}, nil
			},
		},
	}

	cOverview, recOverview := newLifeAlchemyTestContext(http.MethodGet, "/v0/tenants/ten_1/life-alchemy/overview", "", "ten_1", "", "", "ten_1", "act_human")
	cOverview.Set(contractParamsKey, httpapi.GetLifeAlchemyOverviewParams{})
	app.getLifeAlchemyOverview(cOverview)
	if recOverview.Code != http.StatusOK {
		t.Fatalf("overview status=%d want 200 body=%s", recOverview.Code, recOverview.Body.String())
	}
	var overviewPayload httpapi.LifeAlchemyOverviewResponse
	if err := json.Unmarshal(recOverview.Body.Bytes(), &overviewPayload); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	if overviewPayload.Undercurrent.Status != httpapi.LifeUndercurrentStatusMuted ||
		overviewPayload.Undercurrent.Experiment != nil ||
		overviewPayload.Undercurrent.MutedExperimentId == nil ||
		*overviewPayload.Undercurrent.MutedExperimentId != "lue_muted_1" {
		t.Fatalf("unexpected muted undercurrent payload: %+v", overviewPayload.Undercurrent)
	}

	cUnmute, recUnmute := newLifeAlchemyTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/life-alchemy/undercurrents/lue_muted_1/action",
		`{"action":"unmute"}`,
		"ten_1",
		"experimentId",
		"lue_muted_1",
		"ten_1",
		"act_human",
	)
	app.applyLifeAlchemyUndercurrentAction(cUnmute)
	if recUnmute.Code != http.StatusOK {
		t.Fatalf("unmute status=%d want 200 body=%s", recUnmute.Code, recUnmute.Body.String())
	}
	if seenExperimentID != "lue_muted_1" || seenAction != lifealchemy.UndercurrentActionUnmute {
		t.Fatalf("unexpected action call: id=%q action=%q", seenExperimentID, seenAction)
	}
	var expPayload httpapi.LifeUndercurrentExperiment
	if err := json.Unmarshal(recUnmute.Body.Bytes(), &expPayload); err != nil {
		t.Fatalf("decode unmute response: %v", err)
	}
	if expPayload.Status != httpapi.LifeUndercurrentStatusCollecting || expPayload.StartedAt != nil || expPayload.EndsAt != nil {
		t.Fatalf("unexpected restored experiment: %+v", expPayload)
	}
}
