package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestGetLiveStudioSnapshotAuthzAndSerialization(t *testing.T) {
	fixedNow := time.Date(2026, 12, 5, 9, 30, 0, 0, time.UTC)
	prevNow := studioNow
	prevLoader := loadLiveStudioSnapshot
	studioNow = func() time.Time { return fixedNow }
	t.Cleanup(func() {
		studioNow = prevNow
		loadLiveStudioSnapshot = prevLoader
	})

	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	// 1. Missing session returns 401 UNAUTHENTICATED.
	cUnauth, recUnauth := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/studio/snapshot",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		store.GetActiveSessionRow{},
	)
	a.getLiveStudioSnapshot(cUnauth)
	if recUnauth.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d want 401 (body=%s)", recUnauth.Code, recUnauth.Body.String())
	}

	// 2. Cross-tenant request returns 404 NOT_FOUND.
	cOther, recOther := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_other/studio/snapshot",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_other"}},
		session,
	)
	a.getLiveStudioSnapshot(cOther)
	if recOther.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404 (body=%s)", recOther.Code, recOther.Body.String())
	}

	// 3. Empty tenant returns 200 with non-null JSON arrays.
	loadLiveStudioSnapshot = func(context.Context, *App, string, string, string) (httpapi.LiveStudioSnapshotResponse, error) {
		return httpapi.LiveStudioSnapshotResponse{}, nil
	}
	cEmpty, recEmpty := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/studio/snapshot",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.getLiveStudioSnapshot(cEmpty)
	if recEmpty.Code != http.StatusOK {
		t.Fatalf("empty snapshot status=%d want 200 (body=%s)", recEmpty.Code, recEmpty.Body.String())
	}
	if recEmpty.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", recEmpty.Header().Get("Cache-Control"))
	}
	bodyEmpty := recEmpty.Body.String()
	if strings.Contains(bodyEmpty, ":null") {
		t.Fatalf("snapshot must never serialize null slices: %s", bodyEmpty)
	}
	if !strings.Contains(bodyEmpty, `"agents":[]`) || !strings.Contains(bodyEmpty, `"handoff_edges":[]`) {
		t.Fatalf("expected empty JSON arrays in snapshot: %s", bodyEmpty)
	}

	// 4. Populated snapshot serializes lighting, agent entries, and edges cleanly.
	resetAt := fixedNow.Add(30 * time.Minute)
	loadLiveStudioSnapshot = func(context.Context, *App, string, string, string) (httpapi.LiveStudioSnapshotResponse, error) {
		return studio.BuildSnapshot(studio.SnapshotInput{
			Now: fixedNow,
			Agents: []studio.AgentProfile{
				{ActorID: "actor_1", DisplayName: "Architect", AvatarKey: "figure:fox:356B70", Role: "Architect"},
				{ActorID: "actor_2", DisplayName: "Builder"},
			},
			QuotaWaits: []studio.QuotaWaitSignal{
				{AgentActorID: "actor_1", ResetAt: &resetAt, Reason: "Cooling down", OccurredAt: fixedNow},
			},
			RecentHandoffs: []studio.HandoffSignal{
				{FromActorID: "actor_1", ToActorID: "actor_2", RoomID: "room_1", Label: "Implement PR-03A", OccurredAt: fixedNow.Add(-2 * time.Minute)},
			},
		}), nil
	}
	cPop, recPop := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/studio/snapshot",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.getLiveStudioSnapshot(cPop)
	if recPop.Code != http.StatusOK {
		t.Fatalf("populated snapshot status=%d want 200 (body=%s)", recPop.Code, recPop.Body.String())
	}
	var resp httpapi.LiveStudioSnapshotResponse
	if err := json.Unmarshal(recPop.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode snapshot response: %v", err)
	}
	if resp.StudioLighting != httpapi.StudioLightingNightQuotaWait {
		t.Fatalf("studio_lighting=%q want night_quota_wait", resp.StudioLighting)
	}
	if resp.QuotaResetAt == nil || !resp.QuotaResetAt.Equal(resetAt) {
		t.Fatalf("quota_reset_at=%v want %v", resp.QuotaResetAt, resetAt)
	}
	if len(resp.Agents) != 2 || resp.Agents[0].State != httpapi.StudioAgentStateWaitingQuota {
		t.Fatalf("unexpected agents payload: %+v", resp.Agents)
	}
	if len(resp.HandoffEdges) != 1 || resp.HandoffEdges[0].Kind != httpapi.LiveStudioHandoffEdgeKindRecentHandoff {
		t.Fatalf("unexpected handoff_edges payload: %+v", resp.HandoffEdges)
	}
}

func TestGetLiveStudioTimelapseValidationRedactionAndZeroOmission(t *testing.T) {
	fixedNow := time.Date(2026, 12, 5, 8, 0, 0, 0, time.UTC)
	prevNow := studioNow
	prevLoader := loadLiveStudioTimelapse
	studioNow = func() time.Time { return fixedNow }
	t.Cleanup(func() {
		studioNow = prevNow
		loadLiveStudioTimelapse = prevLoader
	})

	a := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	buildRouter := func(sess store.GetActiveSessionRow) *gin.Engine {
		router := gin.New()
		router.Use(func(c *gin.Context) {
			c.Set("request_id", "req_studio_test")
			if sess.AccountID != "" {
				c.Set(principalKey, principal{Session: sess})
			}
			c.Next()
		})
		router.GET(
			"/v0/tenants/:tenantId/studio/timelapse",
			bindContractParams(reflect.TypeOf(httpapi.GetLiveStudioTimelapseParams{}), a.writeContractParamError),
			a.getLiveStudioTimelapse,
		)
		return router
	}

	// 1. Unauthenticated returns 401.
	unauthRouter := buildRouter(store.GetActiveSessionRow{})
	rec := httptest.NewRecorder()
	unauthRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/ten_1/studio/timelapse", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated status=%d want 401", rec.Code)
	}

	router := buildRouter(session)

	// 2. Cross-tenant returns 404.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/ten_other/studio/timelapse", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404", rec.Code)
	}

	// 3. Invalid query params return 400 INVALID_REQUEST (malformed, from > to, window > 72h).
	for _, badPath := range []string{
		"/v0/tenants/ten_1/studio/timelapse?from=not-a-timestamp",
		"/v0/tenants/ten_1/studio/timelapse?redact=maybe",
		"/v0/tenants/ten_1/studio/timelapse?from=2026-12-05T09:00:00Z&to=2026-12-05T08:00:00Z",
		"/v0/tenants/ten_1/studio/timelapse?from=2026-12-01T00:00:00Z&to=2026-12-05T08:00:00Z",
	} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, badPath, nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("GET %s status=%d want 400 (body=%s)", badPath, rec.Code, rec.Body.String())
		}
	}

	// 4. Default query uses last 12h window, redact=true, non-null events array, and omits local_savings_usd when zero.
	var capturedStart, capturedEnd time.Time
	var capturedRedact bool
	loadLiveStudioTimelapse = func(_ context.Context, _ *App, _, _, _ string, windowStart, windowEnd time.Time, redact bool) (httpapi.LiveStudioTimelapseResponse, error) {
		capturedStart = windowStart
		capturedEnd = windowEnd
		capturedRedact = redact
		zero := float32(0)
		return httpapi.LiveStudioTimelapseResponse{
			WindowStart: windowStart,
			WindowEnd:   windowEnd,
			Redacted:    redact,
			Summary: httpapi.LiveStudioTimelapseSummary{
				LocalSavingsUsd: &zero, // handler must defensively strip <= 0
			},
			Events: nil, // handler must normalize nil slice to []
		}, nil
	}

	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/ten_1/studio/timelapse", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("default timelapse status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if !capturedRedact {
		t.Fatalf("default redact=%v want true", capturedRedact)
	}
	if !capturedEnd.Equal(fixedNow) || !capturedStart.Equal(fixedNow.Add(-12*time.Hour)) {
		t.Fatalf("default window=[%v, %v] want [%v, %v]", capturedStart, capturedEnd, fixedNow.Add(-12*time.Hour), fixedNow)
	}
	body := rec.Body.String()
	if strings.Contains(body, "local_savings_usd") {
		t.Fatalf("zero local_savings_usd must be omitted from JSON: %s", body)
	}
	if !strings.Contains(body, `"events":[]`) || strings.Contains(body, ":null") {
		t.Fatalf("expected non-null empty events array in JSON: %s", body)
	}

	// 5. Explicit redact=false passes through and emits both label and redacted_label.
	loadLiveStudioTimelapse = func(_ context.Context, _ *App, _, _, _ string, windowStart, windowEnd time.Time, redact bool) (httpapi.LiveStudioTimelapseResponse, error) {
		return studio.BuildTimelapse(studio.TimelapseInput{
			WindowStart: windowStart,
			WindowEnd:   windowEnd,
			Now:         fixedNow,
			Redact:      redact,
			Agents:      []studio.AgentProfile{{ActorID: "actor_1", DisplayName: "Atlas"}},
			WorkItems: []studio.WorkItemSignal{
				{
					ID:               "wi_1",
					Title:            "Ship live studio projection",
					State:            "resolved",
					AssigneeActorIDs: []string{"actor_1"},
					UpdatedAt:        windowStart.Add(2 * time.Hour),
				},
			},
		}), nil
	}

	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v0/tenants/ten_1/studio/timelapse?from=2026-12-04T20:00:00Z&to=2026-12-05T08:00:00Z&redact=false", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("unredacted timelapse status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	var resp httpapi.LiveStudioTimelapseResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode timelapse response: %v", err)
	}
	if resp.Redacted {
		t.Fatalf("redacted=true want false")
	}
	if len(resp.Events) != 1 {
		t.Fatalf("len(events)=%d want 1", len(resp.Events))
	}
	if !strings.Contains(resp.Events[0].Label, "Ship live studio projection") {
		t.Fatalf("label=%q want work item title", resp.Events[0].Label)
	}
	if resp.Events[0].RedactedLabel != "Atlas wrapped up a task" {
		t.Fatalf("redacted_label=%q want %q", resp.Events[0].RedactedLabel, "Atlas wrapped up a task")
	}
	if strings.Contains(rec.Body.String(), "local_savings_usd") {
		t.Fatalf("absent local_savings_usd must be omitted from JSON: %s", rec.Body.String())
	}
}
