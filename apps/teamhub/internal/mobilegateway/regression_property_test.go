package mobilegateway

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"pgregory.net/rapid"
)

func propNewTestSession(ctx context.Context, asyncCap int, pending bool, handler http.Handler) (*session, context.CancelCauseFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	sctx, cancel := context.WithCancelCause(ctx)
	gw := &Gateway{
		handler: handler,
		logger:  slog.New(slog.DiscardHandler),
	}
	s := &session{
		gateway: gw,
		phone: Phone{
			ID:               "phone_prop",
			Pending:          pending,
			ConfirmationCode: "123456",
		},
		logger:      slog.New(slog.DiscardHandler),
		ctx:         sctx,
		cancel:      cancel,
		outbound:    newOutboundQueue(sctx),
		pacer:       newBulkPacer(false, time.Now),
		asyncResets: make(chan struct{}, asyncCap),
		streams:     map[uint32]*stream{},
	}
	return s, cancel
}

func propCipherPair(rt *rapid.T) (*noise.CipherState, *noise.CipherState) {
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	staticKey, err := NewStaticKey(secret)
	if err != nil {
		rt.Fatalf("NewStaticKey: %v", err)
	}
	resp, err := newResponder(staticKey)
	if err != nil {
		rt.Fatalf("newResponder: %v", err)
	}
	phoneStatic, err := cipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		rt.Fatalf("GenerateKeypair: %v", err)
	}
	initState, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   cipherSuite,
		Pattern:       noise.HandshakeXK,
		Initiator:     true,
		Prologue:      prologue(staticKey.Public()),
		StaticKeypair: phoneStatic,
		PeerStatic:    staticKey.Public(),
	})
	if err != nil {
		rt.Fatalf("NewHandshakeState: %v", err)
	}
	m1, _, _, err := initState.WriteMessage(nil, nil)
	if err != nil {
		rt.Fatalf("WriteMessage m1: %v", err)
	}
	if err := resp.readFirst(m1); err != nil {
		rt.Fatalf("readFirst: %v", err)
	}
	m2, err := resp.writeSecond()
	if err != nil {
		rt.Fatalf("writeSecond: %v", err)
	}
	if _, _, _, err := initState.ReadMessage(nil, m2); err != nil {
		rt.Fatalf("ReadMessage m2: %v", err)
	}
	m3, _, _, err := initState.WriteMessage(nil, []byte(`{"type":"resume"}`))
	if err != nil {
		rt.Fatalf("WriteMessage m3: %v", err)
	}
	_, _, recv, send, err := resp.readThird(m3)
	if err != nil {
		rt.Fatalf("readThird: %v", err)
	}
	return recv, send
}

func assertStreamQueueInvariants(rt *rapid.T, st *stream, expectedCount, expectedBytes int) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if len(st.queue) > maxStreamQueuedFrames {
		rt.Fatalf("queue count %d exceeded maxStreamQueuedFrames %d", len(st.queue), maxStreamQueuedFrames)
	}
	if st.queued < 0 || st.queued > streamWindow {
		rt.Fatalf("queued bytes %d outside [0, %d]", st.queued, streamWindow)
	}
	sum := 0
	for _, item := range st.queue {
		sum += len(item.data)
	}
	if st.queued != sum {
		rt.Fatalf("st.queued=%d != actual sum %d", st.queued, sum)
	}
	if expectedCount >= 0 && len(st.queue) != expectedCount {
		rt.Fatalf("len(st.queue)=%d want %d", len(st.queue), expectedCount)
	}
	if expectedBytes >= 0 && st.queued != expectedBytes {
		rt.Fatalf("st.queued=%d want %d", st.queued, expectedBytes)
	}
}

// Regression commits: e3368f5df
func TestPropertyStreamQueueFrameCountAndWindowCap(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		s, cancel := propNewTestSession(context.Background(), 4, false, nil)
		defer cancel(nil)
		st := newStream(s, 1)
		defer st.finish()

		mode := rapid.IntRange(0, 2).Draw(rt, "mode")
		var model [][]byte
		modelBytes := 0

		steps := rapid.IntRange(10, 620).Draw(rt, "steps")
		if mode == 0 {
			// Force surpassing maxStreamQueuedFrames with 0-byte frames.
			steps = maxStreamQueuedFrames + rapid.IntRange(1, 32).Draw(rt, "extra_zero_frames")
		}

		for i := range steps {
			doDrain := mode == 2 && len(model) > 0 && rapid.IntRange(0, 5).Draw(rt, fmt.Sprintf("drain_%d", i)) == 0
			if doDrain {
				item, err := st.next()
				if err != nil {
					rt.Fatalf("next on non-empty queue failed: %v", err)
				}
				want := model[0]
				model = model[1:]
				modelBytes -= len(want)
				if !bytes.Equal(item.data, want) {
					rt.Fatalf("next payload mismatch: got len %d want len %d", len(item.data), len(want))
				}
				assertStreamQueueInvariants(rt, st, len(model), modelBytes)
				continue
			}

			var payloadLen int
			switch mode {
			case 0:
				payloadLen = 0
			case 1:
				// Mix 0-byte, tiny, medium, and oversized payloads.
				bucket := rapid.IntRange(0, 3).Draw(rt, fmt.Sprintf("bucket_%d", i))
				switch bucket {
				case 0:
					payloadLen = 0
				case 1:
					payloadLen = rapid.IntRange(1, 32).Draw(rt, fmt.Sprintf("tiny_%d", i))
				case 2:
					payloadLen = rapid.IntRange(1024, 32768).Draw(rt, fmt.Sprintf("med_%d", i))
				default:
					payloadLen = rapid.IntRange(streamWindow/2, streamWindow+1024).Draw(rt, fmt.Sprintf("big_%d", i))
				}
			default:
				payloadLen = rapid.SampledFrom([]int{0, 1, 7, 1024, 16384, 65536, streamWindow + 1}).Draw(rt, fmt.Sprintf("mix_%d", i))
			}

			payload := make([]byte, payloadLen)
			if payloadLen > 0 {
				payload[0] = byte(i)
				payload[payloadLen-1] = byte(i ^ 0x5a)
			}

			wantErr := len(model) >= maxStreamQueuedFrames || modelBytes+payloadLen > streamWindow
			err := st.deliver(frameData, payload)
			if wantErr {
				if !errors.Is(err, errFlowControl) {
					rt.Fatalf("deliver step %d (count=%d, bytes=%d, add=%d): err=%v want errFlowControl",
						i, len(model), modelBytes, payloadLen, err)
				}
			} else {
				if err != nil {
					rt.Fatalf("deliver step %d (count=%d, bytes=%d, add=%d): unexpected err=%v",
						i, len(model), modelBytes, payloadLen, err)
				}
				model = append(model, payload)
				modelBytes += payloadLen
			}
			assertStreamQueueInvariants(rt, st, len(model), modelBytes)
		}
	})
}

// Regression commits: 5c55ee18e, e3368f5df
func TestPropertyStreamBodyLifecycleStateMachine(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		s, cancel := propNewTestSession(context.Background(), 4, false, nil)
		defer cancel(nil)
		st := newStream(s, 3)
		defer st.finish()
		br := &bodyReader{stream: st}

		var (
			modelQueue   [][]byte
			modelQueued  int
			modelPending []byte
			inputDone    bool
			inputClosed  bool
			abortedCause error
		)

		drainWindowFrames := func() int {
			count := 0
			for {
				item, _, ok := s.outbound.next(time.Now(), s.pacer)
				if !ok {
					return count
				}
				f, err := decodeFrame(item.plaintext)
				if err != nil {
					rt.Fatalf("decodeFrame from out: %v", err)
				}
				if f.kind == frameWindow {
					count++
				}
			}
		}

		steps := rapid.IntRange(10, 60).Draw(rt, "steps")
		for i := range steps {
			action := rapid.IntRange(0, 4).Draw(rt, fmt.Sprintf("act_%d", i))
			switch action {
			case 0: // deliver
				size := rapid.SampledFrom([]int{0, 1, 13, 512, 4096, 33000}).Draw(rt, fmt.Sprintf("sz_%d", i))
				payload := make([]byte, size)
				for j := range payload {
					payload[j] = byte((i + j) & 0xff)
				}
				err := st.deliver(frameData, payload)
				if abortedCause != nil || inputDone || inputClosed {
					if err != nil {
						rt.Fatalf("deliver after done/close/abort returned err=%v, want nil no-op", err)
					}
				} else if len(modelQueue) >= maxStreamQueuedFrames || modelQueued+size > streamWindow {
					if !errors.Is(err, errFlowControl) {
						rt.Fatalf("deliver overflow err=%v want errFlowControl", err)
					}
				} else {
					if err != nil {
						rt.Fatalf("deliver valid payload failed: %v", err)
					}
					modelQueue = append(modelQueue, payload)
					modelQueued += size
					modelPending = append(modelPending, payload...)
				}

			case 1: // bodyReader.Read (non-blocking whenever data or terminal state exists)
				canReadNow := len(modelPending) > 0 || inputDone || inputClosed || abortedCause != nil
				if !canReadNow {
					continue
				}
				bufLen := rapid.IntRange(1, 2048).Draw(rt, fmt.Sprintf("buf_%d", i))
				buf := make([]byte, bufLen)
				if inputDone {
					// Drain any pre-existing window frames before draining post-finishInput.
					drainWindowFrames()
				}
				n, err := br.Read(buf)
				if inputClosed {
					if n != 0 || !errors.Is(err, http.ErrBodyReadAfterClose) {
						rt.Fatalf("Read after Close = (%d, %v), want (0, ErrBodyReadAfterClose)", n, err)
					}
				} else if abortedCause != nil && len(br.leftover) == 0 && n == 0 {
					if !errors.Is(err, abortedCause) {
						rt.Fatalf("Read after abort = (%d, %v), want cause %v", n, err, abortedCause)
					}
				} else if n > 0 {
					if err != nil {
						rt.Fatalf("Read returned n=%d with err=%v", n, err)
					}
					if n > len(modelPending) || !bytes.Equal(buf[:n], modelPending[:n]) {
						rt.Fatalf("Read bytes mismatch: got %d bytes", n)
					}
					modelPending = modelPending[n:]
					// Sync modelQueue with st.queue length after consumption.
					st.mu.Lock()
					consumed := len(modelQueue) - len(st.queue)
					st.mu.Unlock()
					for range consumed {
						modelQueued -= len(modelQueue[0])
						modelQueue = modelQueue[1:]
					}
				} else if inputDone && len(modelPending) == 0 {
					if !errors.Is(err, io.EOF) {
						rt.Fatalf("Read at EOF = (%d, %v), want io.EOF", n, err)
					}
				}
				if inputDone {
					if wf := drainWindowFrames(); wf != 0 {
						rt.Fatalf("draining after finishInput emitted %d window frames, want 0", wf)
					}
				}

			case 2: // finishInput
				if !inputDone && !inputClosed && abortedCause == nil {
					drainWindowFrames()
					st.finishInput()
					inputDone = true
				}

			case 3: // bodyReader.Close (closeInput)
				if !inputClosed && abortedCause == nil {
					if err := br.Close(); err != nil {
						rt.Fatalf("bodyReader.Close: %v", err)
					}
					inputClosed = true
					modelQueue = nil
					modelQueued = 0
					modelPending = nil
					if st.ctx.Err() != nil {
						rt.Fatalf("bodyReader.Close canceled st.ctx: %v", st.ctx.Err())
					}
					st.mu.Lock()
					if st.queue != nil || st.queued != 0 || st.credit != 0 {
						st.mu.Unlock()
						rt.Fatalf("closeInput did not clear queue/queued/credit")
					}
					st.mu.Unlock()
				}

			case 4: // abort
				if abortedCause == nil {
					cause := fmt.Errorf("abort_cause_%d", i)
					st.abort(cause)
					abortedCause = cause
					modelQueue = nil
					modelQueued = 0
					if !errors.Is(context.Cause(st.ctx), cause) {
						rt.Fatalf("context.Cause(st.ctx)=%v want %v", context.Cause(st.ctx), cause)
					}
					st.mu.Lock()
					if st.queue != nil || st.queued != 0 || st.credit != 0 {
						st.mu.Unlock()
						rt.Fatalf("abort did not clear queue/queued/credit")
					}
					st.mu.Unlock()
				}
			}

			// Universal queue invariant on every step.
			assertStreamQueueInvariants(rt, st, -1, -1)
		}

		// Verify finishInput drain emits zero window credit and ends in io.EOF on a fresh stream.
		st2 := newStream(s, 5)
		defer st2.finish()
		br2 := &bodyReader{stream: st2}
		chunks := rapid.IntRange(1, 8).Draw(rt, "finish_chunks")
		var expectedAll []byte
		for c := range chunks {
			sz := rapid.IntRange(1, 12000).Draw(rt, fmt.Sprintf("finish_sz_%d", c))
			b := bytes.Repeat([]byte{byte('a' + c)}, sz)
			if err := st2.deliver(frameData, b); err != nil {
				rt.Fatalf("st2 deliver: %v", err)
			}
			expectedAll = append(expectedAll, b...)
		}
		drainWindowFrames()
		st2.finishInput()
		gotAll, err := io.ReadAll(br2)
		if err != nil {
			rt.Fatalf("ReadAll after finishInput: %v", err)
		}
		if !bytes.Equal(gotAll, expectedAll) {
			rt.Fatalf("ReadAll mismatch: got %d bytes want %d", len(gotAll), len(expectedAll))
		}
		if wf := drainWindowFrames(); wf != 0 {
			rt.Fatalf("ReadAll after finishInput emitted %d window frames, want 0", wf)
		}

		// Verify blocked Read wakes promptly on bodyReader.Close without canceling st.ctx.
		st3 := newStream(s, 7)
		defer st3.finish()
		br3 := &bodyReader{stream: st3}
		errCh := make(chan error, 1)
		go func() {
			var b [16]byte
			_, err := br3.Read(b[:])
			errCh <- err
		}()
		time.Sleep(time.Millisecond)
		_ = br3.Close()
		select {
		case err := <-errCh:
			if !errors.Is(err, http.ErrBodyReadAfterClose) {
				rt.Fatalf("blocked Read after Close err=%v want ErrBodyReadAfterClose", err)
			}
		case <-time.After(time.Second):
			rt.Fatal("blocked Read did not unblock on bodyReader.Close")
		}
		if st3.ctx.Err() != nil {
			rt.Fatalf("bodyReader.Close canceled st3.ctx: %v", st3.ctx.Err())
		}
	})
}

// Regression commits: e3368f5df, 5c55ee18e
func TestPropertySessionApproveNonblockingAndGuard(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		urgentCap := controlQueueDepth
		urgentFill := rapid.IntRange(0, urgentCap).Draw(rt, "urgent_fill")
		pending := rapid.Bool().Draw(rt, "pending")
		preClosing := rapid.Bool().Draw(rt, "pre_closing")
		callers := rapid.IntRange(1, 6).Draw(rt, "callers")
		digest := rapid.SliceOfN(rapid.Byte(), 1, 32).Draw(rt, "digest")

		s, cancel := propNewTestSession(context.Background(), 4, pending, nil)
		defer cancel(nil)
		for range urgentFill {
			if !s.tryControl([]byte("filler")) {
				rt.Fatal("failed to fill control queue")
			}
		}
		if preClosing {
			s.mu.Lock()
			s.closing = true
			s.mu.Unlock()
		}

		done := make(chan struct{})
		var wg sync.WaitGroup
		for range callers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				s.approve(digest)
			}()
		}
		go func() {
			wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(time.Second):
			rt.Fatal("approve blocked")
		}

		switch {
		case !pending || preClosing:
			if len(s.outbound.control) != urgentFill {
				rt.Fatalf("no-op approve changed urgent len from %d to %d", urgentFill, len(s.outbound.control))
			}
			if s.pending() != pending {
				rt.Fatalf("no-op approve mutated pending state")
			}
			if s.ctx.Err() != nil {
				rt.Fatalf("no-op approve canceled ctx: %v", s.ctx.Err())
			}
		case urgentFill == urgentCap:
			if !errors.Is(context.Cause(s.ctx), errControlQueueFull) {
				rt.Fatalf("full urgent approve cause=%v want errControlQueueFull", context.Cause(s.ctx))
			}
			s.mu.Lock()
			closing := s.closing
			stillPending := s.phone.Pending
			s.mu.Unlock()
			if !closing || !stillPending {
				rt.Fatalf("full urgent approve closing=%v pending=%v want true, true", closing, stillPending)
			}
		default:
			if s.pending() {
				rt.Fatal("approve with queue room left session pending")
			}
			if len(s.outbound.control) != urgentFill+1 {
				rt.Fatalf("expected exactly one approved control frame, urgent len=%d want %d", len(s.outbound.control), urgentFill+1)
			}
			phone := s.currentPhone()
			if phone.ConfirmationCode != "" {
				rt.Fatalf("ConfirmationCode not cleared: %q", phone.ConfirmationCode)
			}
			if !bytes.Equal(phone.SessionDigest, digest) {
				rt.Fatalf("SessionDigest mismatch")
			}
			// Mutating caller's digest must not mutate stored SessionDigest.
			digest[0] ^= 0xff
			if bytes.Equal(s.currentPhone().SessionDigest, digest) {
				rt.Fatal("approve did not defensively copy digest")
			}
		}
	})
}

// Regression commits: e3368f5df, 5c55ee18e
func TestPropertySessionEnqueueAsyncResetAndGoroutineDrain(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: bounded asyncResets under full s.out and canceled enqueue/tryEnqueue.
		outCap := urgentQueueDepth
		asyncCap := rapid.IntRange(1, 6).Draw(rt, "async_cap")
		resetBurst := rapid.IntRange(asyncCap+1, asyncCap+20).Draw(rt, "reset_burst")
		cause := fmt.Errorf("session_cause_%d", rapid.IntRange(1, 1000).Draw(rt, "cause_id"))

		s, cancel := propNewTestSession(context.Background(), asyncCap, false, nil)
		defer cancel(nil)
		for range outCap {
			if !s.tryReset(1, []byte("full")) {
				rt.Fatal("failed to fill urgent queue")
			}
		}
		for i := range resetBurst {
			s.emitResetAsync(uint32(2*i+1), resetPayload{Code: "TOO_MANY_STREAMS"})
			if got := len(s.asyncResets); got > cap(s.asyncResets) {
				rt.Fatalf("asyncResets len %d > cap %d", got, cap(s.asyncResets))
			}
		}
		if got := len(s.asyncResets); got > asyncCap {
			rt.Fatalf("asyncResets exceeded cap: %d > %d", got, asyncCap)
		}

		// Shutdown with cause must unblock all async reset goroutines and drain streamWG.
		s.shutdown(cause)
		s.streamWG.Wait()
		if len(s.asyncResets) != 0 {
			rt.Fatalf("asyncResets leaked %d slots after shutdown drain", len(s.asyncResets))
		}

		// Shutdown has cleared the queue. Neither path may submit new work.
		kind := rapid.SampledFrom([]frameType{frameData, frameReset, frameControl, frameEnd}).Draw(rt, "canceled_kind")
		payload := rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(rt, "canceled_payload")
		if s.tryReset(1, payload) {
			rt.Fatal("tryEnqueue succeeded on canceled session")
		}
		if err := s.emitUrgent(context.Background(), kind, 1, payload); !errors.Is(err, cause) {
			rt.Fatalf("enqueue on canceled session err=%v want %v", err, cause)
		}
		if len(s.outbound.urgent) != 0 {
			rt.Fatalf("enqueue/tryEnqueue wrote %d items onto canceled session", len(s.outbound.urgent))
		}

		// Part B: concurrent open, emitResetAsync, and shutdown drain all streamWG goroutines before run exits.
		recv, send := propCipherPair(rt)
		wireServer, wireClient := newPipe()
		defer wireClient.Close(closeNormal, "")

		var activeHandlers atomic.Int32
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			activeHandlers.Add(1)
			defer activeHandlers.Add(-1)
			select {
			case <-r.Context().Done():
			case <-time.After(500 * time.Microsecond):
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("ok"))
		})

		s2, cancel2 := propNewTestSession(context.Background(), 4, false, handler)
		defer cancel2(nil)
		s2.wire = wireServer
		s2.recv = recv
		s2.send = send

		runDone := make(chan struct{})
		go func() {
			defer close(runDone)
			s2.run()
		}()

		openCount := rapid.IntRange(2, 12).Draw(rt, "open_count")
		validHead, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/me"})
		var opsWG sync.WaitGroup
		for i := range openCount {
			streamID := uint32(2*i + 1)
			opsWG.Add(1)
			go func(id uint32) {
				defer opsWG.Done()
				_ = s2.open(frame{kind: frameRequest, stream: id, payload: validHead})
				s2.emitResetAsync(id, resetPayload{Code: "ABORTED"})
			}(streamID)
		}
		opsWG.Add(1)
		go func() {
			defer opsWG.Done()
			time.Sleep(200 * time.Microsecond)
			s2.shutdown(io.EOF)
			wireClient.Close(closeNormal, "")
		}()
		opsWG.Wait()

		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			rt.Fatal("session.run did not exit and drain goroutines")
		}
		if active := activeHandlers.Load(); active != 0 {
			rt.Fatalf("session.run returned with %d handler goroutines still active", active)
		}
	})
}

// Regression commits: e3368f5df
func TestPropertyWSWireReadWithIdleTimeout(t *testing.T) {
	t.Parallel()
	newWSPairServer := func(t *testing.T) (string, chan *wsWire) {
		t.Helper()
		ch := make(chan *wsWire, 1)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			ch <- newWSWire(conn)
		}))
		t.Cleanup(srv.Close)
		return "ws" + strings.TrimPrefix(srv.URL, "http"), ch
	}

	// Run the real-time WebSocket ping deadline renewal property in a dedicated
	// parallel subtest with bounded real-time cases so 100 rapid draws of the
	// fast timeout/frame/cancel modes do not pay ~30x 275ms of real sleep waits.
	t.Run("ping_renews_idle_deadline", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			idle    time.Duration
			pings   int
			payload []byte
		}{
			{idle: 160 * time.Millisecond, pings: 4, payload: []byte("ping-renew-1")},
			{idle: 180 * time.Millisecond, pings: 4, payload: []byte{0x01, 0x02, 0xff}},
			{idle: 200 * time.Millisecond, pings: 5, payload: bytes.Repeat([]byte("z"), 48)},
		} {
			t.Run(fmt.Sprintf("idle_%dms_pings_%d", tc.idle.Milliseconds(), tc.pings), func(t *testing.T) {
				t.Parallel()
				subWSURL, subWireCh := newWSPairServer(t)
				clientConn, resp, err := websocket.DefaultDialer.Dial(subWSURL, nil)
				if resp != nil && resp.Body != nil {
					_ = resp.Body.Close()
				}
				if err != nil {
					t.Fatalf("dial ws: %v", err)
				}
				var sw *wsWire
				select {
				case sw = <-subWireCh:
				case <-time.After(2 * time.Second):
					_ = clientConn.Close()
					t.Fatal("timed out waiting for server wsWire")
				}
				defer func() {
					sw.Close(closeNormal, "")
					_ = clientConn.Close()
				}()

				pongs := make(chan string, tc.pings+1)
				clientConn.SetPongHandler(func(appData string) error {
					pongs <- appData
					return nil
				})
				clientReadDone := make(chan struct{})
				go func() {
					defer close(clientReadDone)
					for {
						if _, _, err := clientConn.ReadMessage(); err != nil {
							return
						}
					}
				}()

				errCh := make(chan error, 1)
				gotCh := make(chan []byte, 1)
				go func() {
					msg, err := sw.readWithIdleTimeout(context.Background(), tc.idle)
					if err != nil {
						errCh <- err
						return
					}
					gotCh <- msg
				}()

				const gap = 55 * time.Millisecond
				for p := range tc.pings {
					time.Sleep(gap)
					tag := fmt.Sprintf("p-%d", p)
					if err := clientConn.WriteControl(websocket.PingMessage, []byte(tag), time.Now().Add(time.Second)); err != nil {
						t.Fatalf("write ping %d: %v", p, err)
					}
					select {
					case gotTag := <-pongs:
						if gotTag != tag {
							t.Fatalf("pong payload=%q want %q", gotTag, tag)
						}
					case <-time.After(time.Second):
						t.Fatalf("missing pong for ping %d", p)
					}
				}
				if err := clientConn.WriteMessage(websocket.BinaryMessage, tc.payload); err != nil {
					t.Fatalf("write binary after pings: %v", err)
				}
				select {
				case err := <-errCh:
					t.Fatalf("readWithIdleTimeout failed despite pings: %v", err)
				case got := <-gotCh:
					if !bytes.Equal(got, tc.payload) {
						t.Fatalf("binary payload mismatch after pings")
					}
				case <-time.After(time.Second):
					t.Fatal("readWithIdleTimeout did not return binary frame after pings")
				}
				_ = clientConn.Close()
				<-clientReadDone
			})
		}
	})

	t.Run("timeout_frames_and_cancel", func(t *testing.T) {
		t.Parallel()
		wsURL, serverWireCh := newWSPairServer(t)
		dialPair := func(rt *rapid.T) (*wsWire, *websocket.Conn, func()) {
			clientConn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			if err != nil {
				rt.Fatalf("dial ws: %v", err)
			}
			var sw *wsWire
			select {
			case sw = <-serverWireCh:
			case <-time.After(2 * time.Second):
				_ = clientConn.Close()
				rt.Fatal("timed out waiting for server wsWire")
			}
			cleanup := func() {
				sw.Close(closeNormal, "")
				_ = clientConn.Close()
			}
			return sw, clientConn, cleanup
		}
		rapid.Check(t, func(rt *rapid.T) {
			mode := rapid.SampledFrom([]int{0, 2, 3}).Draw(rt, "mode")
			sw, clientConn, cleanup := dialPair(rt)
			defer cleanup()

			switch mode {
			case 0:
				// Silent peer past positive idle duration -> context.DeadlineExceeded.
				idle := time.Duration(rapid.IntRange(8, 16).Draw(rt, "idle_ms")) * time.Millisecond
				_, err := sw.readWithIdleTimeout(context.Background(), idle)
				if !errors.Is(err, context.DeadlineExceeded) {
					rt.Fatalf("silent readWithIdleTimeout(%v) err=%v want DeadlineExceeded", idle, err)
				}

			case 2:
				// Optional ignored text frames followed by a binary frame return immediately.
				textCount := rapid.IntRange(0, 3).Draw(rt, "text_frames")
				wantPayload := rapid.SliceOfN(rapid.Byte(), 0, 128).Draw(rt, "bin_payload")
				for i := range textCount {
					if err := clientConn.WriteMessage(websocket.TextMessage, []byte(fmt.Sprintf("skip-%d", i))); err != nil {
						rt.Fatalf("write text: %v", err)
					}
				}
				if err := clientConn.WriteMessage(websocket.BinaryMessage, wantPayload); err != nil {
					rt.Fatalf("write binary: %v", err)
				}
				start := time.Now()
				got, err := sw.readWithIdleTimeout(context.Background(), 300*time.Millisecond)
				if err != nil {
					rt.Fatalf("readWithIdleTimeout binary err=%v", err)
				}
				if !bytes.Equal(got, wantPayload) {
					rt.Fatalf("binary payload mismatch: got %x want %x", got, wantPayload)
				}
				if time.Since(start) > 250*time.Millisecond {
					rt.Fatalf("binary frame did not return promptly: %v", time.Since(start))
				}

			case 3:
				// Context cancellation (pre-canceled or delayed) unblocks promptly with exact cause.
				cancelCause := fmt.Errorf("ws_cancel_%d", rapid.IntRange(1, 999).Draw(rt, "cancel_id"))
				preCancel := rapid.Bool().Draw(rt, "pre_cancel")
				ctx, cancel := context.WithCancelCause(context.Background())
				defer cancel(nil)
				if preCancel {
					cancel(cancelCause)
				} else {
					delay := time.Duration(rapid.IntRange(1, 5).Draw(rt, "cancel_delay_ms")) * time.Millisecond
					time.AfterFunc(delay, func() { cancel(cancelCause) })
				}
				start := time.Now()
				_, err := sw.readWithIdleTimeout(ctx, 500*time.Millisecond)
				if !errors.Is(err, cancelCause) {
					rt.Fatalf("canceled readWithIdleTimeout err=%v want %v", err, cancelCause)
				}
				if time.Since(start) > 350*time.Millisecond {
					rt.Fatalf("canceled readWithIdleTimeout took too long: %v", time.Since(start))
				}
			}
		})
	})
}

func specHasUnsafeGatewayPath(path string) bool {
	if path == "" || !strings.HasPrefix(path, "/") || strings.HasSuffix(path, "/") || strings.Contains(path, "//") {
		return true
	}
	for i := 0; i < len(path); i++ {
		ch := path[i]
		if ch <= 0x20 || ch == 0x7f || ch == '\\' || ch == '?' || ch == '#' {
			return true
		}
		if ch == '%' && i+2 < len(path) {
			b, err := strconv.ParseUint(path[i+1:i+3], 16, 8)
			if err == nil {
				switch byte(b) {
				case '.', '/', '\\', '?', '#', 0x7f:
					return true
				default:
					if b <= 0x1f {
						return true
					}
				}
			}
		}
	}
	return false
}

// Regression commits: a8b03f40c
func TestPropertyGatewayRawPathEncodingAndHeaderStripping(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: Exact agreement between hasUnsafeGatewayPath and specification on arbitrary paths,
		// plus guaranteed rejection of every forbidden percent-encoding / delimiter / control byte.
		raw := rapid.String().Draw(rt, "raw_path")
		gotUnsafe := hasUnsafeGatewayPath(raw)
		wantUnsafe := specHasUnsafeGatewayPath(raw)
		if gotUnsafe != wantUnsafe {
			rt.Fatalf("hasUnsafeGatewayPath(%q) = %v, want %v", raw, gotUnsafe, wantUnsafe)
		}
		if gotUnsafe && allowed("GET", raw) {
			rt.Fatalf("allowed accepted unsafe raw path %q", raw)
		}

		// Explicitly synthesize adversarial mutations of valid routes.
		useRawChar := rapid.Bool().Draw(rt, "inject_literal")
		var injected string
		if useRawChar {
			rawBadByte := rapid.SampledFrom([]byte{
				0x00, 0x01, 0x0a, 0x0d, 0x1f, 0x20, '\\', '?', '#', 0x7f,
			}).Draw(rt, "raw_bad_byte")
			injected = string([]byte{rawBadByte})
		} else {
			encBadByte := rapid.SampledFrom([]byte{
				0x00, 0x01, 0x0a, 0x0d, 0x1f, 0x2e, 0x2f, 0x5c, 0x3f, 0x23, 0x7f,
			}).Draw(rt, "enc_bad_byte")
			hexStr := fmt.Sprintf("%02x", encBadByte)
			if rapid.Bool().Draw(rt, "upper_hex") {
				hexStr = strings.ToUpper(hexStr)
			} else if rapid.Bool().Draw(rt, "mixed_hex") {
				hexStr = strings.ToUpper(hexStr[:1]) + hexStr[1:]
			}
			injected = "%" + hexStr
		}
		adversarialPath := "/v0/rooms/room_" + injected + "/members"
		if !hasUnsafeGatewayPath(adversarialPath) {
			rt.Fatalf("hasUnsafeGatewayPath(%q) = false, want true", adversarialPath)
		}
		if allowed("GET", adversarialPath) {
			rt.Fatalf("allowed accepted adversarial path %q", adversarialPath)
		}

		// Leading/trailing/double-slash and traversal segments.
		for _, p := range []string{"", "v0/me", "/v0/me/", "/v0//me", "/v0/rooms/./members", "/v0/rooms/../members", "/v0/rooms/a..b/members"} {
			if allowed("GET", p) {
				rt.Fatalf("allowed accepted malformed path %q", p)
			}
		}

		// Part B: dispatchRequest strips X-Linger-*, X-Forwarded-*, and strippedRequestHeaders while preserving benign headers,
		// and never forwards encoded traversal paths to the inner handler.
		var seenHeaders http.Header
		called := false
		handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			called = true
			seenHeaders = r.Header.Clone()
			w.WriteHeader(http.StatusOK)
		})
		s, cancel := propNewTestSession(context.Background(), 4, false, handler)
		defer cancel(nil)

		lingerSuffix := rapid.StringMatching(`[A-Za-z0-9-]{1,12}`).Draw(rt, "linger_hdr")
		fwdSuffix := rapid.StringMatching(`[A-Za-z0-9-]{1,12}`).Draw(rt, "fwd_hdr")
		benignSuffix := rapid.StringMatching(`[A-Za-z0-9]{1,10}`).Draw(rt, "benign_hdr")
		benignName := "X-Safe-" + benignSuffix
		benignVal := rapid.StringMatching(`[a-zA-Z0-9_-]{1,16}`).Draw(rt, "benign_val")
		strippedBase := rapid.SampledFrom(strippedRequestHeaders).Draw(rt, "stripped_base")

		headers := map[string][]string{
			"X-Linger-" + lingerSuffix: {"spoof"},
			"x-linger-" + lingerSuffix: {"spoof2"},
			"X-Forwarded-" + fwdSuffix: {"spoof3"},
			"x-forwarded-" + fwdSuffix: {"spoof4"},
			strippedBase:               {"spoof5"},
			benignName:                 {benignVal},
		}
		headBytes, err := json.Marshal(requestHead{Method: "GET", Path: "/v0/me", Headers: headers})
		if err != nil {
			rt.Fatalf("marshal head: %v", err)
		}
		st := newStream(s, 1)
		s.streams[1] = st
		s.dispatchRequest(st, headBytes)
		if !called {
			rt.Fatal("valid /v0/me request did not reach inner handler")
		}
		for name := range seenHeaders {
			lower := strings.ToLower(name)
			if strings.HasPrefix(lower, "x-linger-") || strings.HasPrefix(lower, "x-forwarded-") {
				rt.Fatalf("forbidden header %q leaked to inner handler", name)
			}
		}
		if seenHeaders.Get(strippedBase) != "" {
			rt.Fatalf("stripped header %q leaked to inner handler", strippedBase)
		}
		if got := seenHeaders.Get(benignName); got != benignVal {
			rt.Fatalf("benign header %q = %q, want %q", benignName, got, benignVal)
		}

		// Adversarial percent-encoded raw path or unsafe raw query must NEVER reach inner handler.
		encBadByte := rapid.SampledFrom([]byte{
			0x00, 0x01, 0x0a, 0x0d, 0x1f, 0x2e, 0x2f, 0x5c, 0x3f, 0x23, 0x7f,
		}).Draw(rt, "dispatch_enc_bad_byte")
		dispatchBadPath := fmt.Sprintf("/v0/rooms/room_%%%02X/members", encBadByte)
		called = false
		badHead, _ := json.Marshal(requestHead{Method: "GET", Path: dispatchBadPath})
		st2 := newStream(s, 3)
		s.streams[3] = st2
		s.dispatchRequest(st2, badHead)
		if called {
			rt.Fatalf("adversarial encoded path %q reached inner handler", dispatchBadPath)
		}

		badQueryByte := rapid.SampledFrom([]byte{0x00, 0x0a, 0x0d, 0x1f, 0x7f, '#'}).Draw(rt, "dispatch_bad_query_byte")
		badQueryPath := "/v0/me?k=" + string([]byte{badQueryByte}) + "v"
		called = false
		badQueryHead, _ := json.Marshal(requestHead{Method: "GET", Path: badQueryPath})
		st3 := newStream(s, 5)
		s.streams[5] = st3
		s.dispatchRequest(st3, badQueryHead)
		if called {
			rt.Fatalf("adversarial query path %q reached inner handler", badQueryPath)
		}
	})
}

// Regression commits: bca4a4a3b
func TestPropertyStudioTimelapseAndPrivacyRouterAllowlist(t *testing.T) {
	t.Parallel()
	safeSegGen := rapid.StringMatching(`[A-Za-z0-9_-]{1,20}`)
	methods := []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}

	rapid.Check(t, func(rt *rapid.T) {
		tenantID := safeSegGen.Draw(rt, "tenant_id")
		compID := safeSegGen.Draw(rt, "comp_id")
		decID := safeSegGen.Draw(rt, "dec_id")
		extraSeg := safeSegGen.Draw(rt, "extra_seg")
		method := rapid.SampledFrom(methods).Draw(rt, "method")

		routes := []struct {
			wantMethod string
			path       string
		}{
			{"GET", "/v0/tenants/" + tenantID + "/studio/timelapse"},
			{"GET", "/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router"},
			{"PATCH", "/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router/policy"},
			{"POST", "/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router/decisions/" + decID},
		}

		for _, route := range routes {
			got := allowed(method, route.path)
			want := method == route.wantMethod
			if got != want {
				rt.Fatalf("allowed(%s, %q) = %v, want %v", method, route.path, got, want)
			}
			// Extra trailing segment must always be rejected.
			if allowed(route.wantMethod, route.path+"/"+extraSeg) {
				rt.Fatalf("allowed accepted extra segment on %s %s/%s", route.wantMethod, route.path, extraSeg)
			}
			// Missing final segment / trailing slash must always be rejected (unless it matches another valid route).
			if allowed(route.wantMethod, route.path+"/") {
				rt.Fatalf("allowed accepted trailing slash on %s %s/", route.wantMethod, route.path)
			}
			// Unsafe encoding inside segment must always be rejected.
			if allowed(route.wantMethod, route.path+"%2f"+extraSeg) {
				rt.Fatalf("allowed accepted percent-encoded slash on %s", route.path)
			}
		}

		// Missing decision ID or restricted sibling routes under privacy-router must always be denied.
		deniedPaths := []string{
			"/v0/tenants/" + tenantID + "/studio",
			"/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router/decisions",
			"/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router/glossary",
			"/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router/sessions/" + extraSeg + "/vault",
			"/v0/tenants/" + tenantID + "/local-computers/" + compID + "/privacy-router/routing/chat",
		}
		for _, p := range deniedPaths {
			if allowed(method, p) {
				rt.Fatalf("allowed(%s, %q) = true, want false", method, p)
			}
		}
	})
}

// Regression commits: d696855a7
func TestPropertyRelaySPKIPinningAndTLS(t *testing.T) {
	t.Parallel()
	encodeDigest := func(rt *rapid.T, digest []byte, label string) string {
		enc := rapid.IntRange(0, 3).Draw(rt, label+"_enc")
		var encoded string
		switch enc {
		case 0:
			encoded = base64.RawURLEncoding.EncodeToString(digest)
		case 1:
			encoded = base64.StdEncoding.EncodeToString(digest)
		case 2:
			encoded = hex.EncodeToString(digest)
		default:
			encoded = strings.ToUpper(hex.EncodeToString(digest))
		}
		prefixes := []string{"", "sha256//", "sha256/", "sha256:"}
		prefix := rapid.SampledFrom(prefixes).Draw(rt, label+"_prefix")
		padLeft := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(rt, label+"_padl")
		padRight := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(rt, label+"_padr")
		return padLeft + prefix + encoded + padRight
	}

	rapid.Check(t, func(rt *rapid.T) {
		// 1. parseRelaySPKIPins round-trip across encodings and prefixes.
		nPins := rapid.IntRange(0, 5).Draw(rt, "n_pins")
		wantDigests := make([][]byte, nPins)
		rawPins := make([]string, nPins)
		for i := range nPins {
			d := rapid.SliceOfN(rapid.Byte(), sha256.Size, sha256.Size).Draw(rt, fmt.Sprintf("digest_%d", i))
			wantDigests[i] = d
			rawPins[i] = encodeDigest(rt, d, fmt.Sprintf("pin_%d", i))
		}
		parsed, err := parseRelaySPKIPins(rawPins)
		if err != nil {
			rt.Fatalf("parseRelaySPKIPins(%v) failed: %v", rawPins, err)
		}
		if nPins == 0 {
			if parsed != nil {
				rt.Fatalf("parseRelaySPKIPins(empty) = %v, want nil", parsed)
			}
		} else {
			if len(parsed) != nPins {
				rt.Fatalf("len(parsed)=%d want %d", len(parsed), nPins)
			}
			for i := range nPins {
				if !bytes.Equal(parsed[i], wantDigests[i]) {
					rt.Fatalf("pin %d mismatch", i)
				}
			}
		}

		// Invalid pin encodings / lengths must be rejected.
		badPin := rapid.SampledFrom([]string{
			"",
			"   ",
			"sha256://",
			"sha256:",
			"not-a-valid-length",
			strings.Repeat("!", 43),
			strings.Repeat("!", 44),
			strings.Repeat("z", 64),
		}).Draw(rt, "bad_pin")
		if _, err := parseRelaySPKIPins([]string{badPin}); err == nil {
			rt.Fatalf("parseRelaySPKIPins accepted invalid pin %q", badPin)
		}

		// 2. relayDialerForLink enforces wss:// when pinned and always sets MinVersion >= TLS 1.2.
		scheme := rapid.SampledFrom([]string{"wss://", "WSS://", "ws://", "WS://", "http://", "https://"}).Draw(rt, "scheme")
		host := rapid.StringMatching(`[a-z0-9-]{1,12}\.example\.com`).Draw(rt, "host")
		endpoint := scheme + host + "/v1/host"
		publicOnly := rapid.Bool().Draw(rt, "public_only")
		dialer, err := relayDialerForLink(publicOnly, rawPins, endpoint, nil)
		isWSS := strings.HasPrefix(strings.ToLower(endpoint), "wss://")
		if nPins > 0 && !isWSS {
			if !errors.Is(err, ErrRelayPlaintextPinned) {
				rt.Fatalf("relayDialerForLink(%q, pinned) err=%v want ErrRelayPlaintextPinned", endpoint, err)
			}
		} else {
			if err != nil {
				rt.Fatalf("relayDialerForLink(%q) unexpected err=%v", endpoint, err)
			}
			if dialer.TLSClientConfig == nil || dialer.TLSClientConfig.MinVersion < tls.VersionTLS12 {
				rt.Fatalf("TLSClientConfig.MinVersion < TLS 1.2: %+v", dialer.TLSClientConfig)
			}
			if (dialer.TLSClientConfig.VerifyConnection != nil) != (nPins > 0) {
				rt.Fatalf("VerifyConnection set=%v want %v", dialer.TLSClientConfig.VerifyConnection != nil, nPins > 0)
			}
		}

		// 3. verifyRelaySPKIPins checks TLS version >= 1.2, non-empty peer certs, and leaf SPKI SHA-256 match.
		leafSPKI := rapid.SliceOfN(rapid.Byte(), 1, 128).Draw(rt, "leaf_spki")
		leafSum := sha256.Sum256(leafSPKI)
		includeMatch := nPins > 0 && rapid.Bool().Draw(rt, "include_match")
		checkPins := make([][]byte, len(parsed))
		copy(checkPins, parsed)
		if includeMatch {
			idx := rapid.IntRange(0, len(checkPins)-1).Draw(rt, "match_idx")
			checkPins[idx] = append([]byte(nil), leafSum[:]...)
		}
		pinContainsLeaf := false
		for _, p := range checkPins {
			if bytes.Equal(p, leafSum[:]) {
				pinContainsLeaf = true
				break
			}
		}
		version := rapid.SampledFrom([]uint16{0, tls.VersionTLS10, tls.VersionTLS11, tls.VersionTLS12, tls.VersionTLS13}).Draw(rt, "tls_ver")
		hasCert := rapid.Bool().Draw(rt, "has_cert")
		var certs []*x509.Certificate
		if hasCert {
			certs = []*x509.Certificate{{RawSubjectPublicKeyInfo: leafSPKI}}
			if rapid.Bool().Draw(rt, "extra_chain_cert") {
				certs = append(certs, &x509.Certificate{RawSubjectPublicKeyInfo: []byte("intermediate")})
			}
		}
		verifyFn := verifyRelaySPKIPins(checkPins)
		verr := verifyFn(tls.ConnectionState{Version: version, PeerCertificates: certs})
		switch {
		case version < tls.VersionTLS12:
			if !errors.Is(verr, ErrRelayTLSDowngrade) {
				rt.Fatalf("verifyRelaySPKIPins(ver=0x%x) err=%v want ErrRelayTLSDowngrade", version, verr)
			}
		case !hasCert:
			if !errors.Is(verr, ErrRelaySPKIPinMismatch) {
				rt.Fatalf("verifyRelaySPKIPins(no certs) err=%v want ErrRelaySPKIPinMismatch", verr)
			}
		case pinContainsLeaf:
			if verr != nil {
				rt.Fatalf("verifyRelaySPKIPins matching leaf failed: %v", verr)
			}
		default:
			if !errors.Is(verr, ErrRelaySPKIPinMismatch) {
				rt.Fatalf("verifyRelaySPKIPins unmatched leaf err=%v want ErrRelaySPKIPinMismatch", verr)
			}
		}
	})
}

// Regression commits: d696855a7
func TestPropertyRelaySPKIPinsSingleSlashPrefixLeadingSlashBase64(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		digest := rapid.SliceOfN(rapid.Byte(), sha256.Size, sha256.Size).Draw(rt, "digest")
		digest[0] |= 0xfc // Top 6 bits == 0b111111 -> StdEncoding starts with '/'
		raw := "sha256/" + base64.StdEncoding.EncodeToString(digest)
		parsed, err := parseRelaySPKIPins([]string{raw})
		if err != nil || len(parsed) != 1 || !bytes.Equal(parsed[0], digest) {
			rt.Fatalf("parseRelaySPKIPins([%q]) = (%v, %v), want %x", raw, parsed, err, digest)
		}
		// Stacked prefixes must always be rejected.
		canonical := base64.RawURLEncoding.EncodeToString(digest)
		stacked := rapid.SampledFrom([]string{
			"sha256//sha256/" + canonical,
			"sha256//sha256:" + canonical,
			"sha256/sha256:" + canonical,
			"sha256//sha256/sha256:" + canonical,
		}).Draw(rt, "stacked")
		if got, err := parseRelaySPKIPins([]string{stacked}); err == nil {
			rt.Fatalf("parseRelaySPKIPins accepted stacked prefix %q -> %x", stacked, got)
		}
	})
}

// Regression commits: d696855a7
func TestPropertyRelayStaticChallengeVerification(t *testing.T) {
	t.Parallel()
	encodePub := func(rt *rapid.T, pub ed25519.PublicKey, label string) string {
		enc := rapid.IntRange(0, 2).Draw(rt, label+"_enc")
		switch enc {
		case 0:
			return base64.RawURLEncoding.EncodeToString(pub)
		case 1:
			return base64.StdEncoding.EncodeToString(pub)
		default:
			return hex.EncodeToString(pub)
		}
	}

	rapid.Check(t, func(rt *rapid.T) {
		seed1 := rapid.SliceOfN(rapid.Byte(), ed25519.SeedSize, ed25519.SeedSize).Draw(rt, "seed1")
		seed2 := rapid.SliceOfN(rapid.Byte(), ed25519.SeedSize, ed25519.SeedSize).Draw(rt, "seed2")
		priv1 := ed25519.NewKeyFromSeed(seed1)
		pub1 := priv1.Public().(ed25519.PublicKey)
		priv2 := ed25519.NewKeyFromSeed(seed2)
		pub2 := priv2.Public().(ed25519.PublicKey)

		// 1. parseRelayStaticPublicKey decodes identically across all 3 encodings.
		for _, enc := range []string{
			base64.RawURLEncoding.EncodeToString(pub1),
			base64.StdEncoding.EncodeToString(pub1),
			hex.EncodeToString(pub1),
			" " + strings.ToUpper(hex.EncodeToString(pub1)) + " ",
		} {
			got, err := parseRelayStaticPublicKey(enc)
			if err != nil || !bytes.Equal(got, pub1) {
				rt.Fatalf("parseRelayStaticPublicKey(%q) = (%x, %v), want %x", enc, got, err, pub1)
			}
		}
		if _, err := parseRelayStaticPublicKey(rapid.SampledFrom([]string{"", "short", strings.Repeat("!", 43)}).Draw(rt, "bad_pub")); err == nil {
			rt.Fatal("parseRelayStaticPublicKey accepted malformed key")
		}

		// 2. challengeHostEndpoint canonicalization.
		scheme := rapid.SampledFrom([]string{"wss", "ws"}).Draw(rt, "scheme")
		hostKind := rapid.IntRange(0, 2).Draw(rt, "host_kind")
		var hostRaw, hostLower string
		switch hostKind {
		case 0:
			hostRaw = rapid.StringMatching(`[A-Za-z0-9]{1,8}\.[A-Za-z]{2,6}`).Draw(rt, "domain")
			hostLower = strings.ToLower(hostRaw)
		case 1:
			hostRaw = fmt.Sprintf("203.0.113.%d", rapid.IntRange(1, 254).Draw(rt, "ipv4_oct"))
			hostLower = hostRaw
		default:
			hostRaw = fmt.Sprintf("[2001:db8::%x]", rapid.IntRange(1, 255).Draw(rt, "ipv6_hex"))
			hostLower = hostRaw
		}
		portChoice := rapid.SampledFrom([]string{"", ":443", ":80", ":7787"}).Draw(rt, "port")
		pathChoice := rapid.SampledFrom([]string{"", "/v1/host", "/v1/host/data/c1"}).Draw(rt, "path")
		endpoint := scheme + "://" + hostRaw + portChoice + pathChoice

		canonical, err := challengeHostEndpoint(endpoint)
		if err != nil {
			rt.Fatalf("challengeHostEndpoint(%q) err=%v", endpoint, err)
		}
		wantPort := portChoice
		if (scheme == "wss" && portChoice == ":443") || (scheme == "ws" && portChoice == ":80") {
			wantPort = ""
		}
		wantPath := pathChoice
		if wantPath == "" {
			wantPath = "/v1/host"
		}
		if canonical != hostLower+wantPort+wantPath {
			rt.Fatalf("challengeHostEndpoint(%q) = %q, want %q", endpoint, canonical, hostLower+wantPort+wantPath)
		}

		// 3. verifyRelayChallenge with pinned static public key.
		relayPublic := rapid.SliceOfN(rapid.Byte(), 32, 32).Draw(rt, "relay_pub")
		nonce := rapid.SliceOfN(rapid.Byte(), 16, 48).Draw(rt, "nonce")
		sigInput := relayChallengeSignatureInput(relayPublic, nonce, canonical)
		validSig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv1, sigInput))

		pinnedStr := encodePub(rt, pub1, "pinned")
		gotIdent := ""
		if rapid.Bool().Draw(rt, "include_ident") {
			gotIdent = encodePub(rt, pub1, "got_ident")
		}
		if err := verifyRelayChallenge(endpoint, pinnedStr, relayPublic, nonce, gotIdent, validSig); err != nil {
			rt.Fatalf("verifyRelayChallenge valid pinned failed: %v", err)
		}

		// Missing signature when pinned must fail.
		if err := verifyRelayChallenge(endpoint, pinnedStr, relayPublic, nonce, gotIdent, ""); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("missing sig err=%v want ErrRelayChallengeSignature", err)
		}
		// Malformed signature encoding must fail.
		if err := verifyRelayChallenge(endpoint, pinnedStr, relayPublic, nonce, gotIdent, "not_valid_sig!!!"); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("bad sig encoding err=%v want ErrRelayChallengeSignature", err)
		}
		// Tampered nonce must fail.
		badNonce := append([]byte(nil), nonce...)
		badNonce[0] ^= 0x01
		if err := verifyRelayChallenge(endpoint, pinnedStr, relayPublic, badNonce, gotIdent, validSig); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("tampered nonce err=%v want ErrRelayChallengeSignature", err)
		}
		// Tampered relayPublic must fail.
		badRelayPub := append([]byte(nil), relayPublic...)
		badRelayPub[0] ^= 0x01
		if err := verifyRelayChallenge(endpoint, pinnedStr, badRelayPub, nonce, gotIdent, validSig); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("tampered relayPublic err=%v want ErrRelayChallengeSignature", err)
		}
		// Tampered endpoint must fail.
		tamperedEndpoint := scheme + "://" + hostRaw + ":9999" + wantPath
		if tamperedEndpoint != endpoint {
			if err := verifyRelayChallenge(tamperedEndpoint, pinnedStr, relayPublic, nonce, gotIdent, validSig); !errors.Is(err, ErrRelayChallengeSignature) {
				rt.Fatalf("tampered endpoint err=%v want ErrRelayChallengeSignature", err)
			}
		}
		// Wrong key or mismatched identity key must fail when pub2 != pub1.
		if !bytes.Equal(pub1, pub2) {
			wrongKeySig := base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv2, sigInput))
			if err := verifyRelayChallenge(endpoint, pinnedStr, relayPublic, nonce, "", wrongKeySig); !errors.Is(err, ErrRelayChallengeSignature) {
				rt.Fatalf("wrong signing key err=%v want ErrRelayChallengeSignature", err)
			}
			if err := verifyRelayChallenge(endpoint, pinnedStr, relayPublic, nonce, encodePub(rt, pub2, "wrong_ident"), validSig); !errors.Is(err, ErrRelayChallengeSignature) {
				rt.Fatalf("mismatched gotIdentityKey err=%v want ErrRelayChallengeSignature", err)
			}
		}

		// 4. Unpinned custom Relay behavior.
		if err := verifyRelayChallenge(endpoint, "", relayPublic, nonce, "", ""); err != nil {
			rt.Fatalf("unpinned unsigned challenge failed: %v", err)
		}
		if err := verifyRelayChallenge(endpoint, "", relayPublic, nonce, encodePub(rt, pub1, "half_id"), ""); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("unpinned identity without sig err=%v want ErrRelayChallengeSignature", err)
		}
		if err := verifyRelayChallenge(endpoint, "", relayPublic, nonce, "", validSig); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("unpinned sig without identity err=%v want ErrRelayChallengeSignature", err)
		}
		if err := verifyRelayChallenge(endpoint, "", relayPublic, nonce, encodePub(rt, pub1, "self_id"), validSig); err != nil {
			rt.Fatalf("unpinned valid self-signed challenge failed: %v", err)
		}
		if err := verifyRelayChallenge(endpoint, "", relayPublic, badNonce, encodePub(rt, pub1, "self_id2"), validSig); !errors.Is(err, ErrRelayChallengeSignature) {
			rt.Fatalf("unpinned invalid self-signed challenge err=%v want ErrRelayChallengeSignature", err)
		}
	})
}

// Regression commits: 5c55ee18e
func TestPropertyRateLimiterClockAndLANLimitsRelease(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: rateLimiter invariants under positive, zero, and negative clock jumps.
		capacity := rapid.IntRange(1, 30).Draw(rt, "capacity")
		periodSec := rapid.IntRange(1, 300).Draw(rt, "period_sec")
		period := time.Duration(periodSec) * time.Second

		baseTime := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
		curTime := baseTime
		rl := newRateLimiter(capacity, period)
		rl.last = curTime
		rl.now = func() time.Time { return curTime }

		steps := rapid.IntRange(10, 60).Draw(rt, "clock_steps")
		for i := range steps {
			deltaMS := rapid.IntRange(-120_000, 120_000).Draw(rt, fmt.Sprintf("delta_ms_%d", i))
			delta := time.Duration(deltaMS) * time.Millisecond

			rl.mu.Lock()
			tokensBefore := rl.tokens
			lastBefore := rl.last
			rl.mu.Unlock()

			curTime = curTime.Add(delta)
			allowedNow := rl.Allow()

			rl.mu.Lock()
			tokensAfter := rl.tokens
			lastAfter := rl.last
			rl.mu.Unlock()

			if tokensAfter < 0 || tokensAfter > rl.capacity {
				rt.Fatalf("tokens %.6f outside [0, %.6f]", tokensAfter, rl.capacity)
			}
			// If clock did not advance past lastBefore, tokens must never drop prior to spending.
			if !curTime.After(lastBefore) {
				if !lastAfter.Equal(lastBefore) {
					rt.Fatalf("backward/zero jump mutated rl.last from %v to %v", lastBefore, lastAfter)
				}
				if tokensBefore >= 1 {
					if !allowedNow || tokensAfter != tokensBefore-1 {
						rt.Fatalf("backward jump lost tokens: before=%.4f allowed=%v after=%.4f", tokensBefore, allowedNow, tokensAfter)
					}
				} else {
					if allowedNow || tokensAfter != tokensBefore {
						rt.Fatalf("backward jump changed sub-1 tokens: before=%.4f allowed=%v after=%.4f", tokensBefore, allowedNow, tokensAfter)
					}
				}
			}
		}

		// Part B: lanLimits.admit idempotent release (sequential and concurrent) and open cap.
		limits := newLANLimits()
		var activeReleases []func()
		ops := rapid.IntRange(10, 90).Draw(rt, "lan_ops")
		for i := range ops {
			doAdmit := len(activeReleases) == 0 || rapid.Bool().Draw(rt, fmt.Sprintf("do_admit_%d", i))
			if doAdmit {
				// Use varied client IPs so per-client limit doesn't prevent hitting lanMaxOpen.
				ip := fmt.Sprintf("192.0.2.%d:%d", rapid.IntRange(1, 200).Draw(rt, fmt.Sprintf("ip_%d", i)), 10000+i)
				atCap := len(activeReleases) >= lanMaxOpen
				release, ok := limits.admit(ip)
				if atCap && ok {
					rt.Fatalf("admit succeeded at lanMaxOpen=%d", lanMaxOpen)
				}
				if ok {
					activeReleases = append(activeReleases, release)
				}
			} else {
				idx := rapid.IntRange(0, len(activeReleases)-1).Draw(rt, fmt.Sprintf("rel_idx_%d", i))
				rel := activeReleases[idx]
				activeReleases = slices.Delete(activeReleases, idx, idx+1)
				repeats := rapid.IntRange(1, 5).Draw(rt, fmt.Sprintf("rel_rep_%d", i))
				var wg sync.WaitGroup
				for range repeats {
					wg.Add(1)
					go func() {
						defer wg.Done()
						rel()
					}()
				}
				wg.Wait()
			}
			limits.mu.Lock()
			open := limits.open
			limits.mu.Unlock()
			if open < 0 || open > lanMaxOpen || open != len(activeReleases) {
				rt.Fatalf("limits.open=%d want %d (max %d)", open, len(activeReleases), lanMaxOpen)
			}
		}

		// Release all remaining slots repeatedly and verify l.open returns strictly to 0.
		for _, rel := range activeReleases {
			rel()
			rel()
		}
		limits.mu.Lock()
		open := limits.open
		limits.mu.Unlock()
		if open != 0 {
			rt.Fatalf("limits.open=%d after all releases, want 0", open)
		}
	})
}

// Regression commits: 5c55ee18e
func TestPropertyDispatchPanicRecoveryAndResetSuppression(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		// Part A: responseWriter.end() reset suppression on context.Canceled / errStreamReset.
		s, cancel := propNewTestSession(context.Background(), 4, false, nil)
		defer cancel(nil)
		st := newStream(s, 1)
		defer st.finish()

		errKind := rapid.IntRange(0, 5).Draw(rt, "err_kind")
		wroteHeader := rapid.Bool().Draw(rt, "wrote_header")
		var failedErr error
		switch errKind {
		case 0:
			failedErr = nil
		case 1:
			failedErr = context.Canceled
		case 2:
			failedErr = fmt.Errorf("wrapped: %w", context.Canceled)
		case 3:
			failedErr = errStreamReset
		case 4:
			failedErr = fmt.Errorf("wrapped: %w", errStreamReset)
		case 5:
			failedErr = errors.New(rapid.StringMatching(`[a-z0-9_]{1,16}`).Draw(rt, "other_err"))
		}

		w := &responseWriter{
			session:     s,
			stream:      st,
			header:      http.Header{},
			wroteHeader: wroteHeader,
			failed:      failedErr,
		}
		w.end()

		var frames []frame
		for {
			item, _, ok := s.outbound.next(time.Now(), s.pacer)
			if !ok {
				break
			}
			f, err := decodeFrame(item.plaintext)
			if err != nil {
				rt.Fatalf("decodeFrame: %v", err)
			}
			frames = append(frames, f)
		}

		switch {
		case failedErr == nil:
			if len(frames) == 0 || frames[len(frames)-1].kind != frameEnd {
				rt.Fatalf("failed==nil frames=%+v want final frameEnd", frames)
			}
		case errors.Is(failedErr, context.Canceled) || errors.Is(failedErr, errStreamReset):
			for _, f := range frames {
				if f.kind == frameReset {
					rt.Fatalf("emitted spurious frameReset for %v", failedErr)
				}
			}
		default:
			foundAborted := false
			for _, f := range frames {
				if f.kind == frameReset {
					var rp resetPayload
					if err := json.Unmarshal(f.payload, &rp); err == nil && rp.Code == "ABORTED" {
						foundAborted = true
					}
				}
			}
			if !foundAborted {
				rt.Fatalf("non-cancel failure %v did not emit frameReset{Code:ABORTED}; frames=%+v", failedErr, frames)
			}
		}

		// Part B: dispatchRequest recovers arbitrary panics from handler.ServeHTTP and emits ABORTED reset.
		panicKind := rapid.IntRange(0, 4).Draw(rt, "panic_kind")
		var panicVal any
		switch panicKind {
		case 0:
			panicVal = rapid.String().Draw(rt, "panic_str")
		case 1:
			panicVal = rapid.Int().Draw(rt, "panic_int")
		case 2:
			panicVal = errors.New("boom_" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(rt, "panic_err"))
		case 3:
			panicVal = http.ErrAbortHandler
		default:
			panicVal = struct{ Code int }{Code: rapid.IntRange(1, 999).Draw(rt, "panic_struct")}
		}

		panickingHandler := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			panic(panicVal)
		})
		s2, cancel2 := propNewTestSession(context.Background(), 4, false, panickingHandler)
		defer cancel2(nil)
		st2 := newStream(s2, 9)
		s2.streams[9] = st2

		headBytes, _ := json.Marshal(requestHead{Method: "GET", Path: "/v0/me"})
		s2.dispatchRequest(st2, headBytes)

		if s2.lookup(9) != nil {
			rt.Fatal("dispatchRequest did not release stream after panic")
		}
		foundAborted := false
		for {
			item, _, ok := s2.outbound.next(time.Now(), s2.pacer)
			if !ok {
				break
			}
			f, err := decodeFrame(item.plaintext)
			if err != nil {
				rt.Fatalf("decodeFrame after panic: %v", err)
			}
			if f.kind == frameReset && f.stream == 9 {
				var rp resetPayload
				if err := json.Unmarshal(f.payload, &rp); err == nil && rp.Code == "ABORTED" {
					foundAborted = true
				}
			}
		}
		if !foundAborted {
			rt.Fatalf("dispatchRequest panic (%T) did not emit frameReset{Code:ABORTED}", panicVal)
		}
	})
}
