package transcript

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"sync"
)

const (
	lineScanBufSize         = 1 << 20  // 1 MiB pooled scan buffer
	maxLineBytes            = 16 << 20 // 16 MiB single-line safety cap
	maxRetainedCarryCap     = 256 << 10
	largeFileScanThreshold  = 8 << 20 // >8 MiB files acquire a bounded background scan slot
	maxConcurrentLargeScans = 4
)

var (
	lineBufPool = sync.Pool{
		New: func() any {
			buf := make([]byte, lineScanBufSize)
			return &buf
		},
	}
	largeScanSem = make(chan struct{}, maxConcurrentLargeScans)
)

// AcquireLargeScanSlot limits concurrent full scans of >8 MiB transcript files
// to 4 bounded slots while honoring context cancellation.
func AcquireLargeScanSlot(ctx context.Context, fileSize int64) (release func(), err error) {
	if fileSize <= largeFileScanThreshold {
		return func() {}, nil
	}
	select {
	case largeScanSem <- struct{}{}:
		var once sync.Once
		return func() {
			once.Do(func() { <-largeScanSem })
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// ScanLinesRange streams complete newline-delimited (or EOF-terminated) lines
// from f across [startOffset, endOffset) using a pooled 1 MiB read buffer.
// Each callback receives the exact byte offset where the line starts, the byte
// offset immediately after the line (including line ending), and the trimmed
// line bytes without trailing \r\n. Oversized rows produce one nil line to
// keep physical row numbers aligned with companion files. Returning false stops early.
func ScanLinesRange(
	ctx context.Context,
	f *os.File,
	startOffset int64,
	endOffset int64,
	onLine func(offset int64, nextOffset int64, line []byte) bool,
) (bytesRead int64, err error) {
	if startOffset < 0 {
		startOffset = 0
	}
	if endOffset <= startOffset {
		return 0, nil
	}
	release, err := AcquireLargeScanSlot(ctx, endOffset-startOffset)
	if err != nil {
		return 0, err
	}
	defer release()

	bufPtr := lineBufPool.Get().(*[]byte)
	buf := *bufPtr
	defer lineBufPool.Put(bufPtr)

	var carry []byte
	var oversized bool
	carryOffset := startOffset
	pos := startOffset

	for pos < endOffset {
		if err := ctx.Err(); err != nil {
			return bytesRead, err
		}
		toRead := int64(len(buf))
		if remaining := endOffset - pos; remaining < toRead {
			toRead = remaining
		}
		n, readErr := f.ReadAt(buf[:toRead], pos)
		if n > 0 {
			bytesRead += int64(n)
			chunk := buf[:n]
			chunkPos := pos
			pos += int64(n)

			for len(chunk) > 0 {
				nl := bytes.IndexByte(chunk, '\n')
				if nl < 0 {
					if oversized {
						break
					}
					if len(carry) == 0 {
						carryOffset = chunkPos
					}
					if len(carry)+len(chunk) <= maxLineBytes {
						carry = append(carry, chunk...)
					} else {
						oversized = true
						carry = nil
					}
					break
				}
				segment := chunk[:nl+1]
				nextPos := chunkPos + int64(len(segment))
				var lineStart int64
				var fullLine []byte
				if oversized {
					lineStart = carryOffset
					oversized = false
				} else if len(carry) > 0 {
					lineStart = carryOffset
					if len(carry)+len(segment) <= maxLineBytes {
						carry = append(carry, segment...)
						fullLine = carry
					}
				} else {
					lineStart = chunkPos
					fullLine = segment
				}
				if !onLine(lineStart, nextPos, bytes.TrimRight(fullLine, "\r\n")) {
					return bytesRead, nil
				}
				if cap(carry) > maxRetainedCarryCap {
					carry = nil
				} else {
					carry = carry[:0]
				}
				chunk = chunk[nl+1:]
				chunkPos = nextPos
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return bytesRead, readErr
		}
	}

	if oversized || len(carry) > 0 {
		trimmed := bytes.TrimRight(carry, "\r\n")
		onLine(carryOffset, pos, trimmed)
	}
	return bytesRead, nil
}
