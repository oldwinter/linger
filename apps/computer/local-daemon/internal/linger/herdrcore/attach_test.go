package herdrcore

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

func TestAttachSessionBidirectionalFramedStream(t *testing.T) {
	srv := newFakeCoreServer(t)
	srv.setTerminal(Terminal{Address: "vps/t7", State: TerminalStateLive, Cwd: "/srv/app", Cols: 120, Rows: 40})
	// Early paint emitted right after terminal.attach reply before client finishes registering.
	srv.earlyPaintBytes = []byte("\x1b[2Jinitial-paint")

	client := &Client{Socket: srv.socket}
	var observedResize [2]uint16
	session, err := client.AttachWithOptions(context.Background(), TerminalAttachParams{
		Terminal:            "vps/t7",
		Cols:                100,
		Rows:                30,
		Observe:             true,
		History:             200,
		ResizeNotifications: true,
		Resumed:             true,
	}, AttachOptions{
		OnResize: func(cols, rows uint16) {
			observedResize = [2]uint16{cols, rows}
		},
	})
	if err != nil {
		t.Fatalf("AttachWithOptions: %v", err)
	}
	defer session.Close()

	if !session.Result.ResizeNotifications || !session.Result.AutomaticInput || session.Result.Channel == 0 {
		t.Fatalf("AttachResult=%+v", session.Result)
	}

	// Verify exact terminal.attach params reached the fake core.
	reqs := srv.recordedRequests()
	var attachParams map[string]any
	for _, r := range reqs {
		if r.Method == "terminal.attach" {
			attachParams = r.Params
		}
	}
	if attachParams["terminal"] != "vps/t7" || attachParams["observe"] != true ||
		attachParams["resize_notifications"] != true || attachParams["resumed"] != true {
		t.Fatalf("attachParams=%+v", attachParams)
	}

	// Read initial paint (must not be dropped even though server wrote it immediately).
	buf := make([]byte, 64)
	n, err := session.Read(buf)
	if err != nil || string(buf[:n]) != "\x1b[2Jinitial-paint" {
		t.Fatalf("initial Read=%q err=%v", string(buf[:n]), err)
	}

	srv.mu.Lock()
	peer := srv.attachChannels[session.Result.Channel]
	srv.mu.Unlock()
	if peer == nil {
		t.Fatal("missing fake attach peer")
	}

	// Auto-credit for initial paint must arrive on server.
	creditFrame := receiveFrame(t, peer.received)
	if creditFrame.Kind != FrameCredit {
		t.Fatalf("expected FrameCredit, got kind=%d", creditFrame.Kind)
	}
	if credit, err := DecodeCredit(creditFrame.Payload); err != nil || credit != uint32(len(srv.earlyPaintBytes)) {
		t.Fatalf("credit=%d err=%v", credit, err)
	}

	// Send viewer input, automatic input, resize, and focus.
	if _, err := session.Write([]byte("ls\r")); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if _, err := session.WriteAutomatic([]byte("auto")); err != nil {
		t.Fatalf("WriteAutomatic: %v", err)
	}
	if err := session.Resize(132, 42); err != nil {
		t.Fatalf("Resize: %v", err)
	}
	if err := session.SetFocus(true); err != nil {
		t.Fatalf("SetFocus: %v", err)
	}

	fData := receiveFrame(t, peer.received)
	if fData.Kind != FrameData || string(fData.Payload) != "ls\r" {
		t.Fatalf("fData=%+v", fData)
	}
	fAuto := receiveFrame(t, peer.received)
	if fAuto.Kind != FrameAutomaticInput || string(fAuto.Payload) != "auto" {
		t.Fatalf("fAuto=%+v", fAuto)
	}
	fResize := receiveFrame(t, peer.received)
	if cols, rows, err := DecodeResize(fResize.Payload); fResize.Kind != FrameResize || err != nil || cols != 132 || rows != 42 {
		t.Fatalf("fResize=%+v (%d,%d) err=%v", fResize, cols, rows, err)
	}
	fFocus := receiveFrame(t, peer.received)
	if focused, err := DecodeFocus(fFocus.Payload); fFocus.Kind != FrameFocus || err != nil || !focused {
		t.Fatalf("fFocus=%+v focused=%v err=%v", fFocus, focused, err)
	}

	// Server sends observer RESIZE followed by replacement paint.
	peer.writeMu.Lock()
	_ = WriteFrame(peer.conn, Frame{Channel: peer.channel, Kind: FrameResize, Payload: EncodeResize(95, 28)})
	_ = WriteFrame(peer.conn, Frame{Channel: peer.channel, Kind: FrameData, Payload: []byte("repainted")})
	peer.writeMu.Unlock()

	n, err = session.Read(buf)
	if err != nil || string(buf[:n]) != "repainted" {
		t.Fatalf("repainted Read=%q err=%v", string(buf[:n]), err)
	}
	if observedResize != [2]uint16{95, 28} {
		t.Fatalf("observedResize=%v, want [95 28]", observedResize)
	}

	// Close sends FrameClose and ends subsequent reads cleanly.
	if err := session.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Drain auto-credit from "repainted" then expect FrameClose.
	var sawClose bool
	for range 4 {
		frame := receiveFrame(t, peer.received)
		if frame.Kind == FrameClose {
			sawClose = true
			break
		}
	}
	if !sawClose {
		t.Fatal("expected FrameClose on session.Close")
	}
	if _, err := session.Read(buf); !errors.Is(err, io.EOF) {
		t.Fatalf("post-close Read err=%v, want EOF", err)
	}
	if _, err := session.Write([]byte("late")); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("post-close Write err=%v, want ErrClosedPipe", err)
	}
}

func TestAttachManualCreditAndServerClose(t *testing.T) {
	srv := newFakeCoreServer(t)
	srv.attachAutomatic = false
	srv.setTerminal(Terminal{Address: "t1", State: TerminalStateLive, Cwd: "/repo"})

	client := &Client{Socket: srv.socket}
	session, err := client.AttachWithOptions(context.Background(), TerminalAttachParams{
		Terminal: "t1",
		Cols:     80,
		Rows:     24,
	}, AttachOptions{ManualCredit: true})
	if err != nil {
		t.Fatalf("AttachWithOptions: %v", err)
	}
	defer session.Close()

	srv.mu.Lock()
	peer := srv.attachChannels[session.Result.Channel]
	srv.mu.Unlock()

	// WriteAutomatic falls back to FrameData when AutomaticInput is false.
	if _, err := session.WriteAutomatic([]byte("fallback")); err != nil {
		t.Fatalf("WriteAutomatic: %v", err)
	}
	frame := receiveFrame(t, peer.received)
	if frame.Kind != FrameData || !bytes.Equal(frame.Payload, []byte("fallback")) {
		t.Fatalf("expected FrameData fallback, got %+v", frame)
	}

	// Server emits DATA then CLOSE; manual credit must NOT send credit automatically.
	peer.writeMu.Lock()
	_ = WriteFrame(peer.conn, Frame{Channel: peer.channel, Kind: FrameData, Payload: []byte("chunk")})
	_ = WriteFrame(peer.conn, Frame{Channel: peer.channel, Kind: FrameClose})
	peer.writeMu.Unlock()

	ev, err := session.NextEvent(context.Background())
	if err != nil || ev.Kind != FrameData || string(ev.Data) != "chunk" {
		t.Fatalf("NextEvent=%+v err=%v", ev, err)
	}
	select {
	case unexpected := <-peer.received:
		t.Fatalf("unexpected auto frame in manual credit mode: %+v", unexpected)
	case <-time.After(50 * time.Millisecond):
	}

	if err := session.SendCredit(5); err != nil {
		t.Fatalf("SendCredit: %v", err)
	}
	creditFrame := receiveFrame(t, peer.received)
	if c, err := DecodeCredit(creditFrame.Payload); creditFrame.Kind != FrameCredit || err != nil || c != 5 {
		t.Fatalf("manual credit=%+v c=%d err=%v", creditFrame, c, err)
	}

	ev, err = session.NextEvent(context.Background())
	if !errors.Is(err, io.EOF) || ev.Kind != FrameClose {
		t.Fatalf("expected server close EOF, got ev=%+v err=%v", ev, err)
	}
}

func receiveFrame(t *testing.T, ch <-chan Frame) Frame {
	t.Helper()
	select {
	case frame := <-ch:
		return frame
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for frame")
		return Frame{}
	}
}

func TestFramedConnConcurrentDispatchAndCloseNoPanic(t *testing.T) {
	srv := newFakeCoreServer(t)
	srv.setTerminal(Terminal{Address: "t1", State: TerminalStateLive, Cwd: "/repo"})

	client := &Client{Socket: srv.socket}
	for range 8 {
		session, err := client.AttachWithOptions(context.Background(), TerminalAttachParams{
			Terminal: "t1",
			Cols:     80,
			Rows:     24,
		}, AttachOptions{})
		if err != nil {
			t.Fatalf("AttachWithOptions: %v", err)
		}

		srv.mu.Lock()
		peer := srv.attachChannels[session.Result.Channel]
		srv.mu.Unlock()
		if peer == nil {
			t.Fatal("missing attach peer")
		}

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			payload := bytes.Repeat([]byte("A"), 512)
			for range 128 {
				peer.writeMu.Lock()
				writeErr := WriteFrame(peer.conn, Frame{
					Channel: peer.channel,
					Kind:    FrameData,
					Payload: payload,
				})
				peer.writeMu.Unlock()
				if writeErr != nil {
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			buf := make([]byte, 256)
			for range 16 {
				if _, readErr := session.Read(buf); readErr != nil {
					return
				}
			}
		}()

		time.Sleep(5 * time.Millisecond)
		_ = session.Close()
		wg.Wait()
	}
}

func TestFramedConnControlReplyCleanupNoDeadlock(t *testing.T) {
	clientConn, serverConn := net.Pipe()
	t.Cleanup(func() {
		_ = clientConn.Close()
		_ = serverConn.Close()
	})

	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		reader := bufio.NewReader(serverConn)
		line, err := readJSONLine(reader)
		if err != nil {
			return
		}
		var helloReq struct {
			ID json.RawMessage `json:"id"`
		}
		if json.Unmarshal(line, &helloReq) != nil {
			return
		}
		helloResp, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      helloReq.ID,
			"result": HelloResult{
				Core:       CoreInfo{ID: "core-1", Name: "pipe"},
				Framed:     true,
				Generation: ProtocolGeneration,
				Version:    "0.1.21",
			},
		})
		if _, err := serverConn.Write(append(helloResp, '\n')); err != nil {
			return
		}

		// Read first framed call (whose client ctx will be canceled), then send
		// duplicate responses for that ID to prove readLoop never blocks.
		firstFrame, err := ReadFrame(reader)
		if err != nil {
			return
		}
		var firstReq struct {
			ID json.RawMessage `json:"id"`
		}
		_ = json.Unmarshal(firstFrame.Payload, &firstReq)
		dupResp, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      firstReq.ID,
			"result":  StatusResult{PID: 1},
		})
		for range 3 {
			if err := WriteFrame(serverConn, Frame{Channel: ControlChannel, Kind: FrameData, Payload: dupResp}); err != nil {
				return
			}
		}

		secondFrame, err := ReadFrame(reader)
		if err != nil {
			return
		}
		var secondReq struct {
			ID json.RawMessage `json:"id"`
		}
		_ = json.Unmarshal(secondFrame.Payload, &secondReq)
		okResp, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      secondReq.ID,
			"result":  StatusResult{PID: 999},
		})
		_ = WriteFrame(serverConn, Frame{Channel: ControlChannel, Kind: FrameData, Payload: okResp})
	}()

	client := &Client{
		Dial: func(context.Context) (io.ReadWriteCloser, error) {
			return clientConn, nil
		},
	}
	fc, _, err := client.DialFramed(context.Background(), HelloParams{})
	if err != nil {
		t.Fatalf("DialFramed: %v", err)
	}
	defer fc.Close()

	cancelCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	var ignored StatusResult
	_ = fc.Call(cancelCtx, "server.status", nil, &ignored)

	callCtx, callCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer callCancel()
	var status StatusResult
	if err := fc.Call(callCtx, "server.status", nil, &status); err != nil {
		t.Fatalf("second Call after duplicate replies failed: %v", err)
	}
	if status.PID != 999 {
		t.Fatalf("PID=%d, want 999", status.PID)
	}
	_ = fc.Close()
	<-serverDone
}
