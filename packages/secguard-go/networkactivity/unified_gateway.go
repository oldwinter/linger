package networkactivity

import "strings"

const (
	unifiedGatewayFallbackTarget = "\u2026"
	maxUnifiedGatewayTargetLen   = 160
)

// RecordUnifiedGatewayEvent records metadata-only inbound/local API gateway
// activity (model target, protocol kind, device boundary, byte counts, and
// outcome state). Prompts, responses, headers, and API keys are never stored.
func (l *Ledger) RecordUnifiedGatewayEvent(kind, modelTarget, boundaryStr, state string, sentBytes, receivedBytes int64) {
	if l == nil {
		return
	}
	if sentBytes < 0 {
		sentBytes = 0
	}
	if receivedBytes < 0 {
		receivedBytes = 0
	}
	b := normalizeUnifiedGatewayBoundary(boundaryStr)
	s := normalizeUnifiedGatewayState(state)
	if s == "blocked" {
		b = "blocked"
		sentBytes = 0
		receivedBytes = 0
	}
	l.record(Event{
		ID:       newEventID(),
		Source:   SourceUnifiedGateway,
		Kind:     normalizeUnifiedGatewayKind(kind),
		Target:   sanitizeUnifiedGatewayTarget(modelTarget),
		Boundary: b,
		Sent:     sentBytes,
		Received: receivedBytes,
		State:    s,
	})
}

// RecordUnifiedGatewayEvent records Unified Gateway activity on the process-local Device ledger.
func RecordUnifiedGatewayEvent(kind, modelTarget, boundaryStr, state string, sentBytes, receivedBytes int64) {
	Device.RecordUnifiedGatewayEvent(kind, modelTarget, boundaryStr, state, sentBytes, receivedBytes)
}

func normalizeUnifiedGatewayKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "prompt", "chat", "responses", "messages":
		return "prompt"
	case "metadata", "models", "count_tokens":
		return "metadata"
	case "embeddings":
		return "embeddings"
	case "audio_transcription":
		return "audio_transcription"
	case "audio_speech":
		return "audio_speech"
	case "image_generation", "images", "images_generations":
		return "image_generation"
	case "ocr":
		return "ocr"
	case "audio":
		return "audio"
	case "text":
		return "text"
	default:
		return "metadata"
	}
}

func normalizeUnifiedGatewayBoundary(boundaryStr string) string {
	switch strings.ToLower(strings.TrimSpace(boundaryStr)) {
	case "local", "loopback":
		return "local"
	case "lan":
		return "lan"
	case "blocked":
		return "blocked"
	default:
		return "unknown"
	}
}

func normalizeUnifiedGatewayState(state string) string {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "complete", "ok", "done":
		return "complete"
	case "failed", "error":
		return "failed"
	case "cancelled", "canceled":
		return "cancelled"
	case "blocked":
		return "blocked"
	default:
		return "complete"
	}
}

// sanitizeUnifiedGatewayTarget retains only safe model identifiers or loopback/LAN
// labels (no whitespace, control chars, URL query strings, or secrets).
func sanitizeUnifiedGatewayTarget(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > maxUnifiedGatewayTargetLen {
		return unifiedGatewayFallbackTarget
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "sk-lx-") || strings.HasPrefix(lower, "sk-") || strings.HasPrefix(lower, "bearer") {
		return unifiedGatewayFallbackTarget
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		isSafePunct := c == '.' || c == '_' || c == '-' || c == ':' || c == '/' || c == '@' || c == '+'
		if !isAlphaNum && !isSafePunct {
			return unifiedGatewayFallbackTarget
		}
	}
	return trimmed
}
