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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubPinnedWidgetService struct {
	outlineFn func(string, string, string, time.Time, *pinnedwidget.Briefing) ([]string, error)
	listFn    func(ctx context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error)
	getFn     func(ctx context.Context, tenantID, ownerActorID, widgetID string) (pinnedwidget.Widget, error)
	createFn  func(ctx context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error)
	updateFn  func(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error)
	deleteFn  func(ctx context.Context, tenantID, ownerActorID, widgetID string, expected *time.Time) error
}

func (s *stubPinnedWidgetService) List(ctx context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error) {
	return s.listFn(ctx, tenantID, ownerActorID)
}

func (s *stubPinnedWidgetService) Get(ctx context.Context, tenantID, ownerActorID, widgetID string) (pinnedwidget.Widget, error) {
	if s.getFn != nil {
		return s.getFn(ctx, tenantID, ownerActorID, widgetID)
	}
	return pinnedwidget.Widget{}, pinnedwidget.ErrNotFound
}

func (s *stubPinnedWidgetService) Create(ctx context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error) {
	return s.createFn(ctx, tenantID, ownerActorID, input)
}

func (s *stubPinnedWidgetService) GenerateLivePanel(context.Context, string, string, pinnedwidget.GenerateInput, agentpackage.PreviewCompleter) (pinnedwidget.Widget, error) {
	return pinnedwidget.Widget{}, pinnedwidget.ErrNotFound
}

func (s *stubPinnedWidgetService) Update(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error) {
	return s.updateFn(ctx, tenantID, ownerActorID, widgetID, input)
}

func (s *stubPinnedWidgetService) Delete(ctx context.Context, tenantID, ownerActorID, widgetID string, expected *time.Time) error {
	return s.deleteFn(ctx, tenantID, ownerActorID, widgetID, expected)
}

func (s *stubPinnedWidgetService) ReplyBlock(context.Context, string, string, string, pinnedwidget.BlockReplyInput, agentpackage.PreviewCompleter) (pinnedwidget.Widget, pinnedwidget.LivePanelBlockReply, bool, error) {
	return pinnedwidget.Widget{}, pinnedwidget.LivePanelBlockReply{}, false, pinnedwidget.ErrNotFound
}

func (s *stubPinnedWidgetService) MarkRefreshed(context.Context, string, string, string, time.Time, string, string, *pinnedwidget.LivePanelSpec) (pinnedwidget.Widget, error) {
	return pinnedwidget.Widget{}, pinnedwidget.ErrNotFound
}

func (s *stubPinnedWidgetService) CreateShare(context.Context, string, string, string, pinnedwidget.CreateShareInput) (pinnedwidget.PanelShare, error) {
	return pinnedwidget.PanelShare{}, pinnedwidget.ErrNotFound
}

func (s *stubPinnedWidgetService) ListShares(context.Context, string, string, string) ([]pinnedwidget.PanelShare, error) {
	return nil, nil
}

func (s *stubPinnedWidgetService) RevokeShare(context.Context, string, string, string, string) error {
	return pinnedwidget.ErrShareNotFound
}

func (s *stubPinnedWidgetService) ReadShareByToken(context.Context, string) (pinnedwidget.SharedPanelRecord, error) {
	return pinnedwidget.SharedPanelRecord{}, pinnedwidget.ErrShareNotFound
}

func newPinnedWidgetTestContext(method, path, body, tenantParam, widgetParam, sessionTenant, sessionActor string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req
	params := gin.Params{{Key: "tenantId", Value: tenantParam}}
	if widgetParam != "" {
		params = append(params, gin.Param{Key: "widgetId", Value: widgetParam})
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

func TestPinnedWidgetsHandlersCRUDAndSecurityHeaders(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 7, 14, 30, 0, 0, time.UTC)
	sample := pinnedwidget.Widget{
		ID:              "pinned_widget_1",
		TenantID:        "ten_1",
		OwnerActorID:    "actor_1",
		SourceRoomID:    "room_1",
		SourceMessageID: "msg_1",
		Title:           "Sprint Gauge",
		HTMLFragment:    "<div>80%</div>",
		Summary: pinnedwidget.Summary{
			Headline:     "Healthy",
			Metrics:      []pinnedwidget.SummaryMetric{{Label: "Done", Value: "80%", Tone: "positive"}},
			UpdatedLabel: "now",
		},
		SizePreset:    pinnedwidget.SizePresetMedium,
		DesktopPinned: true,
		CreatedAt:     now,
		UpdatedAt:     now,
	}

	app := &App{
		pinnedWidgets: &stubPinnedWidgetService{
			listFn: func(_ context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error) {
				if tenantID != "ten_1" || ownerActorID != "actor_1" {
					t.Fatalf("unexpected scope %s/%s", tenantID, ownerActorID)
				}
				return pinnedwidget.ListResult{
					Items:              []pinnedwidget.Widget{sample},
					MaxWidgets:         pinnedwidget.MaxWidgetsPerOwner,
					MaxDesktopPinned:   pinnedwidget.MaxDesktopPinnedPerOwner,
					DesktopPinnedCount: 1,
				}, nil
			},
			createFn: func(_ context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error) {
				if tenantID != "ten_1" || ownerActorID != "actor_1" || input.Title != "Sprint Gauge" {
					t.Fatalf("unexpected create args: %+v", input)
				}
				return sample, nil
			},
			updateFn: func(_ context.Context, _, _, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error) {
				if widgetID != "pinned_widget_1" || input.SizePreset == nil || *input.SizePreset != "wide" {
					t.Fatalf("unexpected update args: id=%s input=%+v", widgetID, input)
				}
				out := sample
				out.SizePreset = pinnedwidget.SizePresetWide
				return out, nil
			},
			deleteFn: func(_ context.Context, _, _, widgetID string, expected *time.Time) error {
				if widgetID != "pinned_widget_1" || expected != nil {
					return pinnedwidget.ErrNotFound
				}
				return nil
			},
		},
	}

	// GET list
	c, rec := newPinnedWidgetTestContext(http.MethodGet, "/v0/tenants/ten_1/pinned-widgets", "", "ten_1", "", "ten_1", "actor_1")
	app.listPinnedWidgets(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers: %v", rec.Header())
	}
	var listResp httpapi.PinnedWidgetListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listResp.Items) != 1 || listResp.DesktopPinnedCount != 1 || listResp.MaxWidgets != 20 || listResp.MaxDesktopPinned != 3 {
		t.Fatalf("unexpected list response: %+v", listResp)
	}

	// Cross-tenant isolation returns 404 without invoking service.
	c, rec = newPinnedWidgetTestContext(http.MethodGet, "/v0/tenants/ten_other/pinned-widgets", "", "ten_other", "", "ten_1", "actor_1")
	app.listPinnedWidgets(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant list status=%d want 404", rec.Code)
	}

	// POST create -> 201
	createBody := `{"source_room_id":"room_1","source_message_id":"msg_1","title":"Sprint Gauge","html_fragment":"<div>80%</div>","size_preset":"medium","desktop_pinned":true}`
	c, rec = newPinnedWidgetTestContext(http.MethodPost, "/v0/tenants/ten_1/pinned-widgets", createBody, "ten_1", "", "ten_1", "actor_1")
	app.createPinnedWidget(c)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", rec.Code, rec.Body.String())
	}

	// PATCH update -> 200
	c, rec = newPinnedWidgetTestContext(http.MethodPatch, "/v0/tenants/ten_1/pinned-widgets/pinned_widget_1", `{"size_preset":"wide"}`, "ten_1", "pinned_widget_1", "ten_1", "actor_1")
	app.updatePinnedWidget(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("update status=%d body=%s", rec.Code, rec.Body.String())
	}

	// DELETE -> 204
	c, rec = newPinnedWidgetTestContext(http.MethodDelete, "/v0/tenants/ten_1/pinned-widgets/pinned_widget_1", "", "ten_1", "pinned_widget_1", "ten_1", "actor_1")
	c.Set(contractParamsKey, httpapi.DeletePinnedWidgetParams{})
	app.deletePinnedWidget(c)
	c.Writer.WriteHeaderNow()
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete status=%d want 204", rec.Code)
	}
}

func TestPinnedWidgetsHandlerErrorMappingAndPayloadLimit(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{"invalid", pinnedwidget.ErrInvalidInput, http.StatusBadRequest, "INVALID_REQUEST"},
		{"too_large", pinnedwidget.ErrPayloadTooLarge, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE"},
		{"sensitive", pinnedwidget.ErrSensitiveSummary, http.StatusUnprocessableEntity, "SENSITIVE_SUMMARY_BLOCKED"},
		{"source_missing", pinnedwidget.ErrSourceNotFound, http.StatusNotFound, "SOURCE_MESSAGE_NOT_FOUND"},
		{"not_found", pinnedwidget.ErrNotFound, http.StatusNotFound, "PINNED_WIDGET_NOT_FOUND"},
		{"cloud_cap", pinnedwidget.ErrWidgetLimitReached, http.StatusConflict, "PINNED_WIDGET_LIMIT_REACHED"},
		{"desktop_cap", pinnedwidget.ErrDesktopPinLimitReached, http.StatusConflict, "DESKTOP_PIN_LIMIT_REACHED"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			app := &App{
				pinnedWidgets: &stubPinnedWidgetService{
					createFn: func(context.Context, string, string, pinnedwidget.CreateInput) (pinnedwidget.Widget, error) {
						return pinnedwidget.Widget{}, tc.err
					},
				},
			}
			c, rec := newPinnedWidgetTestContext(
				http.MethodPost,
				"/v0/tenants/ten_1/pinned-widgets",
				`{"source_room_id":"r1","source_message_id":"m1","title":"T","html_fragment":"<p>x</p>"}`,
				"ten_1", "", "ten_1", "actor_1",
			)
			app.createPinnedWidget(c)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if !bytes.Contains(rec.Body.Bytes(), []byte(tc.wantCode)) {
				t.Fatalf("body=%s missing code %s", rec.Body.String(), tc.wantCode)
			}
		})
	}

	// Body exceeding maxPinnedWidgetRequestBytes returns 413.
	app := &App{pinnedWidgets: &stubPinnedWidgetService{}}
	giant := `{"source_room_id":"r1","source_message_id":"m1","title":"T","html_fragment":"` + strings.Repeat("a", maxPinnedWidgetRequestBytes+10) + `"}`
	c, rec := newPinnedWidgetTestContext(http.MethodPost, "/v0/tenants/ten_1/pinned-widgets", giant, "ten_1", "", "ten_1", "actor_1")
	app.createPinnedWidget(c)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized request status=%d want 413", rec.Code)
	}
}

func (s *stubPinnedWidgetService) Outline(_ context.Context, tenant, owner, id string, version time.Time, preview *pinnedwidget.Briefing) ([]string, error) {
	return s.outlineFn(tenant, owner, id, version, preview)
}

func TestPinnedBriefingRequiresCurrentOutlineAndAccess(t *testing.T) {
	t.Parallel()
	revoked := false
	app := &App{pinnedWidgets: &stubPinnedWidgetService{outlineFn: func(tenant, owner, id string, version time.Time, preview *pinnedwidget.Briefing) ([]string, error) {
		if tenant != "ten" || owner != "owner" || id != "card" || version.Nanosecond() != 123456000 {
			t.Fatal("incorrect scope or version")
		}
		if revoked {
			return nil, pinnedwidget.ErrSourceNotFound
		}
		if preview != nil && preview.Seconds != 45 {
			t.Fatal("lost preview settings")
		}
		return []string{"Build passed."}, nil
	}}}
	call := func(fields string, status int) httpapi.PinnedBriefingResponse {
		t.Helper()
		c, rec := newPinnedWidgetTestContext("POST", "/briefing", `{"expected_updated_at":"2026-12-12T00:00:00.123456Z",`+fields+`}`, "ten", "card", "ten", "owner")
		app.renderPinnedBriefing(c)
		if rec.Code != status {
			t.Fatalf("got %d, want %d: %s", rec.Code, status, rec.Body.String())
		}
		var out httpapi.PinnedBriefingResponse
		if status == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatal(err)
			}
		} else if strings.Contains(rec.Body.String(), "Build passed") {
			t.Fatal("leaked text on failure")
		}
		return out
	}
	preview := call(`"preview":{"days":7,"seconds":45,"room_ids":["room"]}`, 200)
	if len(preview.Outline) != 1 || preview.AudioBase64 != nil || preview.OutlineId == "" {
		t.Fatal(preview)
	}
	call(`"audio_index":0`, 400)
	call(`"outline_id":"stale","audio_index":0`, 409)
	call(`"outline_id":"`+preview.OutlineId+`","audio_index":1`, 400)
	call(`"outline_id":"`+preview.OutlineId+`","preview":{},"audio_index":0`, 400)
	revoked = true
	call(`"outline_id":"`+preview.OutlineId+`","audio_index":0`, 404)
}

func TestPinnedWidgetDeleteRouteVersion(t *testing.T) {
	t.Parallel()
	const at = "2026-12-12T00:00:00.123456Z"
	version := time.Date(2026, 12, 12, 0, 0, 0, 123456000, time.UTC)
	for _, tc := range []struct {
		name, tenant, query string
		status              int
		called              bool
	}{
		{"legacy", "ten", "", 204, true},
		{"current", "ten", "?expected_updated_at=" + at, 204, true},
		{"offset", "ten", "?expected_updated_at=2026-12-12T08:00:00.123456%2B08:00", 204, true},
		{"stale", "ten", "?expected_updated_at=2026-12-12T00:00:00Z", 409, true},
		{"invalid", "ten", "?expected_updated_at=oops", 400, false},
		{"empty", "ten", "?expected_updated_at=", 400, false},
		{"date only", "ten", "?expected_updated_at=2026-12-12", 400, false},
		{"bad escape", "ten", "?expected_updated_at=%xx", 400, false},
		{"duplicate", "ten", "?expected_updated_at=" + at + "&expected_updated_at=" + at, 400, false},
		{"no tenant access", "other", "?expected_updated_at=" + at, 404, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			called := false
			app := &App{pinnedWidgets: &stubPinnedWidgetService{deleteFn: func(_ context.Context, tenant, owner, id string, expected *time.Time) error {
				called = true
				if tenant != "ten" || owner != "owner" || id != "card" || (expected == nil) != (tc.query == "") {
					t.Fatalf("wrong scope or version: %s/%s/%s %v", tenant, owner, id, expected)
				}
				if expected != nil && !expected.Equal(version) {
					return pinnedwidget.ErrConflict
				}
				return nil
			}}}
			engine := gin.New()
			engine.Use(func(c *gin.Context) { c.Set("request_id", "req_test") })
			for _, r := range app.publicRoutes() {
				if r.method != http.MethodDelete || r.path != "/v0/tenants/:tenantId/pinned-widgets/:widgetId" {
					continue
				}
				// Supply only the session, exercising the production route binder and handler.
				r.handlers[0] = func(c *gin.Context) {
					c.Set(principalKey, principal{Session: store.GetActiveSessionRow{AccountID: "account", HumanTenantID: "ten", HumanActorID: "owner"}})
				}
				mountRouteGroup(engine, routeGroup{paramError: app.writeContractParamError, routes: []contractRoute{r}})
			}
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v0/tenants/"+tc.tenant+"/pinned-widgets/card"+tc.query, nil))
			if rec.Code != tc.status || called != tc.called {
				t.Fatalf("status=%d, called=%t, body=%s", rec.Code, called, rec.Body.String())
			}
			if tc.status == 409 && !strings.Contains(rec.Body.String(), "PINNED_WIDGET_CONFLICT") {
				t.Fatalf("body=%s", rec.Body.String())
			}
		})
	}
}
