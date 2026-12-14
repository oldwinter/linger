// Package realtime implements TeamHub's single /v0/events SSE engine,
// contiguous room_seq gap backfill, RunPresentationTracker, and
// VoiceSessionStream.
package realtime

import (
	"bufio"
	"errors"
	"io"
	"strings"
)

const (
	// MaxSSELineBytes caps a single SSE line (2 MiB).
	MaxSSELineBytes = 2 << 20
	// MaxSSEEventBytes caps cumulative data payload bytes across multi-line
	// `data:` fields within a single SSE event frame (4 MiB) to prevent
	// unbounded memory growth and OOM on mobile devices.
	MaxSSEEventBytes = 4 << 20
)

// ErrSSEEventTooLarge is returned by ReadSSE when a single SSE event's
// cumulative data payload exceeds MaxSSEEventBytes.
var ErrSSEEventTooLarge = errors.New("realtime: SSE event payload exceeds safety limit")

// SSEEvent is a parsed Server-Sent Event frame (or comment heartbeat).
type SSEEvent struct {
	Event   string
	ID      string
	Data    string
	Comment string
	Retry   string
}

// ReadSSE reads Server-Sent Events from r until EOF or error, invoking onEvent
// for every complete event or comment line.
func ReadSSE(r io.Reader, onEvent func(SSEEvent) bool) error {
	scanner := bufio.NewScanner(r)
	// Allow up to 2 MiB per SSE event line for large message/presentation payloads.
	scanner.Buffer(make([]byte, 0, 64*1024), MaxSSELineBytes)

	var (
		evType   string
		evID     string
		evRetry  string
		dataBuf  strings.Builder
		hasData  bool
		hasField bool
	)

	resetFrame := func() {
		evType = ""
		evID = ""
		evRetry = ""
		dataBuf.Reset()
		hasData = false
		hasField = false
	}

	flush := func() bool {
		if !hasField && !hasData {
			return true
		}
		ev := SSEEvent{
			Event: evType,
			ID:    evID,
			Data:  dataBuf.String(),
			Retry: evRetry,
		}
		resetFrame()
		return onEvent(ev)
	}

	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if line == "" {
			if !flush() {
				return nil
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			comment := strings.TrimSpace(strings.TrimPrefix(line, ":"))
			if !onEvent(SSEEvent{Comment: comment}) {
				return nil
			}
			continue
		}
		field, value, found := strings.Cut(line, ":")
		if !found {
			field = line
			value = ""
		} else if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		switch field {
		case "event":
			evType = value
			hasField = true
		case "data":
			addBytes := len(value)
			if hasData {
				addBytes++ // joining newline byte
			}
			if dataBuf.Len()+addBytes > MaxSSEEventBytes {
				resetFrame()
				return ErrSSEEventTooLarge
			}
			if hasData {
				dataBuf.WriteByte('\n')
			}
			dataBuf.WriteString(value)
			hasData = true
			hasField = true
		case "id":
			evID = value
			hasField = true
		case "retry":
			evRetry = value
			hasField = true
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	flush()
	return nil
}
