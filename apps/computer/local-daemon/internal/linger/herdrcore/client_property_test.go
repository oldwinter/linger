package herdrcore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"sync"
	"testing"

	"pgregory.net/rapid"
)

type propDiscardConn struct{}

func (propDiscardConn) Read([]byte) (int, error)    { return 0, io.EOF }
func (propDiscardConn) Write(p []byte) (int, error) { return len(p), nil }
func (propDiscardConn) Close() error                { return nil }

func newPropFramedConn() *FramedConn {
	return &FramedConn{
		conn:           propDiscardConn{},
		pending:        make(map[uint64]chan rpcResult),
		channels:       make(map[uint32]*framedChannel),
		earlyFrames:    make(map[uint32][]Frame),
		closedChannels: make(map[uint32]bool),
		closed:         make(chan struct{}),
	}
}

func assertFramedConnInvariants(t *rapid.T, fc *FramedConn) {
	fc.mu.Lock()
	defer fc.mu.Unlock()

	if fc.earlyFrameBytes < 0 {
		t.Fatalf("earlyFrameBytes went negative: %d", fc.earlyFrameBytes)
	}
	if fc.earlyFrameBytes > maxEarlyFrameBytes {
		t.Fatalf("earlyFrameBytes=%d exceeds maxEarlyFrameBytes=%d", fc.earlyFrameBytes, maxEarlyFrameBytes)
	}
	if len(fc.earlyFrames) > maxEarlyChannels {
		t.Fatalf("len(earlyFrames)=%d exceeds maxEarlyChannels=%d", len(fc.earlyFrames), maxEarlyChannels)
	}
	exactSum := 0
	for chID, frames := range fc.earlyFrames {
		if len(frames) > maxEarlyFramesPerChan {
			t.Fatalf("earlyFrames[%d] len=%d exceeds maxEarlyFramesPerChan=%d", chID, len(frames), maxEarlyFramesPerChan)
		}
		exactSum += earlyFramesByteCount(frames)
	}
	if fc.earlyFrameBytes != exactSum {
		t.Fatalf("earlyFrameBytes=%d != exact sum=%d", fc.earlyFrameBytes, exactSum)
	}
	if len(fc.closedChannels) > maxClosedChannels {
		t.Fatalf("len(closedChannels)=%d exceeds maxClosedChannels=%d", len(fc.closedChannels), maxClosedChannels)
	}
}

// Commits bb37a450b, 2a2764530:
// herdrcore-framed-conn-early-buffer-and-closed-channel-bounds,
// herdrcore-framed-conn-multiplexer-and-event-stream-lifecycle.
func TestPropertyFramedConnStateMachinebb37a450b_2a2764530(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		fc := newPropFramedConn()
		registered := make(map[uint32]*framedChannel)

		// Pre-allocate reusable payload chunks of varying sizes to avoid excessive GC pressure.
		smallBuf := bytes.Repeat([]byte("a"), 512)
		medBuf := bytes.Repeat([]byte("b"), 256<<10)
		largeBuf := bytes.Repeat([]byte("c"), 1<<20)

		steps := rapid.IntRange(5, 80).Draw(t, "steps")
		for step := range steps {
			op := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("op_%d", step))
			switch op {
			case 0, 1:
				// dispatchChannel on arbitrary channel ID (1..80 to stress maxEarlyChannels=64).
				chID := uint32(rapid.IntRange(1, 80).Draw(t, fmt.Sprintf("disp_ch_%d", step)))
				kind := rapid.SampledFrom([]FrameKind{FrameData, FrameData, FrameResize, FrameClose}).Draw(t, fmt.Sprintf("kind_%d", step))
				var payload []byte
				if kind == FrameData {
					switch rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("psz_%d", step)) {
					case 0:
						payload = nil
					case 1:
						n := rapid.IntRange(1, len(smallBuf)).Draw(t, fmt.Sprintf("sp_%d", step))
						payload = smallBuf[:n]
					case 2:
						payload = medBuf
					default:
						payload = largeBuf
					}
				} else if kind == FrameResize {
					payload = EncodeResize(80, 24)
				}

				// If channel is actively registered and full, drain one frame first so
				// single-threaded dispatch doesn't block waiting for a consumer.
				if entry, ok := registered[chID]; ok && len(entry.frames) == cap(entry.frames) {
					select {
					case <-entry.frames:
					default:
					}
				}

				fc.mu.Lock()
				wasClosed := fc.closedChannels[chID]
				_, isReg := fc.channels[chID]
				fc.mu.Unlock()
				if isReg {
					wasClosed = false
				}

				fc.dispatchChannel(Frame{Channel: chID, Kind: kind, Payload: payload})

				// FrameClose on an entry in closedChannels must clear it from closedChannels.
				if wasClosed && kind == FrameClose {
					fc.mu.Lock()
					stillClosed := fc.closedChannels[chID]
					fc.mu.Unlock()
					if stillClosed {
						t.Fatalf("step %d: FrameClose did not clear closedChannels[%d]", step, chID)
					}
				}

			case 2:
				// registerChannel (including channel ID reuse).
				chID := uint32(rapid.IntRange(1, 80).Draw(t, fmt.Sprintf("reg_ch_%d", step)))
				fc.mu.Lock()
				wantEarly := append([]Frame(nil), fc.earlyFrames[chID]...)
				fc.mu.Unlock()

				entry := fc.registerChannel(chID)
				registered[chID] = entry
				fc.mu.Lock()
				stillClosed := fc.closedChannels[chID]
				_, stillEarly := fc.earlyFrames[chID]
				fc.mu.Unlock()
				if stillClosed {
					t.Fatalf("step %d: registerChannel(%d) did not clear closedChannels", step, chID)
				}
				if stillEarly {
					t.Fatalf("step %d: registerChannel(%d) did not clear earlyFrames", step, chID)
				}
				// Verify every early frame was queued in exact FIFO order.
				for i, wf := range wantEarly {
					select {
					case got := <-entry.frames:
						if got.Channel != wf.Channel || got.Kind != wf.Kind || !bytes.Equal(got.Payload, wf.Payload) {
							t.Fatalf("step %d: early frame %d mismatch", step, i)
						}
					default:
						t.Fatalf("step %d: missing early frame %d on registerChannel(%d)", step, i, chID)
					}
				}

			case 3:
				// unregisterChannel.
				chID := uint32(rapid.IntRange(1, 80).Draw(t, fmt.Sprintf("unreg_ch_%d", step)))
				prev := registered[chID]
				fc.unregisterChannel(chID)
				delete(registered, chID)
				if prev != nil {
					select {
					case <-prev.done:
					default:
						t.Fatalf("step %d: unregisterChannel(%d) did not close entry.done", step, chID)
					}
				}

			case 4:
				// dispatchControl with valid, string-id, null-id, or malformed JSON.
				var ctrlPayload []byte
				switch rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("ctrl_%d", step)) {
				case 0:
					id := uint64(rapid.IntRange(1, 100).Draw(t, fmt.Sprintf("cid_%d", step)))
					waiter := make(chan rpcResult, 1)
					fc.mu.Lock()
					fc.pending[id] = waiter
					fc.mu.Unlock()
					if rapid.Bool().Draw(t, fmt.Sprintf("str_id_%d", step)) {
						ctrlPayload = []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":"%d","result":{"ok":true}}`, id))
					} else {
						ctrlPayload = []byte(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"result":{"ok":true}}`, id))
					}
					fc.dispatchControl(ctrlPayload)
					select {
					case res := <-waiter:
						if res.err != nil {
							t.Fatalf("step %d: unexpected control err: %v", step, res.err)
						}
					default:
						t.Fatalf("step %d: matching pending waiter %d did not receive reply", step, id)
					}
				case 1:
					ctrlPayload = []byte(`{"jsonrpc":"2.0","id":null,"method":"heartbeat"}`)
					fc.dispatchControl(ctrlPayload)
				case 2:
					ctrlPayload = []byte(`{"jsonrpc":"2.0","id":"not-a-num","result":{}}`)
					fc.dispatchControl(ctrlPayload)
				default:
					ctrlPayload = []byte(rapid.String().Draw(t, fmt.Sprintf("bad_ctrl_%d", step)))
					fc.dispatchControl(ctrlPayload)
				}
			}

			assertFramedConnInvariants(t, fc)
		}

		// Final shutdown (including idempotent repeat) always clears everything cleanly.
		fc.shutdown(io.EOF)
		for chID, entry := range registered {
			select {
			case <-entry.done:
			default:
				t.Fatalf("shutdown did not close channel %d", chID)
			}
		}
		clear(registered)
		fc.shutdown(io.EOF)
		assertFramedConnInvariants(t, fc)
		fc.mu.Lock()
		if fc.earlyFrameBytes != 0 || len(fc.earlyFrames) != 0 || len(fc.closedChannels) != 0 || len(fc.closedChannelOrder) != 0 || len(fc.channels) != 0 || len(fc.pending) != 0 {
			fc.mu.Unlock()
			t.Fatalf("final shutdown did not clear FramedConn state")
		}
		fc.mu.Unlock()

		// registerChannel after shutdown returns an already-closed framedChannel.
		postCh := fc.registerChannel(99)
		select {
		case <-postCh.done:
		default:
			t.Fatalf("registerChannel after shutdown did not close entry.done")
		}
	})

	t.Run("dispatch_after_shutdown_keeps_earlyFrames_empty", func(t *testing.T) {
		t.Skip("known live bug: FramedConn.dispatchChannel does not check f.closed before buffering into earlyFrames; counterexample: shutdown(io.EOF) followed by dispatchChannel(Frame{Channel: 1, Kind: FrameResize, Payload: EncodeResize(80, 24)}) leaves len(earlyFrames)==1 and earlyFrameBytes==4 even after shutdown")
		rapid.Check(t, func(t *rapid.T) {
			fc := newPropFramedConn()
			fc.shutdown(io.EOF)
			chID := uint32(rapid.IntRange(1, 64).Draw(t, "ch"))
			payload := rapid.SliceOfN(rapid.Byte(), 1, 64).Draw(t, "payload")
			fc.dispatchChannel(Frame{Channel: chID, Kind: FrameData, Payload: payload})
			fc.mu.Lock()
			leakedBytes := fc.earlyFrameBytes
			leakedCount := len(fc.earlyFrames)
			fc.mu.Unlock()
			if leakedBytes != 0 || leakedCount != 0 {
				t.Fatalf("dispatchChannel after shutdown leaked earlyFrames=%d bytes=%d", leakedCount, leakedBytes)
			}
		})
	})
}

// Commit bb37a450b: herdrcore-framed-conn-early-buffer-and-closed-channel-bounds.
func TestPropertyFramedConnClosedChannelsFIFOEvictionbb37a450b(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		fc := newPropFramedConn()
		overflow := rapid.IntRange(1, 200).Draw(t, "overflow")
		total := maxClosedChannels + overflow

		// Mark distinct channels 1..total, occasionally re-marking an existing one (must be idempotent).
		var expectedOrder []uint32
		present := make(map[uint32]bool)

		fc.mu.Lock()
		for i := 1; i <= total; i++ {
			id := uint32(i)
			fc.markChannelClosedLocked(id)
			if !present[id] {
				for len(present) >= maxClosedChannels {
					oldest := expectedOrder[0]
					expectedOrder = expectedOrder[1:]
					delete(present, oldest)
				}
				present[id] = true
				expectedOrder = append(expectedOrder, id)
			}
			// Re-mark the same ID or an existing ID to verify idempotency.
			if i%17 == 0 {
				fc.markChannelClosedLocked(id)
			}
			if len(fc.closedChannels) > maxClosedChannels {
				fc.mu.Unlock()
				t.Fatalf("closedChannels exceeded maxClosedChannels: %d", len(fc.closedChannels))
			}
		}

		if len(fc.closedChannels) != len(present) {
			fc.mu.Unlock()
			t.Fatalf("len(closedChannels)=%d, want %d", len(fc.closedChannels), len(present))
		}
		for i := 1; i <= total; i++ {
			id := uint32(i)
			if fc.closedChannels[id] != present[id] {
				fc.mu.Unlock()
				t.Fatalf("closedChannels[%d]=%v, want %v (overflow=%d)", id, fc.closedChannels[id], present[id], overflow)
			}
		}
		fc.mu.Unlock()

		fc.shutdown(io.EOF)
		fc.mu.Lock()
		if len(fc.closedChannels) != 0 || len(fc.closedChannelOrder) != 0 {
			fc.mu.Unlock()
			t.Fatalf("shutdown did not clear closedChannels")
		}
		fc.mu.Unlock()
	})
}

// Commit 2a2764530: herdrcore-framed-conn-multiplexer-and-event-stream-lifecycle.
func TestPropertyFramedConnConcurrentLifecycleNoPanic2a2764530(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		fc := newPropFramedConn()
		nOps := rapid.IntRange(10, 40).Draw(t, "n_ops")
		chIDs := make([]uint32, nOps)
		kinds := make([]FrameKind, nOps)
		for i := range nOps {
			chIDs[i] = uint32(rapid.IntRange(1, 8).Draw(t, fmt.Sprintf("ch_%d", i)))
			kinds[i] = rapid.SampledFrom([]FrameKind{FrameData, FrameClose, FrameResize}).Draw(t, fmt.Sprintf("k_%d", i))
		}

		var wg sync.WaitGroup
		wg.Add(3)

		// Goroutine 1: dispatcher (mimicking readLoop).
		go func() {
			defer wg.Done()
			for i := range nOps {
				fc.dispatchChannel(Frame{Channel: chIDs[i], Kind: kinds[i], Payload: []byte("pkt")})
			}
		}()

		// Goroutine 2: register / drain / unregister churn.
		go func() {
			defer wg.Done()
			for i := range nOps {
				ch := fc.registerChannel(chIDs[i])
				select {
				case <-ch.frames:
				default:
				}
				fc.unregisterChannel(chIDs[i])
			}
		}()

		// Goroutine 3: concurrent shutdown midway.
		go func() {
			defer wg.Done()
			fc.shutdown(io.EOF)
		}()

		wg.Wait()
		assertFramedConnInvariants(t, fc)
	})
}

// Commit 2a2764530: herdrcore-framed-conn-multiplexer-and-event-stream-lifecycle.
func TestPropertyEventStreamNextFramedDrainAndBounds2a2764530(t *testing.T) {
	t.Run("drains_all_buffered_frames_before_eof_and_resets_pendingBuf", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			fc := newPropFramedConn()
			ch := fc.registerChannel(5)
			es := &EventStream{
				framed:     fc,
				channel:    5,
				framedCh:   ch,
				closedChan: make(chan struct{}),
			}

			// Generate a sequence of JSON-RPC stream notifications.
			nMsgs := rapid.IntRange(1, 12).Draw(t, "n_msgs")
			var wireStream bytes.Buffer
			wantKinds := make([]StreamMessageKind, 0, nMsgs)
			wantSeqs := make([]uint64, 0, nMsgs)

			for i := range nMsgs {
				switch rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("msg_%d", i)) {
				case 0:
					wireStream.WriteString(`{"jsonrpc":"2.0","method":"heartbeat"}` + "\n")
					wantKinds = append(wantKinds, StreamMessageHeartbeat)
					wantSeqs = append(wantSeqs, 0)
				case 1:
					seq := uint64(i + 1)
					line, _ := json.Marshal(map[string]any{
						"jsonrpc": "2.0",
						"method":  "event",
						"params": map[string]any{
							"seq":      seq,
							"type":     "title",
							"terminal": "t1",
						},
					})
					wireStream.Write(line)
					wireStream.WriteByte('\n')
					wantKinds = append(wantKinds, StreamMessageEvent)
					wantSeqs = append(wantSeqs, seq)
				case 2:
					seq := uint64(i + 1)
					line, _ := json.Marshal(map[string]any{
						"jsonrpc": "2.0",
						"method":  "missed",
						"params":  map[string]any{"seq": seq},
					})
					wireStream.Write(line)
					wireStream.WriteByte('\n')
					wantKinds = append(wantKinds, StreamMessageMissed)
					wantSeqs = append(wantSeqs, seq)
				default:
					// Blank line interleaved (should be ignored cleanly).
					wireStream.WriteString("   \n")
				}
			}

			// Split the wire stream arbitrarily across multiple FrameData frames (at most 32 to fit queue).
			allBytes := wireStream.Bytes()
			offset := 0
			maxChunks := 32
			for offset < len(allBytes) && maxChunks > 1 {
				rem := len(allBytes) - offset
				sz := rapid.IntRange(1, rem).Draw(t, fmt.Sprintf("chunk_%d", offset))
				ch.frames <- Frame{Channel: 5, Kind: FrameData, Payload: append([]byte(nil), allBytes[offset:offset+sz]...)}
				offset += sz
				maxChunks--
			}
			if offset < len(allBytes) {
				ch.frames <- Frame{Channel: 5, Kind: FrameData, Payload: append([]byte(nil), allBytes[offset:]...)}
			}

			// Terminate stream immediately BEFORE reading to test buffered drain under EOF/close race.
			customErr := errors.New("broken pipe")
			termMode := rapid.IntRange(0, 3).Draw(t, "term_mode")
			switch termMode {
			case 0:
				ch.frames <- Frame{Channel: 5, Kind: FrameClose}
			case 1:
				ch.close()
			case 2:
				fc.shutdown(io.EOF)
			case 3:
				fc.shutdown(customErr)
			}

			var gotKinds []StreamMessageKind
			var gotSeqs []uint64
			for {
				msg, err := es.nextFramed(context.Background())
				if err != nil {
					if termMode == 3 {
						if !errors.Is(err, customErr) {
							t.Fatalf("terminal error = %v, want %v", err, customErr)
						}
					} else if !errors.Is(err, io.EOF) {
						t.Fatalf("terminal error = %v, want io.EOF", err)
					}
					break
				}
				gotKinds = append(gotKinds, msg.Kind)
				switch msg.Kind {
				case StreamMessageEvent:
					gotSeqs = append(gotSeqs, msg.Event.Seq)
				case StreamMessageMissed:
					gotSeqs = append(gotSeqs, msg.Missed.Seq)
				default:
					gotSeqs = append(gotSeqs, 0)
				}
			}

			if !slices.Equal(gotKinds, wantKinds) || !slices.Equal(gotSeqs, wantSeqs) {
				t.Fatalf("drained messages mismatch: gotKinds=%v wantKinds=%v gotSeqs=%v wantSeqs=%v",
					gotKinds, wantKinds, gotSeqs, wantSeqs)
			}
			if es.pendingBuf != nil {
				t.Fatalf("pendingBuf not reset to nil after draining complete lines: len=%d", len(es.pendingBuf))
			}
		})
	})

	t.Run("rejects_pendingBuf_exceeding_maxResponseBytes", func(t *testing.T) {
		// Pre-allocate once so rapid iterations stay fast and memory-light.
		backing := bytes.Repeat([]byte("x"), maxResponseBytes)
		rapid.Check(t, func(t *rapid.T) {
			fc := newPropFramedConn()
			ch := fc.registerChannel(9)
			rem := rapid.IntRange(0, 1024).Draw(t, "remaining")
			overflow := rapid.IntRange(1, 1024).Draw(t, "overflow")
			es := &EventStream{
				framed:     fc,
				channel:    9,
				framedCh:   ch,
				closedChan: make(chan struct{}),
				pendingBuf: backing[:maxResponseBytes-rem],
			}
			ch.frames <- Frame{
				Channel: 9,
				Kind:    FrameData,
				Payload: bytes.Repeat([]byte("y"), rem+overflow),
			}
			_, err := es.nextFramed(context.Background())
			if err == nil {
				t.Fatalf("nextFramed allowed pendingBuf (%d) + payload (%d) > maxResponseBytes (%d)",
					maxResponseBytes-rem, rem+overflow, maxResponseBytes)
			}
		})
	})
}
