package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/juryverdict"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func sampleJuryVerdictPayload(summary string) string {
	body, _ := json.Marshal(map[string]any{
		"verdict_card": map[string]any{
			"schema_version": 1,
			"debate_id":      "debate_1",
			"topic":          "Adopt <script>alert(1)</script>?",
			"jury_mode":      "single_local_multi_persona",
			"summary":        summary,
			"verdict_label":  "consensus",
			"tallies": map[string]int{
				"support": 2,
				"caution": 0,
				"oppose":  0,
				"abstain": 0,
			},
			"jurors": []map[string]any{
				{
					"persona_id": "pragmatic_architect",
					"name":       "Pragmatic Architect",
					"role_label": "Architect",
					"model_id":   "qwen3.5-9b",
					"provider":   "local",
					"stance":     "support",
					"light":      "green",
					"headline":   "Looks solid.",
					"latency_ms": 420,
				},
			},
			"consensus":              []string{"Keep 24 GB guard enabled"},
			"divergences":            []any{},
			"recommended_next_steps": []string{"Proceed"},
			"rounds_completed":       1,
			"total_tokens":           300,
			"budget_exhausted":       false,
			"parse_mode":             "structured",
			"memory_guard": map[string]any{
				"constrained_24gb":            true,
				"max_active_debates":          1,
				"effective_concurrency":       1,
				"active_local_model_id":       "qwen3.5-9b",
				"multi_local_blocked":         true,
				"shared_prefix_cache_enabled": true,
				"estimated_kv_delta_mib":      128,
			},
			"details_collapsed_by_default": true,
			"created_at":                   "2026-12-07T15:00:00Z",
		},
	})
	return string(body)
}

func newJuryVerdictTestContext(body, idempKey string) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	req := httptest.NewRequest(http.MethodPost, "/v0/rooms/room_1/jury-verdicts", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if idempKey != "" {
		req.Header.Set("Idempotency-Key", idempKey)
	}
	c.Request = req
	c.Params = gin.Params{{Key: "roomId", Value: "room_1"}}
	c.Set("request_id", "req_jury")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_1",
			HumanTenantID: "ten_1",
			HumanActorID:  "actor_1",
		},
	})
	return c, rec
}

func TestPostRoomJuryVerdictCommitsSingleEscapedCard(t *testing.T) {
	orig := createJuryVerdictMessage
	t.Cleanup(func() { createJuryVerdictMessage = orig })

	var capturedReq httpapi.MessageCreateRequest
	var capturedKey string
	committedMsg, _ := json.Marshal(httpapi.Message{
		Id:         "message_jury_1",
		RoomId:     "room_1",
		TenantId:   "ten_1",
		CreatedAt:  time.Date(2026, 12, 7, 15, 0, 1, 0, time.UTC),
		RawMessage: "[Jury · CONSENSUS]",
		Segments:   []httpapi.MessageSegment{},
	})

	createJuryVerdictMessage = func(*App) juryVerdictMessageCreator {
		return func(_ context.Context, accountID, roomID string, req httpapi.MessageCreateRequest, _ collaboration.MessageContent, key string) (idempotency.Result, error) {
			if accountID != "acct_1" || roomID != "room_1" {
				t.Fatalf("unexpected account/room: %s/%s", accountID, roomID)
			}
			capturedReq = req
			capturedKey = key
			return idempotency.Result{Status: http.StatusCreated, Body: committedMsg}, nil
		}
	}

	app := &App{}
	c, rec := newJuryVerdictTestContext(sampleJuryVerdictPayload("Proceed with single card."), "idem_jury_001")
	app.postRoomJuryVerdict(c)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing security headers: %v", rec.Header())
	}
	if capturedKey != "jury_verdict:idem_jury_001" {
		t.Fatalf("unexpected idempotency key: %s", capturedKey)
	}
	if len(capturedReq.Segments) != 2 {
		t.Fatalf("expected 2 segments (text + html_fragment), got %d", len(capturedReq.Segments))
	}
	frag, err := capturedReq.Segments[1].AsHtmlFragmentSegment()
	if err != nil {
		t.Fatalf("second segment is not html_fragment: %v", err)
	}
	if strings.Contains(frag.Html, "<script>alert(1)</script>") {
		t.Fatal("rendered jury HTML leaked unescaped script tag")
	}

	// Secret scanning blocks 422 before hitting collaboration service.
	synthetic := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)
	c, rec = newJuryVerdictTestContext(sampleJuryVerdictPayload("key="+synthetic), "idem_jury_002")
	app.postRoomJuryVerdict(c)
	if rec.Code != http.StatusUnprocessableEntity || !strings.Contains(rec.Body.String(), "SENSITIVE_VERDICT_BLOCKED") {
		t.Fatalf("secret status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Oversized body rejected with 413.
	giant := `{"verdict_card":{"summary":"` + strings.Repeat("a", juryverdict.MaxRequestBytes+10) + `"}}`
	c, rec = newJuryVerdictTestContext(giant, "idem_jury_003")
	app.postRoomJuryVerdict(c)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status=%d want 413", rec.Code)
	}

	// Missing Room maps to 404.
	createJuryVerdictMessage = func(*App) juryVerdictMessageCreator {
		return func(context.Context, string, string, httpapi.MessageCreateRequest, collaboration.MessageContent, string) (idempotency.Result, error) {
			return idempotency.Result{}, pgx.ErrNoRows
		}
	}
	c, rec = newJuryVerdictTestContext(sampleJuryVerdictPayload("ok"), "idem_jury_004")
	app.postRoomJuryVerdict(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing room status=%d want 404", rec.Code)
	}
}
