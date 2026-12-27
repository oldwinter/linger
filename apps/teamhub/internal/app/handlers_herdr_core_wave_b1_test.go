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
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestHerdrCoreWaveB1SessionRepairAndPtyExhausted(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	p := testPrincipal("acct_b1", "tenant_b1", "actor_b1", "tok_b1", time.Now().Add(time.Hour))

	makeEngine := func(caller *fakeOwnerHerdrCoreCaller) *gin.Engine {
		application := &App{
			logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
			localComputers: caller,
			localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
				return agentruntimestate.LocalComputer{
					ComputerID:  "comp-1",
					DisplayName: "Dev Mac",
					Status:      "online",
					LastSeenAt:  &now,
					Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_b1", OwnerActorID: "actor_b1"},
				}, nil
			},
		}
		engine := gin.New()
		engine.POST("/api/v1/computers/:computerId/herdr-core/session/repair", func(c *gin.Context) {
			c.Set("request_id", "req-b1")
			c.Set(principalKey, p)
			application.repairHerdrCoreSession(c)
		})
		engine.POST("/api/v1/computers/:computerId/herdr-core/terminals", func(c *gin.Context) {
			c.Set("request_id", "req-b1")
			c.Set(principalKey, p)
			application.createHerdrCoreTerminal(c)
		})
		return engine
	}

	t.Run("session repair dispatches session_repair and returns 200", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			result: map[string]any{
				"repaired":           true,
				"handed_off_holders": 1,
				"login_session": map[string]any{
					"gui":                 true,
					"manager_name":        "Aqua",
					"retired_ssh_holders": 0,
				},
			},
		}
		engine := makeEngine(caller)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/session/repair", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		if caller.lastCall.ToolName != "session_repair" {
			t.Fatalf("tool=%q, want session_repair", caller.lastCall.ToolName)
		}
		if !strings.Contains(rec.Body.String(), `"repaired":true`) {
			t.Fatalf("unexpected body: %s", rec.Body.String())
		}
		var contractResp httpapi.HerdrCoreSessionRepairResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &contractResp); err != nil {
			t.Fatalf("failed to unmarshal OpenAPI HerdrCoreSessionRepairResponse: %v", err)
		}
		if !contractResp.Repaired || contractResp.LoginSession == nil || !contractResp.LoginSession.Gui {
			t.Fatalf("unexpected contract response: %+v", contractResp)
		}
	})

	t.Run("P2-4: unconfirmed_session and verification_failed HTTP 200 responses satisfy OpenAPI contract without login_session", func(t *testing.T) {
		for _, reason := range []string{"unconfirmed_session", "verification_failed"} {
			caller := &fakeOwnerHerdrCoreCaller{
				result: map[string]any{
					"repaired": false,
					"reason":   reason,
					"message":  "Could not confirm herdr-core session.",
				},
			}
			engine := makeEngine(caller)
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/session/repair", nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("reason=%s status=%d body=%s", reason, rec.Code, rec.Body.String())
			}
			var contractResp httpapi.HerdrCoreSessionRepairResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &contractResp); err != nil {
				t.Fatalf("reason=%s failed OpenAPI contract decode: %v", reason, err)
			}
			if contractResp.Repaired || contractResp.LoginSession != nil || contractResp.Reason == nil || *contractResp.Reason != reason {
				t.Fatalf("reason=%s unexpected contract response: %+v", reason, contractResp)
			}
		}

		// P1-1 tail: unverified_holders_skipped HTTP 200 response with Aqua login_session
		// also conforms strictly to the OpenAPI HerdrCoreSessionRepairResponse schema.
		skippedCaller := &fakeOwnerHerdrCoreCaller{
			result: map[string]any{
				"repaired": false,
				"reason":   "unverified_holders_skipped",
				"message":  "herdr-core is in Aqua, but 1 pre-restart retired SSH holder(s) lacked verified identity fingerprints and were skipped without signaling.",
				"login_session": map[string]any{
					"gui":                 true,
					"manager_name":        "Aqua",
					"retired_ssh_holders": 0,
				},
			},
		}
		engine := makeEngine(skippedCaller)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/session/repair", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("unverified_holders_skipped status=%d body=%s", rec.Code, rec.Body.String())
		}
		var skippedResp httpapi.HerdrCoreSessionRepairResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &skippedResp); err != nil {
			t.Fatalf("unverified_holders_skipped failed OpenAPI contract decode: %v", err)
		}
		if skippedResp.Repaired || skippedResp.Reason == nil || *skippedResp.Reason != "unverified_holders_skipped" || skippedResp.LoginSession == nil || !skippedResp.LoginSession.Gui {
			t.Fatalf("unexpected unverified_holders_skipped contract response: %+v", skippedResp)
		}
	})

	t.Run("session repair maps non_gui_session to 409 HERDR_CORE_NON_GUI_SESSION", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			err: &roomagent.LocalComputerToolError{Code: "non_gui_session", Message: "host is Background"},
		}
		engine := makeEngine(caller)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/session/repair", nil))
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"HERDR_CORE_NON_GUI_SESSION"`) {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("session repair maps cooldown to 429 HERDR_CORE_REPAIR_COOLDOWN", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			err: &roomagent.LocalComputerToolError{Code: "cooldown", Message: "retry in 45s"},
		}
		engine := makeEngine(caller)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/session/repair", nil))
		if rec.Code != http.StatusTooManyRequests || !strings.Contains(rec.Body.String(), `"HERDR_CORE_REPAIR_COOLDOWN"`) {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("session repair maps unsupported_platform to 501 HERDR_CORE_SESSION_REPAIR_UNSUPPORTED", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			err: &roomagent.LocalComputerToolError{Code: "unsupported_platform", Message: "macOS only"},
		}
		engine := makeEngine(caller)
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/session/repair", nil))
		if rec.Code != http.StatusNotImplemented || !strings.Contains(rec.Body.String(), `"HERDR_CORE_SESSION_REPAIR_UNSUPPORTED"`) {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})

	t.Run("create terminal maps pty_exhausted to 503 pty_exhausted", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			err: &roomagent.LocalComputerToolError{
				Code:    "pty_exhausted",
				Message: "Host PTY limit reached (430/511 PTYs in use; safety reserve 102).",
			},
		}
		engine := makeEngine(caller)
		req := httptest.NewRequest(
			http.MethodPost,
			"/api/v1/computers/comp-1/herdr-core/terminals",
			strings.NewReader(`{"argv":["zsh"]}`),
		)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), `"pty_exhausted"`) || !strings.Contains(rec.Body.String(), "430/511") {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
	})
}
