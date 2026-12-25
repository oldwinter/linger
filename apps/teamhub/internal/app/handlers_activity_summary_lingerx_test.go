package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/activitysummary"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubActivitySummaryRooms struct {
	room store.Room
	err  error
}

func (s stubActivitySummaryRooms) AuthorizedRoom(_ context.Context, _, _ string) (store.Room, error) {
	return s.room, s.err
}

type stubActivitySummaryService struct {
	lastInput activitysummary.BatchInput
	out       activitysummary.BatchOutput
	err       error
}

func (s *stubActivitySummaryService) Batch(_ context.Context, input activitysummary.BatchInput) (activitysummary.BatchOutput, error) {
	s.lastInput = input
	return s.out, s.err
}

func (s *stubActivitySummaryService) Close() {}

func runActivitySummaryHandler(
	t *testing.T,
	roomID string,
	body string,
	rooms activitySummaryRoomAuthorizer,
	svc activitySummaryService,
) *httptest.ResponseRecorder {
	t.Helper()
	gin.SetMode(gin.TestMode)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Params = gin.Params{{Key: "roomId", Value: roomID}}
	c.Request = httptest.NewRequest(http.MethodPost, "/v0/rooms/"+roomID+"/activity-group-summaries/batch", strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("request_id", "test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acc_1",
			HumanTenantID: "tenant_1",
			HumanActorID:  "human_1",
		},
	})
	application := &App{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	application.serveBatchActivityGroupSummaries(c, rooms, svc)
	return w
}

func TestBatchActivityGroupSummariesHandlerAuthValidationAndResponse(t *testing.T) {
	// Unauthorized room returns 404.
	w404 := runActivitySummaryHandler(t, "room_secret", `{"items":[]}`, stubActivitySummaryRooms{err: pgx.ErrNoRows}, &stubActivitySummaryService{})
	if w404.Code != http.StatusNotFound {
		t.Fatalf("non-member room status=%d, want 404", w404.Code)
	}

	// Cross-tenant room returns 404 from spaceHuman guard.
	wCross := runActivitySummaryHandler(t, "room_other", `{"items":[]}`, stubActivitySummaryRooms{
		room: store.Room{ID: "room_other", TenantID: "tenant_other"},
	}, &stubActivitySummaryService{})
	if wCross.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant room status=%d, want 404", wCross.Code)
	}

	// Invalid entry kind returns 400.
	wBad := runActivitySummaryHandler(t, "room_1", `{"items":[{"segment_key":"linger:abcd","entries":[{"id":"e1","kind":"bogus"}]}]}`, stubActivitySummaryRooms{
		room: store.Room{ID: "room_1", TenantID: "tenant_1"},
	}, &stubActivitySummaryService{})
	if wBad.Code != http.StatusBadRequest {
		t.Fatalf("invalid entry kind status=%d, want 400", wBad.Code)
	}

	// Valid batch forwards scoped identity and encodes summaries + pending.
	svc := &stubActivitySummaryService{
		out: activitysummary.BatchOutput{
			Summaries: map[string]activitysummary.Summary{
				"linger:f5ae7ce76d1ae8bf": {
					Zh:    "\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u5e76\u66f4\u65b0\u914d\u7f6e",
					En:    "Checked login timeout and updated config",
					Model: "local/fast",
				},
			},
			Pending: []string{"linger:1111222233334444"},
		},
	}
	payload := `{"items":[{"segment_key":"linger:f5ae7ce76d1ae8bf","entries":[{"id":"msg-1","kind":"agent_progress","actor":"Scout","subject":"Checked login timeout"}]},{"segment_key":"linger:1111222233334444","entries":[{"id":"msg-3","kind":"background_task","subject":"Run tests","status":"completed"}]}]}`
	wOK := runActivitySummaryHandler(t, "room_1", payload, stubActivitySummaryRooms{
		room: store.Room{ID: "room_1", TenantID: "tenant_1"},
	}, svc)
	if wOK.Code != http.StatusOK {
		t.Fatalf("valid batch status=%d body=%s", wOK.Code, wOK.Body.String())
	}
	if svc.lastInput.TenantID != "tenant_1" || svc.lastInput.RoomID != "room_1" || svc.lastInput.OwnerActorID != "human_1" {
		t.Fatalf("unexpected scoped input: %+v", svc.lastInput)
	}
	var resp httpapi.ActivityGroupSummaryBatchResponse
	if err := json.Unmarshal(wOK.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Summaries["linger:f5ae7ce76d1ae8bf"].En != "Checked login timeout and updated config" {
		t.Fatalf("unexpected summaries: %+v", resp.Summaries)
	}
	if len(resp.Pending) != 1 || resp.Pending[0] != "linger:1111222233334444" {
		t.Fatalf("unexpected pending: %+v", resp.Pending)
	}
}

func TestSnapshotHasLoadedLocalPiModel(t *testing.T) {
	if snapshotHasLoadedLocalPiModel(json.RawMessage(`{"available":false,"models":[{"state":"loaded","pi_model":"localmodels/qwen"}]}`)) {
		t.Fatal("unavailable snapshot must return false")
	}
	if snapshotHasLoadedLocalPiModel(json.RawMessage(`{"available":true,"models":[{"state":"idle","pi_model":"localmodels/qwen"}]}`)) {
		t.Fatal("idle-only snapshot must return false")
	}
	if !snapshotHasLoadedLocalPiModel(json.RawMessage(`{"available":true,"models":[{"state":"loaded","pi_model":"localmodels/qwen"}]}`)) {
		t.Fatal("loaded local model must return true")
	}
}
