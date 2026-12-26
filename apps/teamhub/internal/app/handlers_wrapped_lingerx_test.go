package app

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wrappedlingerx"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubWrappedLingerXService struct {
	summary   wrappedlingerx.Summary
	err       error
	lastInput wrappedlingerx.QueryInput
	called    bool
}

func (s *stubWrappedLingerXService) GetSummary(_ context.Context, input wrappedlingerx.QueryInput) (wrappedlingerx.Summary, error) {
	s.called = true
	s.lastInput = input
	if s.err != nil {
		return wrappedlingerx.Summary{}, s.err
	}
	return s.summary, nil
}

func newWrappedTestContext(targetURL, pathTenantID, sessionTenantID, humanActorID string, params httpapi.GetTenantWrappedSummaryParams) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, targetURL, nil)
	c.Params = gin.Params{{Key: "tenantId", Value: pathTenantID}}
	c.Set("request_id", "req_test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acc_1",
			HumanTenantID: sessionTenantID,
			HumanActorID:  humanActorID,
		},
	})
	c.Set(contractParamsKey, params)
	return c, rec
}

func TestGetTenantWrappedSummaryEnforcesTenantIsolation(t *testing.T) {
	t.Parallel()
	stub := &stubWrappedLingerXService{}
	a := &App{wrappedLingerX: stub}

	c, rec := newWrappedTestContext("/v0/tenants/ten_other/wrapped", "ten_other", "ten_mine", "act_mine", httpapi.GetTenantWrappedSummaryParams{})
	a.getTenantWrappedSummary(c)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 for cross-tenant request", rec.Code)
	}
	if stub.called {
		t.Fatal("wrapped service must not be invoked for cross-tenant request")
	}
}

func TestGetTenantWrappedSummarySuccessAndHeaders(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	period := httpapi.WrappedPeriod30d
	year := 2026
	tzName := "America/New_York"
	tz := 300

	stub := &stubWrappedLingerXService{
		summary: wrappedlingerx.Summary{
			Meta: wrappedlingerx.Meta{
				Period:            wrappedlingerx.Period30d,
				Year:              2026,
				AvailableYears:    []int{2026},
				GeneratedAt:       now,
				ActiveDays:        12,
				LongestStreakDays: 6,
				TotalEvents:       42,
				Coverage:          wrappedlingerx.Coverage{HasMessages: true},
			},
			Rhythm: wrappedlingerx.Rhythm{
				TotalMessages:  30,
				HourlyActivity: make([]int, 24),
				TopActions:     []wrappedlingerx.TopAction{},
			},
			Crew: wrappedlingerx.Crew{
				ActiveAgentsCount: 2,
				TopAgents:         []wrappedlingerx.TopAgent{{ID: "ag_1", Name: "Another Me", Role: "anotherme", Count: 18}},
				TimelineLabels:    []string{"11-17"},
				TimelineCounts:    []int{5},
				Archetype:         wrappedlingerx.Archetype{ID: "night_architect"},
			},
			LocalAutonomy: wrappedlingerx.LocalAutonomy{
				TopModels:             []wrappedlingerx.TopModel{},
				TopAutomations:        []wrappedlingerx.TopAutomation{},
				AutomationSuccessRate: nil,
				EnabledSkillsCount:    5,
				ChannelsUsed:          []wrappedlingerx.ChannelFact{},
			},
			Fingerprint: wrappedlingerx.Fingerprint{
				Seed:               2.345,
				RecommendedPalette: "crimson",
			},
			Story: &wrappedlingerx.StoryData{
				DailyActivity: []wrappedlingerx.DailyActivity{{Day: "2026-12-10", TotalEvents: 14, UserMessages: 5, AgentEvents: 9}},
				Devices:       []wrappedlingerx.Device{{ID: "comp_1", Label: "MacBook Pro", Kind: wrappedlingerx.DeviceKindLaptop, Status: "online"}},
				AgentFlows:    []wrappedlingerx.AgentFlow{{FromName: "Another Me", ToName: "Reviewer", Count: 6}},
				TotalTokens:   128000,
			},
		},
	}
	a := &App{wrappedLingerX: stub}

	c, rec := newWrappedTestContext(
		"/v0/tenants/ten_1/wrapped?period=30d&year=2026&tz=America/New_York&tzOffsetMinutes=300",
		"ten_1", "ten_1", "act_human",
		httpapi.GetTenantWrappedSummaryParams{Period: &period, Year: &year, Tz: &tzName, TzOffsetMinutes: &tz},
	)
	a.getTenantWrappedSummary(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if stub.lastInput.TenantID != "ten_1" || stub.lastInput.Period != "30d" || stub.lastInput.TimeZone != "America/New_York" || stub.lastInput.TZOffsetMinutes != 300 {
		t.Fatalf("unexpected forwarded input: %+v", stub.lastInput)
	}

	var decoded httpapi.WrappedSummaryResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if decoded.Meta.ActiveDays != 12 || decoded.Crew.ActiveAgentsCount != 2 || len(decoded.Rhythm.HourlyActivity) != 24 {
		t.Fatalf("unexpected decoded payload: %+v", decoded)
	}
	if decoded.LocalAutonomy.AutomationSuccessRate != nil {
		t.Fatalf("expected nil automationSuccessRate when no terminal outcomes exist, got %v", *decoded.LocalAutonomy.AutomationSuccessRate)
	}
	if decoded.LocalAutonomy.EnabledSkillsCount != 5 {
		t.Fatalf("enabledSkillsCount = %d, want 5", decoded.LocalAutonomy.EnabledSkillsCount)
	}
	if decoded.Story == nil || decoded.Story.TotalTokens != 128000 || len(decoded.Story.Devices) != 1 || len(decoded.Story.DailyActivity) != 1 {
		t.Fatalf("unexpected decoded Story: %+v", decoded.Story)
	}
}

func TestGetTenantWrappedSummaryInvalidInputMapsTo400(t *testing.T) {
	t.Parallel()
	stub := &stubWrappedLingerXService{
		err: fmt.Errorf("%w: bad year", wrappedlingerx.ErrInvalidInput),
	}
	a := &App{wrappedLingerX: stub}

	c, rec := newWrappedTestContext("/v0/tenants/ten_1/wrapped", "ten_1", "ten_1", "act_human", httpapi.GetTenantWrappedSummaryParams{})
	a.getTenantWrappedSummary(c)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
}
