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

func TestEventStreamDrainsFinalFrameOnRemoteEOF(t *testing.T) {
	for iter := range 64 {
		clientConn, serverConn := net.Pipe()
		releaseFinal := make(chan struct{})
		serverDone := make(chan struct{})

		go func(seq uint64) {
			defer close(serverDone)
			defer serverConn.Close()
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

			subFrame, err := ReadFrame(reader)
			if err != nil {
				return
			}
			var subReq struct {
				ID json.RawMessage `json:"id"`
			}
			if json.Unmarshal(subFrame.Payload, &subReq) != nil {
				return
			}
			ch := uint32(1)
			subResp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      subReq.ID,
				"result":  SubscribeResult{Seq: seq - 1, Channel: &ch},
			})
			if err := WriteFrame(serverConn, Frame{Channel: ControlChannel, Kind: FrameData, Payload: subResp}); err != nil {
				return
			}

			<-releaseFinal
			notif, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"method":  "event",
				"params": EventNotification{
					Seq:      seq,
					Terminal: "t1",
					Type:     "title",
					Data:     json.RawMessage(`{"title":"final"}`),
				},
			})
			// Deliver the final event frame and immediately close the connection
			// so framedCh.frames, framedCh.done, and framed.closed become ready together.
			_ = WriteFrame(serverConn, Frame{Channel: ch, Kind: FrameData, Payload: append(notif, '\n')})
		}(uint64(iter + 1))

		client := &Client{
			Dial: func(context.Context) (io.ReadWriteCloser, error) {
				return clientConn, nil
			},
		}
		fc, _, err := client.DialFramed(context.Background(), HelloParams{})
		if err != nil {
			_ = clientConn.Close()
			t.Fatalf("iter %d DialFramed: %v", iter, err)
		}
		stream, err := fc.EventsSubscribe(context.Background(), EventsSubscribeParams{})
		if err != nil {
			_ = fc.Close()
			t.Fatalf("iter %d EventsSubscribe: %v", iter, err)
		}

		// Block reader inside nextFramedRaw's select, then release final frame + EOF.
		type nextResult struct {
			msg StreamMessage
			err error
		}
		resCh := make(chan nextResult, 1)
		go func() {
			msg, nextErr := stream.Next(context.Background())
			resCh <- nextResult{msg: msg, err: nextErr}
		}()
		time.Sleep(100 * time.Microsecond)
		close(releaseFinal)

		res := <-resCh
		if res.err != nil || res.msg.Kind != StreamMessageEvent || res.msg.Event == nil || res.msg.Event.Seq != uint64(iter+1) {
			_ = fc.Close()
			<-serverDone
			t.Fatalf("iter %d dropped final event before EOF: msg=%+v err=%v", iter, res.msg, res.err)
		}
		if _, err := stream.Next(context.Background()); !errors.Is(err, io.EOF) {
			_ = fc.Close()
			<-serverDone
			t.Fatalf("iter %d expected EOF after final event, got %v", iter, err)
		}
		_ = fc.Close()
		<-serverDone
	}
}

func TestFramedConnClosedChannelsClearedOnReuseAndShutdown(t *testing.T) {
	clientConn, serverConn := net.Pipe()
	t.Cleanup(func() {
		_ = clientConn.Close()
		_ = serverConn.Close()
	})

	serverDone := make(chan struct{})
	go func() {
		defer close(serverDone)
		defer serverConn.Close()
		reader := bufio.NewReader(serverConn)

		// 1. Handshake hello(framed: true).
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

		// Helper to reply to terminal.attach with reused channel ID 7.
		replyAttach := func(earlyPayload []byte) bool {
			frame, readErr := ReadFrame(reader)
			if readErr != nil {
				return false
			}
			var req struct {
				ID json.RawMessage `json:"id"`
			}
			if json.Unmarshal(frame.Payload, &req) != nil {
				return false
			}
			resp, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": AttachResult{
					Channel:  7,
					Terminal: Terminal{Address: "t1", State: TerminalStateLive, Cols: 80, Rows: 24},
				},
			})
			var wire bytes.Buffer
			_ = WriteFrame(&wire, Frame{Channel: ControlChannel, Kind: FrameData, Payload: resp})
			if len(earlyPayload) > 0 {
				_ = WriteFrame(&wire, Frame{Channel: 7, Kind: FrameData, Payload: earlyPayload})
			}
			_, writeErr := serverConn.Write(wire.Bytes())
			return writeErr == nil
		}

		// Session 1: client closes first; server sends a stale DATA frame then
		// echoes FrameClose(7) before reusing channel 7.
		if !replyAttach(nil) {
			return
		}
		closeFrame, err := ReadFrame(reader)
		if err != nil || closeFrame.Channel != 7 || closeFrame.Kind != FrameClose {
			return
		}
		if err := WriteFrame(serverConn, Frame{Channel: 7, Kind: FrameData, Payload: []byte("stale-after-close")}); err != nil {
			return
		}
		if err := WriteFrame(serverConn, Frame{Channel: 7, Kind: FrameClose}); err != nil {
			return
		}

		// Session 2: server reuses channel 7 and coalesces early paint with the attach reply.
		if !replyAttach([]byte("reused-after-echo-close")) {
			return
		}
		// Consume credit from reading early paint, then server closes channel 7 first.
		if _, err := ReadFrame(reader); err != nil {
			return
		}
		if err := WriteFrame(serverConn, Frame{Channel: 7, Kind: FrameClose}); err != nil {
			return
		}
		// Consume client's FrameClose(7).
		if _, err := ReadFrame(reader); err != nil {
			return
		}

		// Session 3: server reuses channel 7 again after server-initiated close,
		// again coalescing early paint.
		if !replyAttach([]byte("reused-after-remote-close")) {
			return
		}
		// Drain remaining frames (credit and client close) and keep the peer
		// connection open until fc.Close() delivers EOF so readLoop does not
		// shut down FramedConn before the channel-99 assertions run.
		for {
			if _, err := ReadFrame(reader); err != nil {
				return
			}
		}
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

	// Session 1: client closes first.
	s1, err := fc.Attach(context.Background(), TerminalAttachParams{Terminal: "t1", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatalf("Attach s1: %v", err)
	}
	if err := s1.Close(); err != nil {
		t.Fatalf("s1.Close: %v", err)
	}

	// Session 2: channel 7 is reused with coalesced early paint; stale frame must not leak.
	s2, err := fc.Attach(context.Background(), TerminalAttachParams{Terminal: "t1", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatalf("Attach s2: %v", err)
	}
	buf := make([]byte, 64)
	n, err := s2.Read(buf)
	if err != nil || string(buf[:n]) != "reused-after-echo-close" {
		t.Fatalf("s2 Read=%q err=%v, want %q", string(buf[:n]), err, "reused-after-echo-close")
	}
	// Read server-initiated close EOF, then close s2 locally.
	if _, err := s2.Read(buf); !errors.Is(err, io.EOF) {
		t.Fatalf("s2 close Read err=%v, want EOF", err)
	}
	if err := s2.Close(); err != nil {
		t.Fatalf("s2.Close: %v", err)
	}

	// Session 3: channel 7 reused after server-initiated close still receives coalesced early paint.
	s3, err := fc.Attach(context.Background(), TerminalAttachParams{Terminal: "t1", Cols: 80, Rows: 24})
	if err != nil {
		t.Fatalf("Attach s3: %v", err)
	}
	n, err = s3.Read(buf)
	if err != nil || string(buf[:n]) != "reused-after-remote-close" {
		t.Fatalf("s3 Read=%q err=%v, want %q", string(buf[:n]), err, "reused-after-remote-close")
	}
	if err := s3.Close(); err != nil {
		t.Fatalf("s3.Close: %v", err)
	}

	// Direct registerChannel must clear a stale closedChannels entry even without echoed FrameClose,
	// and shutdown must clear closedChannels completely.
	ch := fc.registerChannel(99)
	fc.unregisterChannel(99)
	fc.mu.Lock()
	wasClosed := fc.closedChannels[99]
	fc.mu.Unlock()
	if !wasClosed {
		t.Fatal("expected channel 99 in closedChannels after local unregister")
	}
	_ = fc.registerChannel(99)
	fc.mu.Lock()
	stillClosed := fc.closedChannels[99]
	fc.mu.Unlock()
	if stillClosed {
		t.Fatal("registerChannel did not clear closedChannels[99] on reuse")
	}
	fc.unregisterChannel(99)
	_ = ch

	if err := fc.Close(); err != nil {
		t.Fatalf("fc.Close: %v", err)
	}
	fc.mu.Lock()
	remainingClosed := len(fc.closedChannels)
	fc.mu.Unlock()
	if remainingClosed != 0 {
		t.Fatalf("closedChannels not cleared on shutdown: len=%d", remainingClosed)
	}
	<-serverDone
}

func TestFramedConnEarlyFrameByteBudgetClosedChannelsCapAndSendCloseDeadline(t *testing.T) {
	clientConn, serverConn := net.Pipe()
	defer serverConn.Close()

	fc := &FramedConn{
		conn:              clientConn,
		reader:            bufio.NewReader(clientConn),
		pending:           make(map[uint64]chan rpcResult),
		channels:          make(map[uint32]*framedChannel),
		earlyFrames:       make(map[uint32][]Frame),
		closedChannels:    make(map[uint32]bool),
		closeWriteTimeout: 30 * time.Millisecond,
		closed:            make(chan struct{}),
	}
	defer fc.Close()

	// 1. Total earlyFrames byte budget prevents unbounded buffering across channels.
	chunk := make([]byte, 1<<20) // 1 MiB
	for ch := uint32(1); ch <= 10; ch++ {
		fc.dispatchChannel(Frame{Channel: ch, Kind: FrameData, Payload: chunk})
	}
	fc.mu.Lock()
	bufferedBytes := fc.earlyFrameBytes
	fc.mu.Unlock()
	if bufferedBytes > maxEarlyFrameBytes || bufferedBytes != maxEarlyFrameBytes {
		t.Fatalf("earlyFrameBytes=%d, want %d", bufferedBytes, maxEarlyFrameBytes)
	}
	// Registering channel 1 releases its early frame bytes back to the budget.
	_ = fc.registerChannel(1)
	fc.mu.Lock()
	afterRegisterBytes := fc.earlyFrameBytes
	fc.mu.Unlock()
	if afterRegisterBytes != maxEarlyFrameBytes-len(chunk) {
		t.Fatalf("after registerChannel earlyFrameBytes=%d, want %d", afterRegisterBytes, maxEarlyFrameBytes-len(chunk))
	}
	fc.unregisterChannel(1)

	// 2. closedChannels evicts oldest entries instead of growing unboundedly.
	for ch := uint32(100); ch < uint32(100+maxClosedChannels+250); ch++ {
		_ = fc.registerChannel(ch)
		fc.unregisterChannel(ch)
	}
	fc.mu.Lock()
	closedLen := len(fc.closedChannels)
	oldestPresent := fc.closedChannels[100]
	newestPresent := fc.closedChannels[uint32(100+maxClosedChannels+249)]
	fc.mu.Unlock()
	if closedLen > maxClosedChannels {
		t.Fatalf("closedChannels len=%d exceeds maxClosedChannels=%d", closedLen, maxClosedChannels)
	}
	if oldestPresent {
		t.Fatal("expected oldest closed channel 100 to have been evicted")
	}
	if !newestPresent {
		t.Fatal("expected newest closed channel to remain tracked")
	}

	// 3. Stalled peer (serverConn never reads): AttachSession.Close and SendClose must
	// not block indefinitely and must still unregister the channel.
	stalledCh := fc.registerChannel(777)
	session := &AttachSession{
		Result:     AttachResult{Channel: 777},
		conn:       fc,
		channel:    stalledCh,
		closedChan: make(chan struct{}),
	}
	start := time.Now()
	_ = session.Close()
	elapsed := time.Since(start)
	if elapsed > time.Second {
		t.Fatalf("AttachSession.Close blocked for %v on stalled peer", elapsed)
	}
	fc.mu.Lock()
	_, stillRegistered := fc.channels[777]
	fc.mu.Unlock()
	if stillRegistered {
		t.Fatal("channel 777 was not unregistered on stalled peer close")
	}
}
