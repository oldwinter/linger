package corebridge

import (
	"bufio"
	"crypto/sha1" //nolint:gosec // RFC 6455 test server handshake
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type fakeHerdrHarness struct {
	mu          sync.Mutex
	unavailable bool
	disableWS   bool
	readCount   int
	lastLaunch  herdr.LaunchRequest
	lastSend    herdr.SendRequest
	lastKeys    herdr.KeysRequest
	lastInt     herdr.InterruptRequest
	lastKill    herdr.KillRequest
	lastRemoved string
	wsInputs    []string
	wsConnected chan struct{}
	wsOnce      sync.Once
	readText    string
	terminals   []herdr.Terminal
	machines    []herdr.MachineView
	templates   []herdr.TemplateInfo
}

func newFakeHerdrHarness() *fakeHerdrHarness {
	return &fakeHerdrHarness{
		wsConnected: make(chan struct{}),
		readText:    "\x1b[32m$ go test -race ./...\x1b[0m\r\nPASS\r\nAllow push? [y/N]",
		terminals: []herdr.Terminal{
			{
				Address: "local/t1",
				Name:    "codex-agent",
				Agent:   "codex",
				Cwd:     "/repo/mobile",
				State:   "live",
				Status: &herdr.OSCStatus{
					State: "blocked",
					Kind:  "permission",
					Msg:   "Allow push? [y/N]",
					App:   "codex",
				},
				Turn: 2,
				Keep: true,
				Argv: []string{"codex", "--sandbox", "workspace-write"},
			},
			{
				Address: "vps/t2",
				Name:    "gpu-eval",
				Machine: "vps",
				Agent:   "python3",
				Cwd:     "/srv/eval",
				State:   "live",
				Status: &herdr.OSCStatus{
					State: "working",
					Msg:   "Evaluating step 4",
					App:   "python3",
				},
				Keep: true,
			},
		},
		machines: []herdr.MachineView{
			{Name: "vps", Host: "10.0.0.8", State: "connected", Version: "0.2.4"},
		},
		templates: []herdr.TemplateInfo{
			{Name: "reviewer", Description: "Code reviewer", Agent: "claude", Cwd: "/repo"},
		},
	}
}

func (h *fakeHerdrHarness) handleHerdr(w http.ResponseWriter, r *http.Request) bool {
	idx := strings.Index(r.URL.Path, "/herdr-core")
	if idx < 0 {
		return false
	}
	sub := r.URL.Path[idx+len("/herdr-core"):]

	h.mu.Lock()
	unavailable := h.unavailable
	disableWS := h.disableWS
	h.mu.Unlock()

	if unavailable {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{
				"code":    "HERDR_UNAVAILABLE",
				"message": "herdr-core daemon is not running",
			},
		})
		return true
	}

	if sub == "/attach" {
		if disableWS {
			w.WriteHeader(http.StatusNotImplemented)
			return true
		}
		h.serveWSAttach(w, r)
		return true
	}

	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodGet && sub == "/status":
		h.mu.Lock()
		live, blk, wrk := 0, 0, 0
		for _, term := range h.terminals {
			if !term.IsFinished() {
				live++
			}
			if term.IsBlocked() {
				blk++
			}
			if term.IsWorking() {
				wrk++
			}
		}
		machs := append([]herdr.MachineView(nil), h.machines...)
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.CoreStatus{
			Available:    true,
			Version:      "0.2.4",
			LiveCount:    live,
			BlockedCount: blk,
			WorkingCount: wrk,
			Machines:     machs,
		})

	case r.Method == http.MethodGet && sub == "/terminals":
		h.mu.Lock()
		terms := append([]herdr.Terminal(nil), h.terminals...)
		machs := append([]herdr.MachineView(nil), h.machines...)
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.ListTerminalsResult{
			Terminals: terms,
			Machines:  machs,
		})

	case r.Method == http.MethodGet && sub == "/machines":
		h.mu.Lock()
		machs := append([]herdr.MachineView(nil), h.machines...)
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"machines": machs})

	case r.Method == http.MethodGet && sub == "/templates":
		h.mu.Lock()
		tpls := append([]herdr.TemplateInfo(nil), h.templates...)
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"templates": tpls})

	case r.Method == http.MethodGet && sub == "/terminal":
		addr := r.URL.Query().Get("address")
		h.mu.Lock()
		var found *herdr.Terminal
		for i := range h.terminals {
			if h.terminals[i].Address == addr {
				cp := h.terminals[i]
				found = &cp
				break
			}
		}
		h.mu.Unlock()
		if found == nil {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "TERMINAL_NOT_FOUND", "message": "not found"}})
			return true
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"terminal": found})

	case r.Method == http.MethodGet && sub == "/terminal/read":
		h.mu.Lock()
		h.readCount++
		text := h.readText
		if h.readCount > 1 && h.disableWS {
			text += "\npolled update"
		}
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.ReadResult{
			Text:     text,
			Complete: true,
			How:      "history",
		})

	case r.Method == http.MethodPost && sub == "/terminals":
		var req herdr.LaunchRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		term := herdr.Terminal{
			Address:  "vps/t9",
			Name:     firstNonEmpty(req.Name, req.Template, "custom"),
			Machine:  req.On,
			Template: req.Template,
			Cwd:      req.Cwd,
			State:    "live",
			Keep:     req.Keep,
			Labels:   req.Labels,
			Status:   &herdr.OSCStatus{State: "working", Msg: "Running"},
		}
		h.mu.Lock()
		h.lastLaunch = req
		h.terminals = append(h.terminals, term)
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"terminal": term})

	case r.Method == http.MethodPost && sub == "/terminal/send":
		var req herdr.SendRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		h.mu.Lock()
		h.lastSend = req
		h.mu.Unlock()
		if req.If == "blocked" && req.Text == "stale-turn" {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "STATUS_MISMATCH", "message": "stale"}})
			return true
		}
		_ = json.NewEncoder(w).Encode(herdr.SendResult{OK: true, Sent: true, Address: req.Address, Status: "working"})

	case r.Method == http.MethodPost && sub == "/terminal/keys":
		var req herdr.KeysRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		h.mu.Lock()
		h.lastKeys = req
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.KeysResult{OK: true, Address: req.Address, Keys: req.Keys})

	case r.Method == http.MethodPost && sub == "/terminal/interrupt":
		var req herdr.InterruptRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		h.mu.Lock()
		h.lastInt = req
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.InterruptResult{OK: true, Address: req.Address, Effect: "idle", Status: "idle"})

	case r.Method == http.MethodPost && sub == "/terminal/kill":
		var req herdr.KillRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		h.mu.Lock()
		h.lastKill = req
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.KillResult{OK: true, Address: req.Address, State: "finished", ExitCode: intPtr(137)})

	case r.Method == http.MethodDelete && sub == "/terminal":
		addr := r.URL.Query().Get("address")
		h.mu.Lock()
		h.lastRemoved = addr
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.RemoveResult{OK: true, Address: addr, Removed: true})

	default:
		w.WriteHeader(http.StatusNotFound)
	}
	return true
}

func (h *fakeHerdrHarness) serveWSAttach(w http.ResponseWriter, r *http.Request) {
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	sha := sha1.New() //nolint:gosec // RFC 6455 test server handshake
	_, _ = io.WriteString(sha, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
	accept := base64.StdEncoding.EncodeToString(sha.Sum(nil))

	hj, ok := w.(http.Hijacker)
	if !ok {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return
	}
	defer conn.Close()

	_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + accept + "\r\n\r\n")
	_ = rw.Flush()

	attached, _ := json.Marshal(map[string]any{
		"type": "attached", "cols": 80, "rows": 28,
		"observe": r.URL.Query().Get("observe") == "true",
	})
	writeTestWSFrame(rw, 0x1, attached)
	writeTestWSFrame(rw, 0x1, []byte(`{"type":"screen","text":"\u001b[36mlive screen\u001b[0m\n","complete":true}`))
	writeTestWSFrame(rw, 0x2, []byte("\x1b[32mstreamed chunk\x1b[0m\n"))
	_ = rw.Flush()
	h.wsOnce.Do(func() { close(h.wsConnected) })
	firstMode := true

	for {
		op, payload, err := readTestMaskedWSFrame(rw.Reader)
		if err != nil {
			return
		}
		if op == 0x1 {
			var frame herdr.ControlFrame
			if json.Unmarshal(payload, &frame) == nil && frame.Type == "mode" && frame.Observe != nil {
				if firstMode {
					firstMode = false
					writeTestWSFrame(rw, 0x1, []byte(`{"type":"error","code":"SESSION_NOT_READY"}`))
					_ = rw.Flush()
					continue
				}
				ack, _ := json.Marshal(map[string]any{"type": "attached", "observe": *frame.Observe, "rows": 2})
				writeTestWSFrame(rw, 0x1, ack)
				// hc repaints its visible rows on a fresh channel, including after a mode switch.
				writeTestWSFrame(rw, 0x2, []byte("\x18\x1b[!p\x1b[?2026l\x1b[H\x1b[2Jstreamed chunk\x1b[2;1H\x1b[0m\x1b[?9001l"))
				_ = rw.Flush()
			}
		}
		if op == 0x2 {
			h.mu.Lock()
			h.wsInputs = append(h.wsInputs, string(payload))
			h.mu.Unlock()
		}
	}
}

func writeTestWSFrame(w *bufio.ReadWriter, opcode byte, payload []byte) {
	_, _ = w.Write([]byte{0x80 | opcode})
	n := len(payload)
	switch {
	case n <= 125:
		_, _ = w.Write([]byte{byte(n)})
	case n <= 65535:
		var ext [3]byte
		ext[0] = 126
		binary.BigEndian.PutUint16(ext[1:], uint16(n))
		_, _ = w.Write(ext[:])
	default:
		var ext [9]byte
		ext[0] = 127
		binary.BigEndian.PutUint64(ext[1:], uint64(n))
		_, _ = w.Write(ext[:])
	}
	_, _ = w.Write(payload)
}

func readTestMaskedWSFrame(r *bufio.Reader) (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0f
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7f)
	switch length {
	case 126:
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	if masked {
		for i := range payload {
			payload[i] ^= mask[i%4]
		}
	}
	return opcode, payload, nil
}

func startConnectedTerminalsRuntime(t *testing.T, harness *fakeHerdrHarness) (*Runtime, *fakeHostBridge) {
	t.Helper()
	fakeTeamHub, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(fakeTeamHub.Close)
	fakeTeamHub.SeedAllFixtures()

	wrapped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if harness.handleHerdr(w, r) {
			return
		}
		fakeTeamHub.Server.Config.Handler.ServeHTTP(w, r)
	}))
	t.Cleanup(wrapped.Close)

	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              wrapped.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, host
}

func dispatchTerminalsTest[T any](t *testing.T, rt *Runtime, actionType string, payload any) (bool, string, T) {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload for %s: %v", actionType, err)
		}
		rawPayload = b
	}
	reqBytes, _ := json.Marshal(ActionRequest{ID: "req_" + actionType, Type: actionType, Payload: rawPayload})
	respBytes, _ := rt.Dispatch(reqBytes)
	var env struct {
		OK      bool   `json:"ok"`
		Code    string `json:"code"`
		Message string `json:"message"`
		Data    T      `json:"data"`
	}
	if err := json.Unmarshal(respBytes, &env); err != nil {
		t.Fatalf("unmarshal response for %s: %v (%s)", actionType, err, string(respBytes))
	}
	return env.OK, env.Code, env.Data
}

func waitForTerminalEvent(t *testing.T, host *fakeHostBridge, pred func(TerminalAttachEventDTO) bool) TerminalAttachEventDTO {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		host.mu.Lock()
		evs := append([]EventEnvelope(nil), host.events...)
		host.mu.Unlock()
		for _, ev := range evs {
			if ev.Type != "terminals.output" {
				continue
			}
			raw, _ := json.Marshal(ev.Data)
			var dto TerminalAttachEventDTO
			if json.Unmarshal(raw, &dto) == nil && pred(dto) {
				return dto
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for matching terminals.output event")
	return TerminalAttachEventDTO{}
}

func TestTerminalRepaintKeepsScrollbackAndRepeatedLiveLines(t *testing.T) {
	t.Parallel()
	st := terminalsRuntimeState{attachBuffer: "history\nold line\nprompt"}
	paint := herdr.AttachOutput{RepaintRows: 2, Text: "same\r\nprompt\x1b[2;7H"}
	for range 2 {
		text, replace := st.applyTerminalOutput(paint, herdr.SanitizeTerminalText(paint.Text))
		if !replace || text != "history\nsame\nprompt" {
			t.Fatalf("unexpected repaint %q, replace=%v", text, replace)
		}
	}
	for range 2 {
		text, replace := st.applyTerminalOutput(herdr.AttachOutput{}, "\nsame")
		if replace || text != "\nsame" {
			t.Fatalf("unexpected incremental output %q, replace=%v", text, replace)
		}
	}
	if st.attachBuffer != "history\nsame\nprompt\nsame\nsame" {
		t.Fatalf("live lines lost or duplicated: %q", st.attachBuffer)
	}
}

func TestTerminalsActionsHTTPAndWebSocketAttach(t *testing.T) {
	t.Parallel()
	harness := newFakeHerdrHarness()
	rt, host := startConnectedTerminalsRuntime(t, harness)

	// 1. terminals.list returns computers, machines, templates, and terminals.
	ok, code, listRes := dispatchTerminalsTest[TerminalsListResultDTO](t, rt, "terminals.list", nil)
	if !ok || code != "" {
		t.Fatalf("terminals.list failed: ok=%v code=%s", ok, code)
	}
	if !listRes.Available || len(listRes.Terminals) != 2 || len(listRes.Machines) != 1 || len(listRes.Templates) != 1 {
		t.Fatalf("unexpected terminals.list result: %+v", listRes)
	}
	if !listRes.Terminals[0].IsBlocked || listRes.Terminals[0].EffectiveState != "blocked" {
		t.Fatalf("expected first terminal blocked, got %+v", listRes.Terminals[0])
	}

	// 2. terminals.read strips ANSI sequences and returns metadata.
	ok, code, readRes := dispatchTerminalsTest[TerminalReadResultDTO](t, rt, "terminals.read", map[string]any{
		"address": "local/t1",
		"lines":   120,
	})
	if !ok || code != "" {
		t.Fatalf("terminals.read failed: ok=%v code=%s", ok, code)
	}
	if strings.Contains(readRes.Text, "\x1b[") || !strings.Contains(readRes.Text, "$ go test -race ./...") {
		t.Fatalf("expected ANSI-stripped output, got %q", readRes.Text)
	}
	if readRes.Terminal == nil || readRes.Terminal.DisplayName != "codex-agent" {
		t.Fatalf("expected terminal metadata, got %+v", readRes.Terminal)
	}

	// 3. terminals.attach.start establishes WebSocket stream and pushes ANSI-stripped output events.
	ok, code, attStart := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.start", map[string]any{
		"address": "local/t1",
		"lines":   120,
	})
	if !ok || !attStart.Active || attStart.Mode != string(herdr.AttachModeWebSocket) {
		t.Fatalf("expected active websocket attach, got ok=%v code=%s state=%+v", ok, code, attStart)
	}
	ev := waitForTerminalEvent(t, host, func(e TerminalAttachEventDTO) bool {
		return e.Kind == "output" && strings.Contains(e.Text, "streamed chunk")
	})
	if strings.Contains(ev.Text, "\x1b[") {
		t.Fatalf("expected ANSI-stripped WS event, got %q", ev.Text)
	}

	for _, observe := range []bool{true, false} {
		changed, modeCode, result := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.mode", map[string]any{"address": "local/t1", "computer_id": attStart.ComputerID, "observe": observe})
		if !changed || result.Observe != observe {
			t.Fatalf("mode acknowledgement: %s %+v", modeCode, result)
		}
	}
	paint := waitForTerminalEvent(t, host, func(e TerminalAttachEventDTO) bool {
		return e.Kind == "output" && strings.Contains(e.Text, "streamed chunk") && e.Text != ev.Text
	})
	if !paint.Replace || paint.Text != "live screen\nstreamed chunk\n" {
		t.Fatalf("expected a single copy of the viewport after a mode switch, got %+v", paint)
	}
	// 4. terminals.sendPrompt and terminals.sendKeys route binary frames over active interactive WS.
	ok, code, sendRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendPrompt", map[string]any{
		"address": "local/t1",
		"text":    "run tests",
	})
	if !ok || !sendRes.Sent {
		t.Fatalf("sendPrompt over WS failed: ok=%v code=%s res=%+v", ok, code, sendRes)
	}
	ok, code, keyRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendKeys", map[string]any{
		"address": "local/t1",
		"keys":    []string{"enter"},
	})
	if !ok || code != "" || len(keyRes.Keys) != 1 {
		t.Fatalf("sendKeys over WS failed: ok=%v code=%s res=%+v", ok, code, keyRes)
	}

	// Wait briefly for server WS loop to record binary inputs.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		harness.mu.Lock()
		n := len(harness.wsInputs)
		harness.mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	harness.mu.Lock()
	wsInputs := append([]string(nil), harness.wsInputs...)
	harness.mu.Unlock()
	if len(wsInputs) < 2 || wsInputs[0] != "run tests\r" || wsInputs[1] != "\r" {
		t.Fatalf("expected WS binary inputs [\"run tests\\r\", \"\\r\"], got %q", wsInputs)
	}

	// 5. terminals.attach.stop closes attach cleanly.
	ok, _, attStop := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.stop", map[string]any{
		"address": "local/t1",
	})
	if !ok || attStop.Active || attStop.Mode != string(herdr.AttachModeDisconnected) {
		t.Fatalf("unexpected attach.stop result: ok=%v %+v", ok, attStop)
	}

	// 6. CAS-guarded blocked prompt over HTTP + conflict error classification.
	ok, code, _ = dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendPrompt", map[string]any{
		"address":    "local/t1",
		"text":       "stale-turn",
		"if_blocked": true,
		"turn":       2,
	})
	if ok || code != "PRECONDITION_FAILED" {
		t.Fatalf("expected PRECONDITION_FAILED on CAS conflict, got ok=%v code=%s", ok, code)
	}

	// 7. HTTP sendKeys, interrupt, kill, remove, and launch.
	ok, _, _ = dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendKeys", map[string]any{
		"address": "local/t1",
		"keys":    []string{"y", "enter"},
	})
	if !ok {
		t.Fatalf("expected HTTP sendKeys ok")
	}
	ok, _, intRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.interrupt", map[string]any{
		"address": "local/t1",
	})
	if !ok || intRes.Effect != "idle" {
		t.Fatalf("unexpected interrupt result: ok=%v %+v", ok, intRes)
	}
	ok, _, killRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.kill", map[string]any{
		"address": "local/t1",
	})
	if !ok || killRes.State != "finished" {
		t.Fatalf("unexpected kill result: ok=%v %+v", ok, killRes)
	}
	ok, _, rmRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.remove", map[string]any{
		"address": "local/t1",
	})
	if !ok || !rmRes.Removed {
		t.Fatalf("unexpected remove result: ok=%v %+v", ok, rmRes)
	}
	ok, _, launchRes := dispatchTerminalsTest[TerminalLaunchResultDTO](t, rt, "terminals.launch", map[string]any{
		"machine_id": "vps",
		"command":    "claude --continue",
		"cwd":        "/srv/app",
		"name":       "vps-claude",
	})
	if !ok || launchRes.Terminal.Address != "vps/t9" || launchRes.Terminal.Name != "vps-claude" {
		t.Fatalf("unexpected launch result: ok=%v %+v", ok, launchRes)
	}
	harness.mu.Lock()
	gotLaunch := harness.lastLaunch
	harness.mu.Unlock()
	if gotLaunch.On != "vps" || gotLaunch.Line != "claude --continue" || !gotLaunch.Keep || gotLaunch.Labels["linger.origin"] != "mobile" {
		t.Fatalf("unexpected server LaunchRequest: %+v", gotLaunch)
	}
}

func TestTerminalsAttachPollingFallbackAndUnavailable(t *testing.T) {
	t.Parallel()
	harness := newFakeHerdrHarness()
	harness.disableWS = true
	rt, host := startConnectedTerminalsRuntime(t, harness)

	ok, code, att := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.start", map[string]any{
		"address": "local/t1",
	})
	if !ok || code != "" || !att.Active || att.Mode != string(herdr.AttachModePolling) {
		t.Fatalf("expected polling fallback mode, got ok=%v code=%s %+v", ok, code, att)
	}
	ev := waitForTerminalEvent(t, host, func(e TerminalAttachEventDTO) bool {
		return e.Kind == "output" && strings.Contains(e.Text, "Allow push?")
	})
	if !ev.Replace {
		t.Fatalf("expected initial poll snapshot with replace=true, got %+v", ev)
	}
	_, _, _ = dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.stop", nil)

	// Mark herdr-core unavailable and verify terminals.list degrades gracefully.
	harness.mu.Lock()
	harness.unavailable = true
	harness.mu.Unlock()

	ok, code, listRes := dispatchTerminalsTest[TerminalsListResultDTO](t, rt, "terminals.list", nil)
	if !ok || code != "" || listRes.Available {
		t.Fatalf("expected graceful unavailable list response, got ok=%v code=%s %+v", ok, code, listRes)
	}
}

func TestTerminalsDemoModeEndToEnd(t *testing.T) {
	t.Parallel()
	host := newFakeHostBridge()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	// 1. List demo terminals across computers.
	ok, _, listRes := dispatchTerminalsTest[TerminalsListResultDTO](t, rt, "terminals.list", nil)
	if !ok || !listRes.Demo || !listRes.Available || len(listRes.Computers) < 2 || len(listRes.Terminals) < 4 {
		t.Fatalf("unexpected demo terminals.list: ok=%v %+v", ok, listRes)
	}
	ok, _, linuxList := dispatchTerminalsTest[TerminalsListResultDTO](t, rt, "terminals.list", map[string]any{
		"computer_id": "comp_build_linux",
	})
	if !ok || linuxList.SelectedComputerID != "comp_build_linux" || len(linuxList.Terminals) != 1 {
		t.Fatalf("unexpected second computer demo list: %+v", linuxList)
	}

	// 2. Read + live attach + approve blocked terminal via keys.
	ok, _, readRes := dispatchTerminalsTest[TerminalReadResultDTO](t, rt, "terminals.read", map[string]any{
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
		"lines":       3,
	})
	if !ok || readRes.LineCount != 3 || !strings.Contains(readRes.Text, "Confirm APK signing") {
		t.Fatalf("unexpected demo read: ok=%v %+v", ok, readRes)
	}
	ok, _, attRes := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.start", map[string]any{
		"observe":     true,
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
	})
	if !ok || !attRes.Active || !attRes.Demo {
		t.Fatalf("unexpected demo attach.start: ok=%v %+v", ok, attRes)
	}
	waitForTerminalEvent(t, host, func(e TerminalAttachEventDTO) bool {
		return e.Address == "local/codex-mobile" && e.Kind == "output"
	})

	if !attRes.Observe {
		t.Fatal("demo must honor observe-only attach")
	}
	target := map[string]any{"address": "local/codex-mobile", "computer_id": "comp_studio_mac", "observe": false}
	for _, action := range []string{"terminals.sendKeys", "terminals.sendPrompt", "terminals.interrupt", "terminals.kill"} {
		blocked, code, _ := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, action, map[string]any{"address": "local/codex-mobile", "computer_id": "comp_studio_mac", "text": "test", "keys": []string{"y"}})
		if blocked || code != "OBSERVE_ONLY" {
			t.Fatalf("%s did not reject observer: %v %s", action, blocked, code)
		}
	}
	for _, observe := range []bool{false, true, false} {
		target["observe"] = observe
		accepted, _, state := dispatchTerminalsTest[TerminalAttachStateDTO](t, rt, "terminals.attach.mode", target)
		if !accepted || state.Observe != observe {
			t.Fatalf("mode failed: %+v", state)
		}
	}
	ok, _, keyRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendKeys", map[string]any{
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
		"keys":        []string{"y"},
	})
	if !ok || keyRes.Status != "working" {
		t.Fatalf("expected demo sendKeys to unblock into working, got ok=%v %+v", ok, keyRes)
	}
	waitForTerminalEvent(t, host, func(e TerminalAttachEventDTO) bool {
		return e.Address == "local/codex-mobile" && e.Kind == "output" && strings.Contains(e.Text, "Approved")
	})

	// 3. Send prompt, interrupt, kill, remove.
	ok, _, promptRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.sendPrompt", map[string]any{
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
		"text":        "go test ./...",
	})
	if !ok || !promptRes.Sent {
		t.Fatalf("unexpected demo sendPrompt: %+v", promptRes)
	}
	ok, _, intRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.interrupt", map[string]any{
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
	})
	if !ok || intRes.Status != "idle" {
		t.Fatalf("unexpected demo interrupt: %+v", intRes)
	}
	ok, _, killRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.kill", map[string]any{
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
	})
	if !ok || killRes.State != "finished" {
		t.Fatalf("unexpected demo kill: %+v", killRes)
	}
	ok, _, rmRes := dispatchTerminalsTest[TerminalActionResultDTO](t, rt, "terminals.remove", map[string]any{
		"address":     "local/codex-mobile",
		"computer_id": "comp_studio_mac",
	})
	if !ok || !rmRes.Removed {
		t.Fatalf("unexpected demo remove: %+v", rmRes)
	}

	// 4. Launch a new terminal and read it back.
	ok, _, launchRes := dispatchTerminalsTest[TerminalLaunchResultDTO](t, rt, "terminals.launch", map[string]any{
		"computer_id": "comp_studio_mac",
		"machine_id":  "prod-gpu-1",
		"preset":      "claude-review",
		"task":        "Verify Wave 4 diff",
		"name":        "wave4-reviewer",
	})
	if !ok || !launchRes.Demo || launchRes.Terminal.Name != "wave4-reviewer" || launchRes.Terminal.Machine != "prod-gpu-1" {
		t.Fatalf("unexpected demo launch: ok=%v %+v", ok, launchRes)
	}
	ok, _, launchedRead := dispatchTerminalsTest[TerminalReadResultDTO](t, rt, "terminals.read", map[string]any{
		"address":     launchRes.Terminal.Address,
		"computer_id": "comp_studio_mac",
	})
	if !ok || !strings.Contains(launchedRead.Text, "Verify Wave 4 diff") {
		t.Fatalf("expected launched terminal output, got ok=%v %+v", ok, launchedRead)
	}
}

func TestMergeHerdrMachinesPreservesNonZeroCountsAndMetadata(t *testing.T) {
	t.Parallel()
	online := true
	machRes := []herdr.MachineView{
		{Name: "remote-a", State: "connected", Version: "0.1.21", LiveCount: 0, BlockedCount: 0},
		{Name: "remote-b", State: "connected", LiveCount: -3, BlockedCount: -1},
	}
	listRes := []herdr.MachineView{
		{Name: " remote-a ", ID: "mach-a", Host: "10.0.0.10", Online: &online, LiveCount: 2, BlockedCount: 1},
		{Name: "remote-b", ID: "mach-b", Host: "10.0.0.11", Version: "0.1.21", LiveCount: 1},
	}
	statusRes := []herdr.MachineView{
		{Name: "remote-a", LiveCount: 1, BlockedCount: 0},
		{Name: "remote-b", BlockedCount: 1},
	}

	merged := mergeHerdrMachines(machRes, listRes, statusRes)
	if len(merged) != 2 {
		t.Fatalf("expected 2 merged machines, got %+v", merged)
	}
	a, b := merged[0], merged[1]
	if a.Name != "remote-a" || a.ID != "mach-a" || a.Host != "10.0.0.10" ||
		a.Version != "0.1.21" || !a.IsOnline() || a.LiveCount != 2 || a.BlockedCount != 1 {
		t.Fatalf("remote-a merge lost fields or counts: %+v", a)
	}
	if b.Name != "remote-b" || b.ID != "mach-b" || b.Host != "10.0.0.11" ||
		b.Version != "0.1.21" || b.LiveCount != 1 || b.BlockedCount != 1 {
		t.Fatalf("remote-b merge lost fields or counts: %+v", b)
	}
}

func TestTerminalsListMergesAndDerivesRemoteMachineCounts(t *testing.T) {
	t.Parallel()
	t.Run("merges non-zero counts when machines endpoint returns zero", func(t *testing.T) {
		online := true
		fakeTeamHub, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(fakeTeamHub.Close)
		fakeTeamHub.SeedAllFixtures()

		wrapped := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			idx := strings.Index(r.URL.Path, "/herdr-core")
			if idx < 0 {
				fakeTeamHub.Server.Config.Handler.ServeHTTP(w, r)
				return
			}
			sub := r.URL.Path[idx+len("/herdr-core"):]
			w.Header().Set("Content-Type", "application/json")
			switch sub {
			case "/machines":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"machines": []herdr.MachineView{
						{Name: "remote-a", State: "connected", Version: "0.1.21", LiveCount: 0, BlockedCount: 0},
						{Name: "remote-b", State: "connected", Version: "0.1.21", LiveCount: 0, BlockedCount: 0},
					},
				})
			case "/terminals":
				_ = json.NewEncoder(w).Encode(herdr.ListTerminalsResult{
					Terminals: []herdr.Terminal{},
					Machines: []herdr.MachineView{
						{Name: "remote-a", ID: "mach-a", Host: "10.0.0.10", State: "connected", Online: &online, LiveCount: 2, BlockedCount: 1},
						{Name: "remote-b", ID: "mach-b", Host: "10.0.0.11", State: "connected", Online: &online, LiveCount: 1, BlockedCount: 0},
					},
				})
			case "/status":
				_ = json.NewEncoder(w).Encode(herdr.CoreStatus{
					Available:    true,
					Version:      "0.1.21",
					LiveCount:    3,
					BlockedCount: 1,
					Machines: []herdr.MachineView{
						{Name: "remote-a", State: "connected", LiveCount: 2, BlockedCount: 1},
						{Name: "remote-b", State: "connected", LiveCount: 1, BlockedCount: 0},
					},
				})
			case "/templates":
				_ = json.NewEncoder(w).Encode(map[string]any{"templates": []herdr.TemplateInfo{}})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		t.Cleanup(wrapped.Close)

		host := newFakeHostBridge()
		cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir()})
		rt, err := StartWithOptions(cfg, host, StartOptions{CoalesceWindow: 5 * time.Millisecond})
		if err != nil {
			t.Fatalf("StartWithOptions: %v", err)
		}
		t.Cleanup(func() { _ = rt.Stop() })

		loginPayload, _ := json.Marshal(map[string]any{
			"url":              wrapped.URL,
			"email":            "alex@linger.dev",
			"password":         "linger-pass",
			"allow_plain_http": true,
		})
		loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
		if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
			t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
		}

		ok, code, res := dispatchTerminalsTest[TerminalsListResultDTO](t, rt, "terminals.list", nil)
		if !ok || code != "" {
			t.Fatalf("terminals.list failed: ok=%v code=%s", ok, code)
		}
		if len(res.Machines) != 2 {
			t.Fatalf("expected 2 machines, got %+v", res.Machines)
		}
		if res.Machines[0].Name != "remote-a" || res.Machines[0].ID != "mach-a" || res.Machines[0].Host != "10.0.0.10" ||
			res.Machines[0].LiveCount != 2 || res.Machines[0].BlockedCount != 1 {
			t.Fatalf("unexpected remote-a DTO: %+v", res.Machines[0])
		}
		if res.Machines[1].Name != "remote-b" || res.Machines[1].ID != "mach-b" || res.Machines[1].Host != "10.0.0.11" ||
			res.Machines[1].LiveCount != 1 || res.Machines[1].BlockedCount != 0 {
			t.Fatalf("unexpected remote-b DTO: %+v", res.Machines[1])
		}
		if res.CoreStatus == nil || len(res.CoreStatus.Machines) != 2 || res.CoreStatus.Machines[0].LiveCount != 2 {
			t.Fatalf("expected CoreStatus.Machines to carry merged counts, got %+v", res.CoreStatus)
		}
	})

	t.Run("derives per-machine live and blocked counts from terminals when backend omits them", func(t *testing.T) {
		harness := newFakeHerdrHarness()
		harness.machines = []herdr.MachineView{
			{Name: "remote-a", ID: "mach-a", Host: "10.0.0.10", State: "connected", Version: "0.1.21"},
			{Name: "remote-b", ID: "mach-b", Host: "10.0.0.11", State: "connected", Version: "0.1.21"},
		}
		harness.terminals = []herdr.Terminal{
			{
				Address: "remote-a/t1",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "blocked", Kind: "permission", Msg: "Approve?"},
			},
			{
				Address: "remote-a/t2",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "working", Msg: "Building"},
			},
			{
				Address: "remote-a/t3",
				State:   "finished",
				Status:  &herdr.OSCStatus{State: "blocked", Msg: "Stale finished block"},
			},
			{
				Address: "remote-b/t1",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "done", Msg: "Turn complete"},
			},
		}
		rt, _ := startConnectedTerminalsRuntime(t, harness)

		ok, code, res := dispatchTerminalsTest[TerminalsListResultDTO](t, rt, "terminals.list", nil)
		if !ok || code != "" {
			t.Fatalf("terminals.list failed: ok=%v code=%s", ok, code)
		}
		if len(res.Machines) != 2 {
			t.Fatalf("expected 2 machines, got %+v", res.Machines)
		}
		if res.Machines[0].Name != "remote-a" || res.Machines[0].LiveCount != 2 || res.Machines[0].BlockedCount != 1 {
			t.Fatalf("remote-a fallback counts wrong: %+v", res.Machines[0])
		}
		if res.Machines[1].Name != "remote-b" || res.Machines[1].LiveCount != 1 || res.Machines[1].BlockedCount != 0 {
			t.Fatalf("remote-b fallback counts wrong: %+v", res.Machines[1])
		}
	})
}
