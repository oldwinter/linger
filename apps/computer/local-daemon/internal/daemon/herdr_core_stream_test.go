package daemon

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestHerdrCoreEventStreamForwardsOnlyNotifications(t *testing.T) {
	srv := newFakeHerdrCoreServer(t)
	arrival := make(chan *websocket.Conn, 1)
	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		arrival <- conn
	}))
	defer relay.Close()
	d := &Daemon{herdrCore: srv.client(), herdrCoreStreamTarget: HerdrCoreStreamTarget{URL: "ws" + strings.TrimPrefix(relay.URL, "http") + "/v1/runner-gateway/ws", BearerToken: "test"}}
	d.herdrCoreStream.Store(true)
	args := json.RawMessage(`{"session_id":"events","stream_path":"/v1/runner-gateway/herdr-core-stream","events":true,"observe":true,"cols":1,"rows":1}`)
	if result, _ := d.callHerdrCore(t.Context(), t.Context(), 1, "agent", "attach", args); result["status"] != "forbidden" {
		t.Fatal(result)
	}
	if result, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "attach", args); result["status"] != "accepted" {
		t.Fatal(result)
	}
	conn := <-arrival
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for _, kind := range []string{"snapshot", "event", "heartbeat"} {
		var frame struct {
			Type string          `json:"type"`
			Data json.RawMessage `json:"data"`
		}
		if err := conn.ReadJSON(&frame); err != nil {
			t.Fatal(err)
		}
		if frame.Type != kind || kind == "event" && !bytes.Contains(frame.Data, []byte("blocked")) {
			t.Fatalf("frame: %s %s", frame.Type, frame.Data)
		}
	}
	_ = conn.Close()
	waitCondition(t, func() bool { return d.ActiveHerdrCoreStreamCount() == 0 })
}
