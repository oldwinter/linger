package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
)

type testCompactResolver struct{ runtime string }

func (r testCompactResolver) RoomCompactionTarget(_ context.Context, account, room, actor string) (collaboration.RoomCompactionTarget, error) {
	if account != "owner" || room != "room-a" || actor != "actor-a" {
		return collaboration.RoomCompactionTarget{}, pgx.ErrNoRows
	}
	if r.runtime == "archived" {
		return collaboration.RoomCompactionTarget{}, collaboration.ErrRoomArchived
	}
	target := collaboration.RoomCompactionTarget{RoomID: "host-room", AgentID: "agent-a", Runtime: r.runtime, Model: "model-a", Window: 32768}
	if r.runtime == "pi" {
		target.Window = 131072
		target.ComputerID = "computer-a"
		target.TenantID = "tenant-a"
		target.SponsorID = "sponsor-a"
	}
	return target, nil
}

func TestRoomContextCompact(t *testing.T) {
	t.Parallel()
	const compact = `{"agent_actor_id":"actor-a","action":"compact"}`
	const configure = `{"agent_actor_id":"actor-a","action":"configure","threshold_percent":75,"model":"model-a"}`
	for _, tt := range []struct {
		name, account, runtime, body, upstream string
		code                                   int
		want                                   string
	}{
		{"unauthorized", "other", "codex", compact, "", 404, "NOT_FOUND"},
		{"wrong agent", "owner", "codex", strings.Replace(compact, "actor-a", "actor-b", 1), "", 404, "NOT_FOUND"},
		{"archived compact", "owner", "archived", compact, "", 409, "ROOM_ARCHIVED"},
		{"archived configure", "owner", "archived", configure, "", 409, "ROOM_ARCHIVED"},
		{"suspended threshold", "owner", "codex", configure, "suspended", 200, "suspended"},
		{"idle", "owner", "codex", compact, "compacted", 200, "compacted"},
		{"running", "owner", "claude", compact, "busy", 200, "busy"},
		{"stale", "owner", "pi", compact, "unavailable", 200, "unavailable"},
		{"idle threshold", "owner", "antigravity", configure, "configured", 200, "configured"},
		{"old model", "owner", "codex", strings.Replace(configure, "model-a", "old", 1), "", 200, "unavailable"},
		{"invalid threshold", "owner", "codex", strings.Replace(configure, "75", "90", 1), "", 400, "INVALID_REQUEST"},
		{"wrong receipt", "owner", "codex", compact, "configured", 503, "SERVICE_UNAVAILABLE"},
		{"unsupported", "owner", "gemini", compact, "", 200, "unsupported"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			node := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if tt.upstream == "" || r.Method != http.MethodPost || r.URL.Path != "/v1/agents/agent-a/context-compact" || r.Header.Get("Authorization") != "Bearer test-internal-token" {
					t.Error("unexpected dispatch")
				}
				var b map[string]any
				if json.NewDecoder(r.Body).Decode(&b) != nil || b["room_id"] != "host-room" || b["runtime_type"] != tt.runtime {
					t.Error("invalid routing")
				}
				if tt.body == configure && (b["threshold_percent"] != float64(75) || b["context_window"] != float64(32768)) {
					t.Error("wrong threshold")
				}
				_ = json.NewEncoder(w).Encode(map[string]string{"status": tt.upstream})
			}))
			defer node.Close()
			app, _ := newLocalHealthTestApp(node.URL, nil, nil)
			route := gin.New()
			route.POST("/v0/rooms/:roomId/context-compact", func(c *gin.Context) {
				c.Set("request_id", "test")
				app.handleRoomCompaction(c, testCompactResolver{tt.runtime}, tt.account)
			})
			rec := httptest.NewRecorder()
			route.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v0/rooms/room-a/context-compact", strings.NewReader(tt.body)))
			if rec.Code != tt.code || !strings.Contains(rec.Body.String(), tt.want) {
				t.Fatalf("got %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRoomContextCompactInspectCORS(t *testing.T) {
	const origin = "https://web.example.test"
	const header = "X-Linger-Compaction-Cooldown-Ms"
	previous := lookupLocalAiComputer
	t.Cleanup(func() { lookupLocalAiComputer = previous })
	lookupLocalAiComputer = func(_ context.Context, _ *App, id string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{ComputerID: id, Owner: agentruntimestate.LocalComputerOwner{TenantID: "tenant-a", OwnerActorID: "sponsor-a"}}, nil
	}
	node := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string `json:"action"`
			Payload struct {
				Window int    `json:"context_window"`
				Key    string `json:"context_key"`
			} `json:"payload"`
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Action != "pi_compaction_threshold" || body.Payload.Window != 131072 || body.Payload.Key != `["meta","agent-a","room","host-room"]` {
			t.Error("unexpected threshold dispatch")
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "inspected", "compaction_threshold_tokens": 32768, "threshold_percent": 0, "cooldown_ms": 298000})
	}))
	defer node.Close()
	app, _ := newLocalHealthTestApp(node.URL, nil, nil)
	app.cfg.CORSAllowedOrigins = []string{origin}
	router := gin.New()
	router.Use(app.cors())
	router.POST("/v0/rooms/:roomId/context-compact", func(c *gin.Context) { app.handleRoomCompaction(c, testCompactResolver{"pi"}, "owner") })
	for _, from := range []string{origin, "", "https://unlisted.example.test"} {
		req := httptest.NewRequest(http.MethodPost, "/v0/rooms/room-a/context-compact", strings.NewReader(`{"agent_actor_id":"actor-a","action":"inspect","model":"model-a"}`))
		if from != "" {
			req.Header.Set("Origin", from)
		}
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		exposed := res.Header().Get("Access-Control-Expose-Headers")
		if from == "https://unlisted.example.test" {
			if res.Code != http.StatusForbidden {
				t.Fatalf("unlisted cross-origin POST status=%d want=403", res.Code)
			}
			if headerListContains(exposed, header) || res.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatalf("unlisted origin leaked CORS headers: %v", res.Header())
			}
			continue
		}
		if res.Code != http.StatusOK || res.Header().Get(header) != "298000" || !strings.Contains(res.Body.String(), `"compaction_threshold_tokens":32768`) {
			t.Fatalf("inspect response %d %s %v", res.Code, res.Body, res.Header())
		}
		if from == origin {
			if res.Header().Get("Access-Control-Allow-Origin") != origin || !headerListContains(exposed, header) || !headerListContains(exposed, "X-Request-ID") {
				t.Fatalf("missing exposed headers: %v", res.Header())
			}
		} else if headerListContains(exposed, header) {
			t.Fatal("exposed cooldown without granted CORS origin")
		}
	}
}
