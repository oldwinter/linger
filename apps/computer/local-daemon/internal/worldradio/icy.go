package worldradio

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// ICYMetadata carries one decoded Shoutcast/Icecast StreamTitle update.
type ICYMetadata struct {
	StreamTitle string `json:"stream_title"`
	Artist      string `json:"artist"`
	Title       string `json:"title"`
}

// ParseICYMetadata parses a raw ICY metadata payload (UTF-8 with ISO-8859-1
// Latin-1 fallback) and extracts StreamTitle, Artist, and Title.
func ParseICYMetadata(raw []byte) (ICYMetadata, bool) {
	trimmed := bytes.TrimRight(raw, "\x00")
	if len(trimmed) == 0 {
		return ICYMetadata{}, false
	}
	decoded := decodeUTF8OrLatin1(trimmed)
	streamTitle, ok := extractStreamTitle(decoded)
	if !ok {
		return ICYMetadata{}, false
	}
	streamTitle = strings.TrimSpace(streamTitle)
	if streamTitle == "" {
		return ICYMetadata{}, false
	}
	artist, title := splitArtistTitle(streamTitle)
	return ICYMetadata{
		StreamTitle: streamTitle,
		Artist:      artist,
		Title:       title,
	}, true
}

func decodeUTF8OrLatin1(raw []byte) string {
	if utf8.Valid(raw) {
		return string(raw)
	}
	var b strings.Builder
	b.Grow(len(raw) * 2)
	for _, c := range raw {
		b.WriteRune(rune(c))
	}
	return b.String()
}

const (
	// Upper bounds for upstream Shoutcast/Icecast numeric headers. Real stations
	// typically advertise icy-metaint in 4 KiB..64 KiB and icy-br in 8..4096 kbps.
	// Keeping both strictly below math.MaxInt32 prevents signed int32 wraparound
	// and avoids echoing unbounded untrusted values in gateway headers.
	maxICYMetaIntBytes = 16 * 1024 * 1024
	maxICYBitrateKbps  = 100000
)

func extractStreamTitle(payload string) (string, bool) {
	const prefix = "streamtitle='"
	idx := indexASCIICaseInsensitive(payload, prefix)
	if idx < 0 {
		return "", false
	}
	rest := payload[idx+len(prefix):]
	if end := strings.Index(rest, "';"); end >= 0 {
		return rest[:end], true
	}
	if end := strings.LastIndexByte(rest, '\''); end >= 0 {
		return rest[:end], true
	}
	return rest, true
}

// indexASCIICaseInsensitive locates lowercase ASCII needle in s using ASCII-only
// case folding. Because UTF-8 multi-byte sequences never use bytes in [0x00, 0x7f]
// and ASCII folding never changes byte length, the returned byte offset is always
// safe for slicing s directly (unlike strings.ToLower on runes like Ⱥ, Ⱦ, or İ).
func indexASCIICaseInsensitive(s, needle string) int {
	n := len(needle)
	if n == 0 {
		return 0
	}
	if n > len(s) {
		return -1
	}
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		matched := true
		for j := 0; j < n; j++ {
			b := s[i+j]
			if b >= 'A' && b <= 'Z' {
				b += 'a' - 'A'
			}
			if b != needle[j] {
				matched = false
				break
			}
		}
		if matched {
			return i
		}
	}
	return -1
}

func splitArtistTitle(streamTitle string) (artist, title string) {
	for _, sep := range []string{" - ", " \u2013 ", " \u2014 "} {
		if left, right, ok := strings.Cut(streamTitle, sep); ok {
			left = strings.TrimSpace(left)
			right = strings.TrimSpace(right)
			if left != "" && right != "" {
				return left, right
			}
		}
	}
	return "", streamTitle
}

// ParseICYHeaders extracts icy-metaint, icy-br (kbps), and icy-name from an
// upstream HTTP response header map.
func ParseICYHeaders(h http.Header) (metaInt int, bitrateKbps int, icyName string) {
	if h == nil {
		return 0, 0, ""
	}
	if raw := strings.TrimSpace(getHeaderCaseInsensitive(h, "icy-metaint")); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n > 0 && n <= maxICYMetaIntBytes {
			metaInt = int(n)
		}
	}
	if raw := strings.TrimSpace(getHeaderCaseInsensitive(h, "icy-br")); raw != "" {
		// Some stations send "128, 64" or "128kbps".
		first := strings.Split(raw, ",")[0]
		first = strings.TrimSpace(strings.TrimSuffix(strings.ToLower(first), "kbps"))
		if n, err := strconv.ParseInt(first, 10, 64); err == nil && n > 0 && n <= maxICYBitrateKbps {
			bitrateKbps = int(n)
		}
	}
	if bitrateKbps == 0 {
		if info := strings.TrimSpace(getHeaderCaseInsensitive(h, "icy-audio-info")); info != "" {
			for _, part := range strings.Split(info, ";") {
				k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
				if !ok {
					continue
				}
				if strings.EqualFold(strings.TrimSpace(k), "bitrate") || strings.EqualFold(strings.TrimSpace(k), "ice-bitrate") {
					if n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil && n > 0 && n <= maxICYBitrateKbps {
						bitrateKbps = int(n)
						break
					}
				}
			}
		}
	}
	if raw := strings.TrimSpace(getHeaderCaseInsensitive(h, "icy-name")); raw != "" {
		icyName = strings.TrimSpace(decodeUTF8OrLatin1([]byte(raw)))
	}
	return metaInt, bitrateKbps, icyName
}

func getHeaderCaseInsensitive(h http.Header, name string) string {
	if v := h.Get(name); v != "" {
		return v
	}
	for k, vals := range h {
		if strings.EqualFold(k, name) && len(vals) > 0 {
			return vals[0]
		}
	}
	return ""
}

// ICYDemuxReader wraps an upstream audio stream, strips interleaved ICY
// metadata frames when metaInt > 0, and invokes onMeta for each changed
// StreamTitle while returning strictly pure audio bytes from Read.
type ICYDemuxReader struct {
	src            io.Reader
	metaInt        int
	audioRemaining int
	onMeta         func(ICYMetadata)
	lastTitle      string
	metaBuf        []byte
}

// NewICYDemuxReader creates an ICYDemuxReader. When metaInt <= 0, Read passes
// through bytes directly without demuxing.
func NewICYDemuxReader(src io.Reader, metaInt int, onMeta func(ICYMetadata)) *ICYDemuxReader {
	return &ICYDemuxReader{
		src:            src,
		metaInt:        metaInt,
		audioRemaining: metaInt,
		onMeta:         onMeta,
	}
}

// Read returns pure audio bytes with all interleaved ICY metadata blocks removed.
func (r *ICYDemuxReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.metaInt <= 0 {
		return r.src.Read(p)
	}

	for {
		if r.audioRemaining == 0 {
			if err := r.consumeMetadataBlock(); err != nil {
				return 0, err
			}
			r.audioRemaining = r.metaInt
		}
		toRead := len(p)
		if toRead > r.audioRemaining {
			toRead = r.audioRemaining
		}
		n, err := r.src.Read(p[:toRead])
		r.audioRemaining -= n
		if n > 0 {
			// Preserve EOF/errors for the next Read if we delivered audio bytes.
			if err == io.EOF {
				return n, nil
			}
			return n, err
		}
		if err != nil {
			return 0, err
		}
	}
}

func (r *ICYDemuxReader) consumeMetadataBlock() error {
	var lenByte [1]byte
	if _, err := io.ReadFull(r.src, lenByte[:]); err != nil {
		return err
	}
	metaLen := int(lenByte[0]) * 16
	if metaLen == 0 {
		return nil
	}
	if cap(r.metaBuf) < metaLen {
		r.metaBuf = make([]byte, metaLen)
	}
	buf := r.metaBuf[:metaLen]
	if _, err := io.ReadFull(r.src, buf); err != nil {
		return err
	}
	if meta, ok := ParseICYMetadata(buf); ok {
		if meta.StreamTitle != r.lastTitle {
			r.lastTitle = meta.StreamTitle
			if r.onMeta != nil {
				r.onMeta(meta)
			}
		}
	}
	return nil
}

// SSEEvent represents one Server-Sent Event published to /v0/world-radio/icy-events.
type SSEEvent struct {
	Event string
	Data  []byte
}

// ICYTitlePayload is the JSON payload for `event: icy_title`.
type ICYTitlePayload struct {
	SessionID   string `json:"session_id"`
	StreamTitle string `json:"stream_title"`
	Artist      string `json:"artist"`
	Title       string `json:"title"`
	Timestamp   string `json:"timestamp"`
}

// StreamStatsPayload is the JSON payload for `event: stream_stats`.
type StreamStatsPayload struct {
	SessionID     string  `json:"session_id"`
	StationID     string  `json:"station_id,omitempty"`
	Host          string  `json:"host"`
	BytesReceived int64   `json:"bytes_received"`
	BitrateKbps   int     `json:"bitrate_kbps"`
	BufferSeconds float64 `json:"buffer_seconds"`
	ICYMetaInt    int     `json:"icy_metaint"`
	Timestamp     string  `json:"timestamp"`
}

// StreamErrorPayload is the JSON payload for `event: stream_error`.
type StreamErrorPayload struct {
	SessionID string `json:"session_id"`
	Code      string `json:"code"`
	Message   string `json:"message"`
	Timestamp string `json:"timestamp"`
}

type sseSubscriber struct {
	ch chan SSEEvent
}

// SessionEventHub fans out ICY titles, periodic stream_stats, and stream_error
// events to connected EventSource subscribers keyed by session_id without ever
// blocking upstream audio streaming.
type SessionEventHub struct {
	mu      sync.Mutex
	subs    map[string]map[*sseSubscriber]struct{}
	lastICY map[string]SSEEvent
	now     func() time.Time
}

// NewSessionEventHub creates a thread-safe per-session SSE hub.
func NewSessionEventHub(now func() time.Time) *SessionEventHub {
	if now == nil {
		now = time.Now
	}
	return &SessionEventHub{
		subs:    make(map[string]map[*sseSubscriber]struct{}),
		lastICY: make(map[string]SSEEvent),
		now:     now,
	}
}

// Subscribe attaches a listener to sessionID and returns its event channel,
// any cached latest icy_title event, and an unsubscribe cleanup callback.
func (h *SessionEventHub) Subscribe(sessionID string) (<-chan SSEEvent, *SSEEvent, func()) {
	sub := &sseSubscriber{ch: make(chan SSEEvent, 32)}
	h.mu.Lock()
	if h.subs[sessionID] == nil {
		h.subs[sessionID] = make(map[*sseSubscriber]struct{})
	}
	h.subs[sessionID][sub] = struct{}{}
	var initial *SSEEvent
	if cached, ok := h.lastICY[sessionID]; ok {
		copied := SSEEvent{Event: cached.Event, Data: append([]byte(nil), cached.Data...)}
		initial = &copied
	}
	h.mu.Unlock()

	unsub := func() {
		h.mu.Lock()
		if group, ok := h.subs[sessionID]; ok {
			delete(group, sub)
			if len(group) == 0 {
				delete(h.subs, sessionID)
			}
		}
		h.mu.Unlock()
	}
	return sub.ch, initial, unsub
}

// PublishICYTitle broadcasts an `icy_title` SSE event for sessionID and caches
// it for late-joining EventSource clients on the same session.
func (h *SessionEventHub) PublishICYTitle(sessionID string, meta ICYMetadata) {
	payload, err := json.Marshal(ICYTitlePayload{
		SessionID:   sessionID,
		StreamTitle: meta.StreamTitle,
		Artist:      meta.Artist,
		Title:       meta.Title,
		Timestamp:   h.now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return
	}
	ev := SSEEvent{Event: "icy_title", Data: payload}
	h.mu.Lock()
	h.lastICY[sessionID] = ev
	h.publishLocked(sessionID, ev)
	h.mu.Unlock()
}

// PublishStreamStats broadcasts a `stream_stats` SSE event for sessionID.
func (h *SessionEventHub) PublishStreamStats(stats StreamStatsPayload) {
	if stats.Timestamp == "" {
		stats.Timestamp = h.now().UTC().Format(time.RFC3339)
	}
	payload, err := json.Marshal(stats)
	if err != nil {
		return
	}
	ev := SSEEvent{Event: "stream_stats", Data: payload}
	h.mu.Lock()
	h.publishLocked(stats.SessionID, ev)
	h.mu.Unlock()
}

// PublishStreamError broadcasts a `stream_error` SSE event for sessionID.
func (h *SessionEventHub) PublishStreamError(sessionID, code, message string) {
	payload, err := json.Marshal(StreamErrorPayload{
		SessionID: sessionID,
		Code:      code,
		Message:   message,
		Timestamp: h.now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return
	}
	ev := SSEEvent{Event: "stream_error", Data: payload}
	h.mu.Lock()
	h.publishLocked(sessionID, ev)
	h.mu.Unlock()
}

// ClearSession removes cached metadata for a closed or replaced session.
func (h *SessionEventHub) ClearSession(sessionID string) {
	if sessionID == "" {
		return
	}
	h.mu.Lock()
	delete(h.lastICY, sessionID)
	h.mu.Unlock()
}

func (h *SessionEventHub) publishLocked(sessionID string, ev SSEEvent) {
	group := h.subs[sessionID]
	for sub := range group {
		select {
		case sub.ch <- ev:
		default:
			// Drop oldest event to keep live audio streaming non-blocking.
			select {
			case <-sub.ch:
			default:
			}
			select {
			case sub.ch <- ev:
			default:
			}
		}
	}
}
