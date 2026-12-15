package localmodels

import (
	"bufio"
	"errors"
	"io"
)

const boundedTailerRetainCap = 64 * 1024

// boundedLineTailer incrementally reads newline-delimited lines from a growing
// file or stream using bufio.Reader.ReadSlice('\n') so arbitrarily large lines
// never allocate more than O(maxBytes). Lines exceeding maxBytes enter a
// discard state until the next '\n', preventing OOM and suffix corruption.
type boundedLineTailer struct {
	reader      *bufio.Reader
	maxBytes    int
	pending     []byte
	discardLine bool
}

func newBoundedLineTailer(r io.Reader, maxBytes int) *boundedLineTailer {
	if maxBytes <= 0 {
		maxBytes = maxEventLine
	}
	bufSize := min(maxBytes, boundedTailerRetainCap)
	if bufSize < 4096 {
		bufSize = 4096
	}
	return &boundedLineTailer{
		reader:   bufio.NewReaderSize(r, bufSize),
		maxBytes: maxBytes,
	}
}

// Drain delivers every complete line currently available in the underlying
// reader to onLine. Returning false from onLine stops draining immediately so
// callers can exit promptly on context cancellation.
func (t *boundedLineTailer) Drain(onLine func([]byte) bool) bool {
	for {
		frag, err := t.reader.ReadSlice('\n')
		// Fast path: full line fit in the read buffer with no prior pending bytes.
		if len(t.pending) == 0 && !t.discardLine && err == nil {
			if len(frag) <= t.maxBytes {
				if !onLine(frag) {
					return false
				}
			}
			continue
		}
		if len(frag) > 0 && !t.discardLine {
			needed := len(t.pending) + len(frag)
			if needed > t.maxBytes {
				t.pending = nil
				t.discardLine = true
			} else {
				if needed > cap(t.pending) {
					nextCap := max(cap(t.pending)*2, needed)
					if nextCap > t.maxBytes {
						nextCap = t.maxBytes
					}
					grown := make([]byte, len(t.pending), nextCap)
					copy(grown, t.pending)
					t.pending = grown
				}
				t.pending = append(t.pending, frag...)
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			// io.EOF or transient read error: preserve pending/discardLine
			// across poll ticks until more bytes arrive.
			return true
		}
		if t.discardLine {
			t.discardLine = false
			t.pending = nil
			continue
		}
		line := t.pending
		if cap(t.pending) > boundedTailerRetainCap {
			t.pending = nil
		} else {
			t.pending = t.pending[:0]
		}
		if !onLine(line) {
			return false
		}
	}
}

// Flush delivers any final unterminated trailing line after the producer has
// exited, unless that line already exceeded maxBytes and was discarded.
func (t *boundedLineTailer) Flush(onLine func([]byte) bool) bool {
	if t.discardLine || len(t.pending) == 0 {
		t.discardLine = false
		t.pending = nil
		return true
	}
	line := t.pending
	t.pending = nil
	return onLine(line)
}
