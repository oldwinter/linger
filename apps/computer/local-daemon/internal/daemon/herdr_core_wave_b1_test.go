package daemon

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/lifecycle"
)

func TestHerdrCoreHotRediscoveryAndStatusFields(t *testing.T) {
	srv := newFakeHerdrCoreServer(t)
	now := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
	var available atomic.Bool
	var probeCalls atomic.Int32

	repairer := herdrcore.NewSessionRepairer(func() time.Time { return now }, 60*time.Second, herdrcore.SessionRepairOps{
		Detect: func(context.Context, herdrcore.SessionClient) (herdrcore.SessionProbeResult, error) {
			return herdrcore.SessionProbeResult{
				Status: herdrcore.LoginSessionStatus{
					GUI:               true,
					ManagerName:       "Aqua",
					RetiredSSHHolders: 0,
				},
				HostManagerName: "Aqua",
				HostIsGUI:       true,
			}, nil
		},
	})

	d := &Daemon{
		now: func() time.Time { return now },
		herdrCoreDiscover: func() (HerdrCoreClient, bool) {
			probeCalls.Add(1)
			if !available.Load() {
				return nil, false
			}
			return srv.client(), true
		},
		herdrCoreRepairer: repairer,
		herdrCorePTYUsage: func() (*lifecycle.PTYUsage, error) {
			return &lifecycle.PTYUsage{Used: 430, Max: 511, Reserve: 102}, nil
		},
	}
	d.herdrCoreV1.Store(true)

	// Before herdr-core is available: non-status call probes once and throttles for 30s.
	res, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "list", nil)
	if err != nil || res["status"] != herdrcore.AnswerUnavailable {
		t.Fatalf("expected unavailable before install, got res=%+v err=%v", res, err)
	}
	if probeCalls.Load() != 1 {
		t.Fatalf("expected 1 probe call, got %d", probeCalls.Load())
	}

	now = now.Add(10 * time.Second)
	res, _ = d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "list", nil)
	if res["status"] != herdrcore.AnswerUnavailable || probeCalls.Load() != 1 {
		t.Fatalf("expected 30s throttle to avoid second probe, got probes=%d res=%+v", probeCalls.Load(), res)
	}

	// Explicit status forces hot re-probe even within 30s once herdr-core appears.
	available.Store(true)
	statusRes, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "status", nil)
	if err != nil || statusRes["available"] != true {
		t.Fatalf("expected hot re-discovery on status, got res=%+v err=%v", statusRes, err)
	}
	if probeCalls.Load() != 2 {
		t.Fatalf("expected forced probe on status, got %d", probeCalls.Load())
	}

	features, ok := statusRes["features"].([]string)
	if !ok || !slices.Contains(features, "herdr_core_v1") || !slices.Contains(features, "herdr_core_viewer_v1") || !slices.Contains(features, "herdr_core_pane_health_v1") {
		t.Fatalf("unexpected features in status: %#v", statusRes["features"])
	}
	loginSession, ok := statusRes["login_session"].(*herdrcore.LoginSessionStatus)
	if !ok || !loginSession.GUI || loginSession.ManagerName != "Aqua" || loginSession.RetiredSSHHolders != 0 {
		t.Fatalf("unexpected login_session: %#v", statusRes["login_session"])
	}
	ptyUsage, ok := statusRes["pty_usage"].(*lifecycle.PTYUsage)
	if !ok || ptyUsage.Used != 430 || ptyUsage.Max != 511 || ptyUsage.Reserve != 102 {
		t.Fatalf("unexpected pty_usage: %#v", statusRes["pty_usage"])
	}
}

func TestHerdrCoreSessionRepairOwnerOnlyAndGuards(t *testing.T) {
	srv := newFakeHerdrCoreServer(t)
	now := time.Date(2026, 12, 25, 14, 30, 0, 0, time.UTC)
	hostIsGUI := false
	coreIsGUI := false
	restarts := 0

	repairer := herdrcore.NewSessionRepairer(func() time.Time { return now }, 60*time.Second, herdrcore.SessionRepairOps{
		Detect: func(context.Context, herdrcore.SessionClient) (herdrcore.SessionProbeResult, error) {
			mgr := "Background"
			if coreIsGUI {
				mgr = "Aqua"
			}
			hostMgr := "Background"
			if hostIsGUI {
				hostMgr = "Aqua"
			}
			var pids []uint32
			if !coreIsGUI {
				pids = []uint32{5555}
			}
			return herdrcore.SessionProbeResult{
				Status:           herdrcore.LoginSessionStatus{GUI: coreIsGUI, ManagerName: mgr, RetiredSSHHolders: len(pids)},
				HostManagerName:  hostMgr,
				HostIsGUI:        hostIsGUI,
				RetiredHolderPID: pids,
			}, nil
		},
		Restart: func(context.Context, herdrcore.SessionClient) error {
			restarts++
			coreIsGUI = true
			return nil
		},
		Handoff: func(_ context.Context, pids []uint32) (int, error) {
			return len(pids), nil
		},
	})

	d := &Daemon{
		now:               func() time.Time { return now },
		herdrCore:         srv.client(),
		herdrCoreRepairer: repairer,
	}
	d.herdrCoreV1.Store(true)

	// Non-owner agent is forbidden.
	forbidden, _ := d.callHerdrCore(t.Context(), t.Context(), 1, "agent-1", "session_repair", nil)
	if forbidden["status"] != "forbidden" {
		t.Fatalf("expected forbidden for non-owner agent, got %+v", forbidden)
	}

	// Headless non-Aqua host refuses fail-closed.
	refused, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "session_repair", nil)
	if refused["status"] != "non_gui_session" || restarts != 0 {
		t.Fatalf("expected non_gui_session refusal, got %+v restarts=%d", refused, restarts)
	}

	// Aqua host repairs Background core and hands off retired holder.
	hostIsGUI = true
	repaired, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "session_repair", nil)
	if repaired["repaired"] != true || repaired["handed_off_holders"] != 1 || restarts != 1 {
		t.Fatalf("expected successful repair, got %+v restarts=%d", repaired, restarts)
	}

	// Cooldown blocks immediate second call.
	cooldown, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "session_repair", nil)
	if cooldown["status"] != "cooldown" || restarts != 1 {
		t.Fatalf("expected cooldown refusal, got %+v restarts=%d", cooldown, restarts)
	}
}

func TestHerdrCoreRunTranslatesPTYExhausted(t *testing.T) {
	stub := &ptyExhaustedStubClient{}
	d := &Daemon{
		herdrCore: stub,
		herdrCorePTYUsage: func() (*lifecycle.PTYUsage, error) {
			return &lifecycle.PTYUsage{Used: 430, Max: 511, Reserve: 102}, nil
		},
	}
	d.herdrCoreV1.Store(true)

	res, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "run", json.RawMessage(`{"argv":["zsh"]}`))
	if err != nil {
		t.Fatalf("callHerdrCore run error: %v", err)
	}
	if res["status"] != "pty_exhausted" {
		t.Fatalf("expected status=pty_exhausted, got %+v", res)
	}
	detail, _ := res["detail"].(string)
	if !strings.Contains(detail, "430/511") {
		t.Fatalf("expected usage counts in detail, got %q", detail)
	}
}

type ptyExhaustedStubClient struct {
	HerdrCoreClient
}

func (*ptyExhaustedStubClient) TerminalRun(context.Context, herdrcore.TerminalRunParams) (herdrcore.RunResult, error) {
	return herdrcore.RunResult{}, &herdrcore.Error{
		Code:    -32000,
		Kind:    herdrcore.ErrKindSpawnFailed,
		Message: "failed to create pty: Device not configured (os error 6)",
	}
}

func TestHerdrCoreStreamOver512KiBClientCreditRegressionLock(t *testing.T) {
	const (
		windowBytes = 512 * 1024
		totalChunks = 80
		chunkSize   = 8 * 1024 // 640 KiB > 512 KiB
	)
	var expected bytes.Buffer
	chunks := make([][]byte, 0, totalChunks+1)
	for i := 0; i < totalChunks; i++ {
		prefix := fmt.Sprintf("STREAM-CHUNK-%04d ", i)
		raw := []byte(prefix + strings.Repeat("a", chunkSize-len(prefix)-2) + "\r\n")
		chunks = append(chunks, raw)
		expected.Write(raw)
	}
	trailing := []byte("\r\n\r\nFINAL-REDRAW-OK\r\n")
	chunks = append(chunks, trailing)
	expected.Write(trailing)

	newWindowedClient := func() (*herdrcore.Client, <-chan struct{}) {
		serverConn, clientConn := net.Pipe()
		stalled := make(chan struct{}, 1)
		go func() {
			defer serverConn.Close()
			reader := bufio.NewReader(serverConn)
			line, err := reader.ReadBytes('\n')
			if err != nil {
				return
			}
			var helloReq struct {
				ID uint64 `json:"id"`
			}
			_ = json.Unmarshal(line, &helloReq)
			reply, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      helloReq.ID,
				"result": map[string]any{
					"framed":     true,
					"generation": 1,
					"version":    "0.1.21",
					"core":       map[string]any{"id": "c1", "name": "test"},
				},
			})
			_, _ = serverConn.Write(append(reply, '\n'))

			creditCh := make(chan uint32, 256)
			done := make(chan struct{})
			go func() {
				defer close(done)
				for {
					frame, err := herdrcore.ReadFrame(reader)
					if err != nil {
						return
					}
					if frame.Channel == herdrcore.ControlChannel && frame.Kind == herdrcore.FrameData {
						var rpc struct {
							ID     uint64 `json:"id"`
							Method string `json:"method"`
						}
						if json.Unmarshal(frame.Payload, &rpc) == nil && rpc.Method == "terminal.attach" {
							resp, _ := json.Marshal(map[string]any{
								"jsonrpc": "2.0",
								"id":      rpc.ID,
								"result": map[string]any{
									"channel": 5,
									"terminal": map[string]any{
										"address": "t1",
										"state":   "live",
										"cols":    120,
										"rows":    36,
									},
								},
							})
							_ = herdrcore.WriteFrame(serverConn, herdrcore.Frame{Channel: herdrcore.ControlChannel, Kind: herdrcore.FrameData, Payload: resp})
							go func() {
								avail := windowBytes
								for idx, payload := range chunks {
									if idx == len(chunks)-1 {
										time.Sleep(25 * time.Millisecond)
									}
									for avail < len(payload) {
										select {
										case stalled <- struct{}{}:
										default:
										}
										select {
										case c := <-creditCh:
											avail += int(c)
										case <-done:
											return
										}
									}
									avail -= len(payload)
									if err := herdrcore.WriteFrame(serverConn, herdrcore.Frame{Channel: 5, Kind: herdrcore.FrameData, Payload: payload}); err != nil {
										return
									}
								}
								_ = herdrcore.WriteFrame(serverConn, herdrcore.Frame{Channel: 5, Kind: herdrcore.FrameClose})
							}()
						}
					} else if frame.Channel == 5 && frame.Kind == herdrcore.FrameCredit {
						if n, err := herdrcore.DecodeCredit(frame.Payload); err == nil {
							select {
							case creditCh <- n:
							case <-done:
								return
							}
						}
					} else if frame.Channel == 5 && frame.Kind == herdrcore.FrameClose {
						return
					}
				}
			}()
			<-done
		}()
		return &herdrcore.Client{
			Dial: func(context.Context) (io.ReadWriteCloser, error) { return clientConn, nil },
		}, stalled
	}

	runStreamCase := func(t *testing.T, sendCredits bool) ([]byte, bool) {
		t.Helper()
		client, stalled := newWindowedClient()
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

		d := &Daemon{
			herdrCore:             client,
			herdrCoreStreamTarget: HerdrCoreStreamTarget{URL: "ws" + strings.TrimPrefix(relay.URL, "http") + "/v1/runner-gateway/ws", BearerToken: "test"},
		}
		d.herdrCoreStream.Store(true)
		d.herdrCoreViewer.Store(true)

		args := json.RawMessage(`{"session_id":"pm457","stream_path":"/v1/runner-gateway/herdr-core-stream","address":"t1","observe":true,"cols":120,"rows":36,"client_credit":true}`)
		res, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "attach", args)
		if res["status"] != "accepted" {
			t.Fatalf("expected accepted attach, got %+v", res)
		}

		ws := <-arrival
		defer func() {
			_ = ws.Close()
			waitCondition(t, func() bool { return d.ActiveHerdrCoreStreamCount() == 0 })
		}()

		var out bytes.Buffer
		var epoch uint64
		var writeMu sync.Mutex
		didStall := false
		for {
			deadline := 5 * time.Second
			if !sendCredits && out.Len() >= windowBytes {
				deadline = 120 * time.Millisecond
			}
			_ = ws.SetReadDeadline(time.Now().Add(deadline))
			mt, payload, err := ws.ReadMessage()
			if err != nil {
				if !sendCredits && out.Len() == windowBytes {
					select {
					case <-stalled:
						didStall = true
					default:
					}
					return out.Bytes(), didStall
				}
				t.Fatalf("ReadMessage failed after %d bytes: %v", out.Len(), err)
			}
			if mt == websocket.TextMessage {
				var msg struct {
					Type        string `json:"type"`
					CreditEpoch uint64 `json:"credit_epoch"`
				}
				if json.Unmarshal(payload, &msg) == nil {
					if msg.Type == "attached" {
						epoch = msg.CreditEpoch
					} else if msg.Type == "closed" {
						return out.Bytes(), didStall
					}
				}
				continue
			}
			out.Write(payload)
			if sendCredits && epoch > 0 {
				writeMu.Lock()
				_ = ws.WriteJSON(map[string]any{"type": "credit", "epoch": epoch, "bytes": len(payload)})
				writeMu.Unlock()
			}
		}
	}

	gotStalled, hitWindow := runStreamCase(t, false)
	if len(gotStalled) != windowBytes || !hitWindow {
		t.Fatalf("expected stall at %d bytes without credit, got len=%d hitWindow=%v", windowBytes, len(gotStalled), hitWindow)
	}

	gotFull, _ := runStreamCase(t, true)
	if !bytes.Equal(gotFull, expected.Bytes()) {
		t.Fatalf("stream byte mismatch: got %d bytes, want %d bytes", len(gotFull), expected.Len())
	}
}
