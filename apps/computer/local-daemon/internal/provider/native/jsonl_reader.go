package native

import (
	"bufio"
	"bytes"
	"errors"
	"io"
)

const (
	// maxBoundedJSONLLineBytes caps a single JSONL line during transcript/session
	// scans so a corrupt or newline-free multi-hundred-MB line cannot OOM the
	// daemon. Oversized lines are skipped cleanly to the next '\n'.
	maxBoundedJSONLLineBytes = 16 << 20
	jsonlReadBufSize         = 64 << 10
)

var (
	antigravityCheckpointLiteral = []byte("CHECKPOINT")
	antigravityUnicodeEscape     = []byte(`\u`)
)

// mayContainAntigravityCheckpoint returns false only when trimmed JSON bytes
// cannot possibly decode to {"type":"CHECKPOINT"} (including \uXXXX escapes).
func mayContainAntigravityCheckpoint(trimmed []byte) bool {
	return bytes.Contains(trimmed, antigravityCheckpointLiteral) ||
		bytes.Contains(trimmed, antigravityUnicodeEscape)
}

// forEachBoundedJSONLLine streams newline-delimited lines from r using
// bufio.Reader.ReadSlice('\n') so memory stays bounded by maxLineBytes.
// Lines longer than maxLineBytes are drained and skipped cleanly to the next
// newline without aborting surrounding valid entries.
func forEachBoundedJSONLLine(r io.Reader, maxLineBytes int, visit func(trimmed []byte) bool) error {
	if maxLineBytes <= 0 {
		maxLineBytes = maxBoundedJSONLLineBytes
	}
	reader := bufio.NewReaderSize(r, jsonlReadBufSize)
	var pending []byte
	discardLine := false
	for {
		frag, err := reader.ReadSlice('\n')
		// Fast path: full line fit in the 64 KiB read buffer with no overflow.
		if len(pending) == 0 && !discardLine && (err == nil || errors.Is(err, io.EOF)) {
			if len(frag) <= maxLineBytes {
				if trimmed := bytes.TrimSpace(frag); len(trimmed) > 0 {
					if !visit(trimmed) {
						return nil
					}
				}
			}
			if errors.Is(err, io.EOF) {
				return nil
			}
			continue
		}
		if len(frag) > 0 && !discardLine {
			if len(pending)+len(frag) > maxLineBytes {
				pending = nil
				discardLine = true
			} else {
				pending = append(pending, frag...)
			}
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		if discardLine {
			discardLine = false
			pending = nil
		} else if len(pending) > 0 {
			if trimmed := bytes.TrimSpace(pending); len(trimmed) > 0 {
				if !visit(trimmed) {
					return nil
				}
			}
			if cap(pending) > jsonlReadBufSize {
				pending = nil
			} else {
				pending = pending[:0]
			}
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
	}
}

// forEachCompleteBoundedJSONLLine streams only newline-terminated lines from r,
// returning the exact byte count consumed through the last '\n' and whether
// non-whitespace trailing bytes without a '\n' were left unread at EOF.
func forEachCompleteBoundedJSONLLine(
	r io.Reader,
	maxLineBytes int,
	visit func(trimmed []byte) bool,
) (consumed int64, hasTrailingPartial bool, err error) {
	if maxLineBytes <= 0 {
		maxLineBytes = maxBoundedJSONLLineBytes
	}
	reader := bufio.NewReaderSize(r, jsonlReadBufSize)
	var pending []byte
	var lineBytes int64
	discardLine := false
	sawNonSpaceDiscarded := false
	for {
		frag, readErr := reader.ReadSlice('\n')
		lineBytes += int64(len(frag))
		if errors.Is(readErr, bufio.ErrBufferFull) {
			if !discardLine {
				if len(pending)+len(frag) > maxLineBytes {
					if len(bytes.TrimSpace(pending)) > 0 || len(bytes.TrimSpace(frag)) > 0 {
						sawNonSpaceDiscarded = true
					}
					pending = nil
					discardLine = true
				} else {
					pending = append(pending, frag...)
				}
			} else if !sawNonSpaceDiscarded && len(bytes.TrimSpace(frag)) > 0 {
				sawNonSpaceDiscarded = true
			}
			continue
		}
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			return consumed, false, readErr
		}
		if errors.Is(readErr, io.EOF) {
			if discardLine {
				hasTrailingPartial = sawNonSpaceDiscarded || len(bytes.TrimSpace(frag)) > 0
			} else {
				hasTrailingPartial = len(bytes.TrimSpace(pending)) > 0 || len(bytes.TrimSpace(frag)) > 0
			}
			return consumed, hasTrailingPartial, nil
		}
		consumed += lineBytes
		lineBytes = 0
		if discardLine {
			discardLine = false
			sawNonSpaceDiscarded = false
			pending = nil
			continue
		}
		var line []byte
		if len(pending) == 0 {
			if len(frag) <= maxLineBytes {
				line = frag
			}
		} else if len(pending)+len(frag) <= maxLineBytes {
			pending = append(pending, frag...)
			line = pending
		}
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			if !visit(trimmed) {
				return consumed, false, nil
			}
		}
		if cap(pending) > jsonlReadBufSize {
			pending = nil
		} else {
			pending = pending[:0]
		}
	}
}
