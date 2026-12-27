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
	return collaboration.RoomCompactionTarget{RoomID: "host-room", AgentID: "agent-a", Runtime: r.runtime, Model: "model-a", Window: 32768}, nil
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
