package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

type fakeFramedPeer struct {
	conn    net.Conn
	writeMu sync.Mutex
	channel uint32

	mu       sync.Mutex
	received []herdrcore.Frame
	closed   chan struct{}
	once     sync.Once
}

func (p *fakeFramedPeer) sendFrame(kind herdrcore.FrameKind, payload []byte) error {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	return herdrcore.WriteFrame(p.conn, herdrcore.Frame{
		Channel: p.channel,
		Kind:    kind,
		Payload: payload,
	})
}

func (p *fakeFramedPeer) close() {
	p.once.Do(func() {
		close(p.closed)
		_ = p.conn.Close()
	})
}

func (p *fakeFramedPeer) snapshotFrames() []herdrcore.Frame {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]herdrcore.Frame, len(p.received))
	copy(out, p.received)
	return out
}

func TestHerdrCoreViewerNegotiation(t *testing.T) {
	for _, tc := range []struct {
		name          string
		gateway, core bool
	}{{"legacy gateway", false, true}, {"legacy core", true, false}, {"negotiated", true, true}} {
		t.Run(tc.name, func(t *testing.T) {
			srv := newFakeHerdrCoreServer(t)
			if tc.core {
				srv.features = []string{"size_control"}
			}
			srv.terminals["t7"] = herdrcore.Terminal{Address: "t7", Cols: 80, Rows: 24, State: herdrcore.TerminalStateLive}
			arrivals := make(chan *websocket.Conn, 1)
			relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var up websocket.Upgrader
				conn, err := up.Upgrade(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				arrivals <- conn
			}))
			defer relay.Close()
			d := &Daemon{herdrCore: srv.client(), herdrCoreStreamTarget: HerdrCoreStreamTarget{URL: "ws" + strings.TrimPrefix(relay.URL, "http"), BearerToken: "test"}}
			d.herdrCoreViewer.Store(tc.gateway)
			ctx, cancel := context.WithCancel(t.Context())
			defer func() { cancel(); d.herdrCoreStreamsWG.Wait() }()
			res := d.attachHerdrCoreStream(ctx, ctx, 1, json.RawMessage(`{"session_id":"viewer","stream_path":"/attach","address":"t7","cols":80,"rows":24,"client_credit":true,"size_control":true}`))
			if res["status"] != "accepted" {
				t.Fatal(res)
			}
			ws := <-arrivals
			defer ws.Close()
			_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
			read := func() map[string]any {
				t.Helper()
				var v map[string]any
				if err := ws.ReadJSON(&v); err != nil {
					t.Fatal(err)
				}
				return v
			}
			send := func(raw string) {
				t.Helper()
				if err := ws.WriteMessage(websocket.TextMessage, []byte(raw)); err != nil {
					t.Fatal(err)
				}
			}
			attached := read()
			peer := srv.latestAttach()
			sized := tc.gateway && tc.core
			if peer.Params.SizeControl != sized || attached["size_control"] != sized || (attached["credit_epoch"] == float64(1)) != tc.gateway {
				t.Fatalf("negotiation: %v, %v", peer.Params, attached)
			}
			if sized {
				if err := peer.Conn.sendFrame(herdrcore.FrameSizeControl, []byte{44, 1, 40, 0, 1}); err != nil {
					t.Fatal(err)
				}
				if grid := read(); grid["type"] != "size_control" || grid["cols"] != float64(300) || grid["rows"] != float64(40) || grid["leads"] != true {
					t.Fatal(grid)
				}
			}
			if err := peer.Conn.sendFrame(herdrcore.FrameData, []byte("abc")); err != nil {
				t.Fatal(err)
			}
			if kind, data, err := ws.ReadMessage(); err != nil || kind != websocket.BinaryMessage || string(data) != "abc" {
				t.Fatal(kind, data, err)
			}
			if tc.gateway {
				send(`{"type":"credit","epoch":1,"bytes":4}`)
				send(`{"type":"credit","epoch":2,"bytes":3}`)
				send(`{"type":"facts","fg":"bad"}`)
				send(`{"type":"ping"}`)
				if read()["type"] != "pong" || len(peer.Conn.snapshotFrames()) != 0 {
					t.Fatal("unexpected pre-parse credit or invalid facts")
				}
				send(`{"type":"credit","epoch":1,"bytes":3}`)
				send(`{"type":"credit","epoch":1,"bytes":3}`)
			}
			if sized {
				send(`{"type":"facts","fg":"#aabbcc","bg":"#123456","cursor":"#000000","cell":[12,22],"size":{"cols":90,"rows":25}}`)
			}
			send(`{"type":"focus","focused":true}`)
			waitCondition(t, func() bool {
				frames := peer.Conn.snapshotFrames()
				return len(frames) > 0 && frames[len(frames)-1].Kind == herdrcore.FrameFocus
			})
			frames := peer.Conn.snapshotFrames()
			if frames[0].Kind != herdrcore.FrameCredit || !bytes.Equal(frames[0].Payload, herdrcore.EncodeCredit(3)) {
				t.Fatal(frames)
			}
			if sized {
				var facts herdrcore.ViewerFacts
				if len(frames) != 3 || frames[1].Kind != herdrcore.FrameFacts || json.Unmarshal(frames[1].Payload, &facts) != nil || facts.Size == nil || facts.Size.Cols != 90 || facts.Cell == nil || *facts.Cell != [2]uint32{12, 22} {
					t.Fatal(frames)
				}
			} else if len(frames) != 2 {
				t.Fatal(frames)
			}
			if tc.gateway {
				send(`{"type":"mode","observe":true}`)
				if a := read(); a["credit_epoch"] != float64(2) || a["size_control"] != sized {
					t.Fatal(a)
				}
			}
		})
	}
}
