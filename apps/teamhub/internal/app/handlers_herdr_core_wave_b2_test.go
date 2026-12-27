package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestHerdrCoreWaveB2ConversationSubagentImageAndStream(t *testing.T) {
	t.Parallel()
	const (
		validImageName = "a1b2c3d4e5f60718293a4b5c6d7e8f90.png"
		samplePNGB64   = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	)

	now := time.Now().UTC()

	newTestApp := func(caller *fakeOwnerHerdrCoreCaller, actorID string) (*App, *gin.Engine) {
		a := &App{
			logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
			localComputers: caller,
			localComputerGetter: func(_ context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
				return agentruntimestate.LocalComputer{
					ComputerID:  computerID,
					DisplayName: "Dev Mac",
					Status:      "online",
					LastSeenAt:  &now,
					Owner: agentruntimestate.LocalComputerOwner{
						TenantID:     "tenant-1",
						OwnerActorID: "actor-owner",
					},
				}, nil
			},
		}
		engine := gin.New()
		inject := func(c *gin.Context) {
			c.Set("request_id", "req-b2")
			if actorID != "" {
				c.Set(principalKey, testPrincipal("acct-1", "tenant-1", actorID, "tok-1", time.Now().Add(time.Hour)))
			} else {
				c.Set(principalKey, principal{})
			}
			c.Next()
		}
		engine.GET("/api/v1/computers/:computerId/herdr-core/terminal/conversation", inject, a.getHerdrCoreTerminalConversation)
		engine.GET("/api/v1/computers/:computerId/herdr-core/terminal/conversation/subagent", inject, a.getHerdrCoreTerminalSubagentConversation)
		engine.GET("/api/v1/computers/:computerId/herdr-core/image/:name", inject, a.getHerdrCoreImage)
		engine.GET("/api/v1/computers/:computerId/herdr-core/terminal/conversation/stream", inject, a.streamHerdrCoreTerminalConversation)
		return a, engine
	}

	t.Run("conversation endpoint decodes cleanly against OpenAPI schema for supported=true and supported=false", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			result: map[string]any{
				"supported":  true,
				"agent":      "claude",
				"session_id": "2ce5e415-0000-4000-8000-000000000001",
				"start":      1048576,
				"end":        1122304,
				"has_more":   true,
				"items": []any{
					map[string]any{
						"id":   "1048576.0",
						"kind": "tool",
						"time": "2026-12-25T04:00:00Z",
						"text": "foo.ts (+3 -1)",
						"images": []any{
							map[string]any{
								"name": validImageName,
								"url":  "/api/v1/computers/comp-1/herdr-core/image/" + validImageName,
								"mime": "image/png",
							},
						},
						"tool": map[string]any{
							"id":      "toolu_1",
							"name":    "Edit",
							"summary": "foo.ts (+3 -1)",
							"done":    true,
						},
					},
				},
				"todos": []any{
					map[string]any{"content": "Ship B2", "status": "in_progress", "active_form": "Shipping B2"},
				},
				"queued": []any{
					map[string]any{"id": "q1", "text": "Next check"},
				},
				"settings": map[string]any{
					"model":           "claude-opus-4-6",
					"effort":          "high",
					"permission_mode": "ask",
					"context_tokens":  48210,
					"git_branch":      "main",
				},
				"pending_subagents": []any{
					map[string]any{"tool_id": "toolu_9", "role": "research", "running": true},
				},
			},
		}
		_, engine := newTestApp(caller, "actor-owner")
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/terminal/conversation?address=t1&before=2000&limit=60", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		var decoded httpapi.HerdrCoreConversationPageResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
			t.Fatalf("OpenAPI decode failed: %v", err)
		}
		if !decoded.Supported || decoded.Agent == nil || *decoded.Agent != httpapi.HerdrCoreConversationAgentV2Claude || len(decoded.Items) != 1 || !decoded.HasMore {
			t.Fatalf("unexpected decoded response: %+v", decoded)
		}
		if caller.lastCall.ToolName != "conversation" {
			t.Fatalf("tool=%q, want conversation", caller.lastCall.ToolName)
		}

		// supported=false response must also decode cleanly into OpenAPI schema.
		caller.result = map[string]any{
			"supported": false,
			"start":     0,
			"end":       0,
			"has_more":  false,
			"items":     []any{},
		}
		rec2 := httptest.NewRecorder()
		engine.ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/terminal/conversation?address=t1", nil))
		if rec2.Code != http.StatusOK {
			t.Fatalf("supported=false status=%d body=%s", rec2.Code, rec2.Body.String())
		}
		var unsupported httpapi.HerdrCoreConversationPageResponse
		if err := json.Unmarshal(rec2.Body.Bytes(), &unsupported); err != nil {
			t.Fatalf("OpenAPI decode unsupported failed: %v", err)
		}
		if unsupported.Supported || len(unsupported.Items) != 0 {
			t.Fatalf("unexpected unsupported response: %+v", unsupported)
		}
	})

	t.Run("subagent endpoint dispatches conversation_subagent and rejects traversal tool_id", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			result: map[string]any{"supported": true, "agent": "agy", "start": 0, "end": 42, "has_more": false, "items": []any{}},
		}
		_, engine := newTestApp(caller, "actor-owner")

		badRec := httptest.NewRecorder()
		engine.ServeHTTP(badRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/terminal/conversation/subagent?address=t1&tool_id=..%2Fsecret", nil))
		if badRec.Code != http.StatusBadRequest {
			t.Fatalf("traversal tool_id status=%d, want 400", badRec.Code)
		}

		okRec := httptest.NewRecorder()
		engine.ServeHTTP(okRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/terminal/conversation/subagent?address=t1&tool_id=toolu_9&limit=30", nil))
		if okRec.Code != http.StatusOK || caller.lastCall.ToolName != "conversation_subagent" {
			t.Fatalf("subagent ok status=%d tool=%q body=%s", okRec.Code, caller.lastCall.ToolName, okRec.Body.String())
		}
	})

	t.Run("image endpoint enforces authz, strict regex validation, and exact headers", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{
			result: map[string]any{
				"name":        validImageName,
				"mime":        "image/png",
				"data_base64": samplePNGB64,
			},
		}
		_, engineOwner := newTestApp(caller, "actor-owner")

		// Invalid/traversal image names rejected with 400 or 404 before dispatching.
		for _, bad := range []string{"bad.png", "a1b2c3d4e5f60718293a4b5c6d7e8f90.svg", "..%2Fsecret.png", "..secret.png"} {
			rec := httptest.NewRecorder()
			engineOwner.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+bad, nil))
			if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
				t.Fatalf("bad image %q status=%d, want 400 or 404", bad, rec.Code)
			}
		}

		// Non-owner forbidden (403) and unauthenticated rejected (401).
		_, engineOther := newTestApp(caller, "actor-intruder")
		forbRec := httptest.NewRecorder()
		engineOther.ServeHTTP(forbRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+validImageName, nil))
		if forbRec.Code != http.StatusForbidden {
			t.Fatalf("non-owner image status=%d, want 403", forbRec.Code)
		}

		_, engineAnon := newTestApp(caller, "")
		anonRec := httptest.NewRecorder()
		engineAnon.ServeHTTP(anonRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+validImageName, nil))
		if anonRec.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated image status=%d, want 401", anonRec.Code)
		}

		// Owner gets exact bytes and security headers.
		okRec := httptest.NewRecorder()
		engineOwner.ServeHTTP(okRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+validImageName, nil))
		if okRec.Code != http.StatusOK {
			t.Fatalf("owner image status=%d body=%s", okRec.Code, okRec.Body.String())
		}
		if ct := okRec.Header().Get("Content-Type"); ct != "image/png" {
			t.Fatalf("Content-Type=%q, want image/png", ct)
		}
		if nosniff := okRec.Header().Get("X-Content-Type-Options"); nosniff != "nosniff" {
			t.Fatalf("X-Content-Type-Options=%q, want nosniff", nosniff)
		}
		if cc := okRec.Header().Get("Cache-Control"); cc != "private, max-age=3600" {
			t.Fatalf("Cache-Control=%q, want private, max-age=3600", cc)
		}
		wantBytes, _ := base64.StdEncoding.DecodeString(samplePNGB64)
		if okRec.Body.String() != string(wantBytes) {
			t.Fatalf("image bytes mismatch")
		}

		// Independent 8 MiB decode limit: reject payloads exceeding 8 MiB before decoding,
		// while permitting an exact 8 MiB payload.
		oversizedOneByte := base64.StdEncoding.EncodeToString(make([]byte, herdrCoreMaxImageBytes+1))
		caller.result = map[string]any{
			"name":        validImageName,
			"mime":        "image/png",
			"data_base64": oversizedOneByte,
		}
		overRec := httptest.NewRecorder()
		engineOwner.ServeHTTP(overRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+validImageName, nil))
		if overRec.Code != http.StatusBadGateway {
			t.Fatalf("oversized image (+1B) status=%d, want 502 body=%s", overRec.Code, overRec.Body.String())
		}

		hugeRaw := strings.Repeat("A", base64.StdEncoding.EncodedLen(herdrCoreMaxImageBytes)+4)
		caller.result = map[string]any{
			"name":        validImageName,
			"mime":        "image/png",
			"data_base64": hugeRaw,
		}
		hugeRec := httptest.NewRecorder()
		engineOwner.ServeHTTP(hugeRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+validImageName, nil))
		if hugeRec.Code != http.StatusBadGateway {
			t.Fatalf("huge oversized image status=%d, want 502 body=%s", hugeRec.Code, hugeRec.Body.String())
		}

		exactLimit := base64.StdEncoding.EncodeToString(make([]byte, herdrCoreMaxImageBytes))
		caller.result = map[string]any{
			"name":        validImageName,
			"mime":        "image/png",
			"data_base64": exactLimit,
		}
		exactRec := httptest.NewRecorder()
		engineOwner.ServeHTTP(exactRec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/image/"+validImageName, nil))
		if exactRec.Code != http.StatusOK || exactRec.Body.Len() != herdrCoreMaxImageBytes {
			t.Fatalf("exact 8 MiB image status=%d len=%d, want 200 and %d", exactRec.Code, exactRec.Body.Len(), herdrCoreMaxImageBytes)
		}
	})

	t.Run("conversation SSE stream forwards ordered frames from upstream WS relay", func(t *testing.T) {
		upgrader := websocket.Upgrader{}
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			_ = conn.WriteJSON(map[string]any{"type": "items", "data": map[string]any{"agent": "claude", "start": 0, "end": 50, "has_more": false, "items": []any{}}})
			_ = conn.WriteJSON(map[string]any{"type": "todos", "data": map[string]any{"todos": []any{map[string]any{"content": "Step 1", "status": "done"}}}})
			_ = conn.WriteJSON(map[string]any{"type": "tick", "data": map[string]any{"offset": 50}})
		}))
		defer upstream.Close()

		a, engine := newTestApp(&fakeOwnerHerdrCoreCaller{}, "actor-owner")
		a.cfg.NodeServicesURL = upstream.URL
		a.cfg.NodeServicesInternalToken = "secret-signing-key"

		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/terminal/conversation/stream?address=t1&from=0", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("stream status=%d body=%s", rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		if !strings.Contains(body, "event: items\n") || !strings.Contains(body, "event: todos\n") || !strings.Contains(body, "event: tick\n") {
			t.Fatalf("missing expected SSE events in body:\n%s", body)
		}
	})
}
