package herdrcore

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"testing"

	"pgregory.net/rapid"
)

// Commit 2a2764530: herdrcore-attach-session-buffered-drain-and-readbuf.
func TestPropertyAttachSessionBufferedDrainAndReadBuf2a2764530(t *testing.T) {
	t.Run("next_event_drains_fifo_before_eof_or_error", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			fc := newPropFramedConn()
			ch := fc.registerChannel(3)
			manualCredit := rapid.Bool().Draw(t, "manual_credit")
			session := &AttachSession{
				Result:     AttachResult{Channel: 3},
				conn:       fc,
				channel:    ch,
				options:    AttachOptions{ManualCredit: manualCredit},
				closedChan: make(chan struct{}),
			}

			nFrames := rapid.IntRange(0, 20).Draw(t, "n_frames")
			wantFrames := make([]Frame, 0, nFrames)
			for i := range nFrames {
				kind := rapid.SampledFrom([]FrameKind{FrameData, FrameResize, FrameFacts}).Draw(t, fmt.Sprintf("kind_%d", i))
				var payload []byte
				switch kind {
				case FrameData:
					payload = rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, fmt.Sprintf("data_%d", i))
				case FrameResize:
					cols := rapid.Uint16Range(1, 500).Draw(t, fmt.Sprintf("cols_%d", i))
					rows := rapid.Uint16Range(1, 200).Draw(t, fmt.Sprintf("rows_%d", i))
					payload = EncodeResize(cols, rows)
				case FrameFacts:
					payload = []byte(fmt.Sprintf(`{"seq":%d}`, i))
				}
				f := Frame{Channel: 3, Kind: kind, Payload: payload}
				wantFrames = append(wantFrames, f)
				ch.frames <- f
			}

			withFrameClose := rapid.Bool().Draw(t, "with_frame_close")
			if withFrameClose {
				ch.frames <- Frame{Channel: 3, Kind: FrameClose, Payload: []byte("bye")}
			}

			// Immediately close channel or shut down conn BEFORE calling NextEvent.
			customErr := errors.New("transport reset")
			closeMode := rapid.IntRange(0, 2).Draw(t, "close_mode")
			switch closeMode {
			case 0:
				ch.close()
			case 1:
				fc.shutdown(io.EOF)
			case 2:
				fc.shutdown(customErr)
			}

			for i, wf := range wantFrames {
				ev, err := session.NextEvent(context.Background())
				if err != nil {
					t.Fatalf("frame %d/%d lost before close: err=%v", i, len(wantFrames), err)
				}
				if ev.Kind != wf.Kind {
					t.Fatalf("frame %d kind = %v, want %v", i, ev.Kind, wf.Kind)
				}
				switch wf.Kind {
				case FrameData, FrameFacts:
					if !bytes.Equal(ev.Data, wf.Payload) {
						t.Fatalf("frame %d payload mismatch: got %x, want %x", i, ev.Data, wf.Payload)
					}
				case FrameResize:
					wantCols, wantRows, _ := DecodeResize(wf.Payload)
					if ev.Cols != wantCols || ev.Rows != wantRows {
						t.Fatalf("frame %d resize = (%d,%d), want (%d,%d)", i, ev.Cols, ev.Rows, wantCols, wantRows)
					}
				}
			}

			ev, err := session.NextEvent(context.Background())
			if withFrameClose {
				if !errors.Is(err, io.EOF) || ev.Kind != FrameClose {
					t.Fatalf("FrameClose result = (%+v, %v), want (FrameClose, io.EOF)", ev, err)
				}
			} else if closeMode == 2 {
				if !errors.Is(err, customErr) {
					t.Fatalf("post-drain error = %v, want %v", err, customErr)
				}
			} else {
				if !errors.Is(err, io.EOF) {
					t.Fatalf("post-drain error = %v, want io.EOF", err)
				}
			}
		})
	})

	t.Run("read_concatenates_stream_and_resets_readBuf_nil", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			fc := newPropFramedConn()
			ch := fc.registerChannel(4)

			type resizeDim struct{ cols, rows uint16 }
			var gotResizes []resizeDim
			var wantResizes []resizeDim
			var wantStream bytes.Buffer

			session := &AttachSession{
				Result:  AttachResult{Channel: 4},
				conn:    fc,
				channel: ch,
				options: AttachOptions{
					ManualCredit: true,
					OnResize: func(cols, rows uint16) {
						gotResizes = append(gotResizes, resizeDim{cols: cols, rows: rows})
					},
				},
				closedChan: make(chan struct{}),
			}

			nFrames := rapid.IntRange(1, 20).Draw(t, "n_frames")
			for i := range nFrames {
				if rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("is_resize_%d", i)) == 0 {
					cols := rapid.Uint16Range(1, 300).Draw(t, fmt.Sprintf("c_%d", i))
					rows := rapid.Uint16Range(1, 120).Draw(t, fmt.Sprintf("r_%d", i))
					wantResizes = append(wantResizes, resizeDim{cols: cols, rows: rows})
					ch.frames <- Frame{Channel: 4, Kind: FrameResize, Payload: EncodeResize(cols, rows)}
				} else {
					chunk := rapid.SliceOfN(rapid.Byte(), 0, 96).Draw(t, fmt.Sprintf("chunk_%d", i))
					if len(chunk) == 0 {
						// ReadFrame leaves Payload nil for zero-length frames.
						chunk = nil
					}
					wantStream.Write(chunk)
					ch.frames <- Frame{Channel: 4, Kind: FrameData, Payload: chunk}
				}
			}
			if rapid.Bool().Draw(t, "close_ch") {
				ch.close()
			} else {
				fc.shutdown(io.EOF)
			}

			var gotStream bytes.Buffer
			readIter := 0
			for {
				bufLen := rapid.IntRange(1, 128).Draw(t, fmt.Sprintf("buf_%d", readIter))
				readIter++
				buf := make([]byte, bufLen)
				n, err := session.Read(buf)
				if n > 0 {
					gotStream.Write(buf[:n])
				}
				// Whenever the current readBuf is completely drained, backing slice MUST be released (nil).
				if len(session.readBuf) == 0 && session.readBuf != nil {
					t.Fatalf("readBuf has len=0 but non-nil backing slice (cap=%d)", cap(session.readBuf))
				}
				if errors.Is(err, io.EOF) {
					break
				}
				if err != nil {
					t.Fatalf("unexpected Read error: %v", err)
				}
			}

			if !bytes.Equal(gotStream.Bytes(), wantStream.Bytes()) {
				t.Fatalf("Read byte stream mismatch: got %d bytes, want %d bytes", gotStream.Len(), wantStream.Len())
			}
			if !slices.Equal(gotResizes, wantResizes) {
				t.Fatalf("OnResize sequence = %v, want %v", gotResizes, wantResizes)
			}
			if session.readBuf != nil {
				t.Fatalf("readBuf not nil at EOF: len=%d cap=%d", len(session.readBuf), cap(session.readBuf))
			}
		})
	})
}
