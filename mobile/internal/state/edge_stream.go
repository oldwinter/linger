package state

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

const (
	maxEdgeStreamDeltaBytes   = 16 * 1024
	maxEdgeStreamErrorRunes   = 240
	edgeStreamIDPrefix        = "edge_stream_"
	edgeStreamBuiltinModelTag = "builtin"
)

var (
	// ErrEdgeStreamEmptyQuestion indicates an empty offline emergency prompt.
	ErrEdgeStreamEmptyQuestion = errors.New("state: offline emergency question is required")
	// ErrEdgeStreamUnavailable indicates the on-device EdgeModel runtime is unavailable or closed.
	ErrEdgeStreamUnavailable = errors.New("state: edge model streaming unavailable")

	bearerSecretRE    = regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]+`)
	authHeaderRE      = regexp.MustCompile(`(?i)\bauthorization\s*:\s*[^\s,;]+(?:\s+[^\s,;]+)?`)
	skTokenRE         = regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{8,}`)
	kvSecretRE        = regexp.MustCompile(`(?i)\b(api[_-]?key|access[_-]?token|secret|token)\s*([=:])\s*[^\s,;]+`)
	urlUserInfoSecret = regexp.MustCompile(`://[^/\s@]+@`)
)

// EdgeStreamPhase identifies the lifecycle phase of an offline emergency stream event.
type EdgeStreamPhase string

const (
	EdgeStreamPhaseDelta     EdgeStreamPhase = "delta"
	EdgeStreamPhaseCompleted EdgeStreamPhase = "completed"
	EdgeStreamPhaseCanceled  EdgeStreamPhase = "canceled"
	EdgeStreamPhaseFailed    EdgeStreamPhase = "failed"
)

// EdgeStreamEvent carries one strictly ordered update from an active
// workspace-scoped on-device offline emergency stream.
type EdgeStreamEvent struct {
	StreamID            string                    `json:"stream_id"`
	WorkspaceScope      string                    `json:"workspace_scope,omitempty"`
	WorkspaceGeneration uint64                    `json:"workspace_generation"`
	Seq                 uint64                    `json:"seq"`
	Phase               EdgeStreamPhase           `json:"phase"`
	Delta               string                    `json:"delta,omitempty"`
	AccumulatedChars    int                       `json:"accumulated_chars"`
	Done                bool                      `json:"done"`
	EngineKind          edgemodel.BackendKind     `json:"engine_kind,omitempty"`
	Provider            string                    `json:"provider,omitempty"`
	ModelID             string                    `json:"model_id,omitempty"`
	FallbackUsed        bool                      `json:"fallback_used"`
	Grounded            bool                      `json:"grounded,omitempty"`
	Citations           []edgemodel.GroundingItem `json:"citations,omitempty"`
	HandoffMarkdown     string                    `json:"handoff_markdown,omitempty"`
	LatencyMs           int64                     `json:"latency_ms,omitempty"`
	ErrorCode           string                    `json:"error_code,omitempty"`
	ErrorMessage        string                    `json:"error_message,omitempty"`
}

// EdgeStreamStartResult identifies an accepted offline emergency stream.
type EdgeStreamStartResult struct {
	StreamID            string `json:"stream_id"`
	Accepted            bool   `json:"accepted"`
	WorkspaceScope      string `json:"workspace_scope,omitempty"`
	WorkspaceGeneration uint64 `json:"workspace_generation"`
}

// EdgeStreamCancelResult reports whether an active offline emergency stream was canceled.
type EdgeStreamCancelResult struct {
	StreamID string `json:"stream_id,omitempty"`
	Canceled bool   `json:"canceled"`
}

type activeEdgeStream struct {
	id             string
	workspaceScope string
	workspaceGen   uint64
	fence          uint64
	cancel         context.CancelFunc

	// Protected by AppStore.edgeStreamMu.
	seq          uint64
	superseded   bool
	userCanceled bool
	terminated   bool

	// Owned exclusively by the single stream runner goroutine.
	accumulated int
	lastBackend edgemodel.BackendKind
	lastModel   string
}

// SetOnEdgeStreamEvent registers a callback notified for ordered offline
// emergency stream deltas and terminal lifecycle events.
func (s *AppStore) SetOnEdgeStreamEvent(fn func(EdgeStreamEvent)) {
	if s == nil {
		return
	}
	s.edgeEmitMu.Lock()
	s.edgeStreamMu.Lock()
	s.onEdgeStreamEvent = fn
	s.edgeStreamMu.Unlock()
	s.edgeEmitMu.Unlock()
}

// StreamEdgeOfflineEmergency runs synchronous streaming offline emergency
// inference grounded in the active workspace's local SQLite cache.
func (s *AppStore) StreamEdgeOfflineEmergency(
	ctx context.Context,
	question string,
	sourceHint string,
	onDelta edgemodel.TextStreamCallback,
) (edgemodel.EmergencyAnswer, error) {
	if s == nil || s.edgeModel == nil {
		return edgemodel.EmergencyAnswer{}, ErrEdgeStreamUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return edgemodel.EmergencyAnswer{}, err
	}
	if s.IsBiometricLocked() || s.isWorkspaceContextStale(ctx) {
		return edgemodel.EmergencyAnswer{}, context.Canceled
	}
	q := strings.TrimSpace(question)
	if q == "" {
		return edgemodel.EmergencyAnswer{}, ErrEdgeStreamEmptyQuestion
	}
	grounding := s.gatherLocalGrounding(ctx, q, strings.ToLower(strings.TrimSpace(sourceHint)))
	if err := ctx.Err(); err != nil {
		return edgemodel.EmergencyAnswer{}, err
	}
	return s.edgeModel.StreamOfflineEmergency(ctx, q, grounding, onDelta)
}

// StartEdgeOfflineEmergencyStream starts an asynchronous, cancelable,
// workspace-scoped offline emergency stream. Any prior in-flight stream is
// atomically superseded and canceled so its stale deltas or terminal events
// can never be emitted after supersession.
func (s *AppStore) StartEdgeOfflineEmergencyStream(
	ctx context.Context,
	question string,
	sourceHint string,
) (EdgeStreamStartResult, error) {
	if s == nil || s.edgeModel == nil {
		return EdgeStreamStartResult{}, ErrEdgeStreamUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return EdgeStreamStartResult{}, err
	}
	q := strings.TrimSpace(question)
	if q == "" {
		return EdgeStreamStartResult{}, ErrEdgeStreamEmptyQuestion
	}
	normHint := strings.ToLower(strings.TrimSpace(sourceHint))
	closeCtx := s.closeContext()

	// Lock ordering: s.mu -> s.edgeEmitMu -> s.edgeStreamMu.
	// Holding edgeEmitMu across supersession guarantees any in-flight callback of the
	// previous stream completes before the replacement stream becomes active.
	s.mu.RLock()
	currentSession := s.outboxSessionLocked()
	session := sessionFor(ctx, currentSession)
	stale := s.biometricLocked || (ctx.Value(workspaceContextKey{}) != nil && session != currentSession)
	if stale {
		s.mu.RUnlock()
		return EdgeStreamStartResult{}, context.Canceled
	}

	// Bump fence before blocking on edgeEmitMu so a currently emitting stream cannot
	// squeeze another delta in before this superseding start acquires edgeEmitMu.
	s.edgeFenceGen.Add(1)
	s.edgeEmitMu.Lock()
	s.edgeStreamMu.Lock()
	if s.edgeStreamClosed {
		s.edgeStreamMu.Unlock()
		s.edgeEmitMu.Unlock()
		s.mu.RUnlock()
		return EdgeStreamStartResult{}, ErrEdgeStreamUnavailable
	}

	var prevCancel context.CancelFunc
	if prev := s.activeEdgeStream; prev != nil {
		prev.superseded = true
		prevCancel = prev.cancel
	}

	boundCtx, releaseSession := session.Bind(closeCtx)
	streamCtx, streamCancel := context.WithCancel(boundCtx)

	s.nextEdgeStreamNum++
	streamID := fmt.Sprintf("%s%d_%d", edgeStreamIDPrefix, s.nextEdgeStreamNum, time.Now().UnixNano())
	handle := &activeEdgeStream{
		id:             streamID,
		workspaceScope: session.Scope,
		workspaceGen:   session.Generation,
		fence:          s.edgeFenceGen.Add(1),
		cancel:         streamCancel,
	}
	s.activeEdgeStream = handle
	s.edgeStreamWG.Add(1)
	s.edgeStreamMu.Unlock()
	s.edgeEmitMu.Unlock()
	s.mu.RUnlock()

	if prevCancel != nil {
		prevCancel()
	}

	go s.runEdgeOfflineEmergencyStream(handle, streamCtx, releaseSession, q, normHint)

	return EdgeStreamStartResult{
		StreamID:            streamID,
		Accepted:            true,
		WorkspaceScope:      session.Scope,
		WorkspaceGeneration: session.Generation,
	}, nil
}

// CancelEdgeOfflineEmergencyStream idempotently cancels the active offline
// emergency stream (matching streamID when non-empty, or any active stream
// when streamID is empty) without blocking caller threads or callbacks.
func (s *AppStore) CancelEdgeOfflineEmergencyStream(streamID string) EdgeStreamCancelResult {
	if s == nil {
		return EdgeStreamCancelResult{}
	}
	trimmed := strings.TrimSpace(streamID)

	s.edgeStreamMu.Lock()
	handle := s.activeEdgeStream
	if handle == nil || handle.superseded || handle.terminated {
		s.edgeStreamMu.Unlock()
		return EdgeStreamCancelResult{StreamID: trimmed, Canceled: false}
	}
	if trimmed != "" && handle.id != trimmed {
		s.edgeStreamMu.Unlock()
		return EdgeStreamCancelResult{StreamID: trimmed, Canceled: false}
	}
	handle.userCanceled = true
	id := handle.id
	cancelFn := handle.cancel
	s.edgeStreamMu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	return EdgeStreamCancelResult{
		StreamID: id,
		Canceled: true,
	}
}

// WaitEdgeStreams blocks until all in-flight offline emergency stream
// goroutines finish cleanup or ctx expires.
func (s *AppStore) WaitEdgeStreams(ctx context.Context) error {
	if s == nil {
		return nil
	}
	done := make(chan struct{})
	go func() {
		s.edgeStreamWG.Wait()
		close(done)
	}()
	if ctx == nil {
		<-done
		return nil
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// cancelActiveEdgeStreamForReset supersedes and cancels any active edge stream
// on workspace switch, disconnect, or biometric lock. Caller holds s.mu.
// Lock ordering: s.mu -> s.edgeEmitMu -> s.edgeStreamMu.
func (s *AppStore) cancelActiveEdgeStreamForReset() {
	s.edgeFenceGen.Add(1)
	s.edgeEmitMu.Lock()
	s.edgeStreamMu.Lock()
	var cancelFn context.CancelFunc
	if handle := s.activeEdgeStream; handle != nil {
		handle.superseded = true
		cancelFn = handle.cancel
		s.activeEdgeStream = nil
	}
	s.edgeStreamMu.Unlock()
	s.edgeEmitMu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
}

func (s *AppStore) closeEdgeStreams() {
	s.edgeFenceGen.Add(1)
	s.edgeEmitMu.Lock()
	s.edgeStreamMu.Lock()
	s.edgeStreamClosed = true
	var cancelFn context.CancelFunc
	if handle := s.activeEdgeStream; handle != nil {
		handle.superseded = true
		cancelFn = handle.cancel
		s.activeEdgeStream = nil
	}
	s.edgeStreamMu.Unlock()
	s.edgeEmitMu.Unlock()
	if cancelFn != nil {
		cancelFn()
	}
	s.edgeStreamWG.Wait()
}

func (s *AppStore) runEdgeOfflineEmergencyStream(
	handle *activeEdgeStream,
	streamCtx context.Context,
	releaseSession context.CancelFunc,
	question string,
	sourceHint string,
) {
	start := time.Now()
	defer func() {
		releaseSession()
		handle.cancel()
		s.clearEdgeStreamHandle(handle)
		s.edgeStreamWG.Done()
	}()

	if streamCtx.Err() != nil {
		s.emitEdgeStreamStopIfUserCanceled(handle, start)
		return
	}

	grounding := s.gatherLocalGrounding(streamCtx, question, sourceHint)
	if streamCtx.Err() != nil {
		s.emitEdgeStreamStopIfUserCanceled(handle, start)
		return
	}

	ans, err := s.edgeModel.StreamOfflineEmergency(streamCtx, question, grounding, func(d edgemodel.TextStreamDelta) error {
		if !s.isEdgeStreamActive(handle) {
			return context.Canceled
		}
		if d.Backend != "" {
			handle.lastBackend = d.Backend
		}
		if trimmedModel := strings.TrimSpace(d.Model); trimmedModel != "" {
			handle.lastModel = trimmedModel
		}
		clean := sanitizeEdgeStreamDelta(d.Delta)
		if clean == "" {
			return nil
		}
		backend := resolveEdgeBackend(handle.lastBackend)
		modelID := resolveEdgeModelID(handle.lastModel, backend)
		for _, chunk := range splitUTF8Chunks(clean, maxEdgeStreamDeltaBytes) {
			handle.accumulated += utf8.RuneCountInString(chunk)
			ok := s.emitEdgeStreamEvent(handle, EdgeStreamEvent{
				StreamID:            handle.id,
				WorkspaceScope:      handle.workspaceScope,
				WorkspaceGeneration: handle.workspaceGen,
				Phase:               EdgeStreamPhaseDelta,
				Delta:               chunk,
				AccumulatedChars:    handle.accumulated,
				Done:                false,
				EngineKind:          backend,
				Provider:            string(backend),
				ModelID:             modelID,
				FallbackUsed:        isFallbackEdgeBackend(backend),
			})
			if !ok {
				return context.Canceled
			}
		}
		return nil
	})

	if err != nil {
		superseded, userCanceled := s.edgeStreamFlags(handle)
		if superseded {
			return
		}
		backend := resolveEdgeBackend(handle.lastBackend)
		modelID := resolveEdgeModelID(handle.lastModel, backend)
		if userCanceled {
			s.emitEdgeStreamEvent(handle, EdgeStreamEvent{
				StreamID:            handle.id,
				WorkspaceScope:      handle.workspaceScope,
				WorkspaceGeneration: handle.workspaceGen,
				Phase:               EdgeStreamPhaseCanceled,
				AccumulatedChars:    handle.accumulated,
				Done:                true,
				EngineKind:          backend,
				Provider:            string(backend),
				ModelID:             modelID,
				FallbackUsed:        isFallbackEdgeBackend(backend),
				LatencyMs:           time.Since(start).Milliseconds(),
			})
			return
		}
		if errors.Is(err, context.Canceled) {
			// Context canceled due to workspace transition or shutdown; never surface stale error.
			return
		}
		code, msg := classifyEdgeStreamError(err)
		s.emitEdgeStreamEvent(handle, EdgeStreamEvent{
			StreamID:            handle.id,
			WorkspaceScope:      handle.workspaceScope,
			WorkspaceGeneration: handle.workspaceGen,
			Phase:               EdgeStreamPhaseFailed,
			AccumulatedChars:    handle.accumulated,
			Done:                true,
			EngineKind:          backend,
			Provider:            string(backend),
			ModelID:             modelID,
			FallbackUsed:        isFallbackEdgeBackend(backend),
			LatencyMs:           time.Since(start).Milliseconds(),
			ErrorCode:           code,
			ErrorMessage:        msg,
		})
		return
	}

	backend := ans.Backend
	if backend == "" {
		backend = resolveEdgeBackend(handle.lastBackend)
	}
	modelID := resolveEdgeModelID(handle.lastModel, backend)
	fallbackUsed := isFallbackEdgeBackend(backend)

	if handle.accumulated == 0 {
		if clean := sanitizeEdgeStreamDelta(ans.Answer); clean != "" {
			for _, chunk := range splitUTF8Chunks(clean, maxEdgeStreamDeltaBytes) {
				handle.accumulated += utf8.RuneCountInString(chunk)
				if !s.emitEdgeStreamEvent(handle, EdgeStreamEvent{
					StreamID:            handle.id,
					WorkspaceScope:      handle.workspaceScope,
					WorkspaceGeneration: handle.workspaceGen,
					Phase:               EdgeStreamPhaseDelta,
					Delta:               chunk,
					AccumulatedChars:    handle.accumulated,
					Done:                false,
					EngineKind:          backend,
					Provider:            string(backend),
					ModelID:             modelID,
					FallbackUsed:        fallbackUsed,
				}) {
					return
				}
			}
		}
	}

	latencyMs := ans.LatencyMs
	if latencyMs <= 0 {
		latencyMs = time.Since(start).Milliseconds()
	}
	s.emitEdgeStreamEvent(handle, EdgeStreamEvent{
		StreamID:            handle.id,
		WorkspaceScope:      handle.workspaceScope,
		WorkspaceGeneration: handle.workspaceGen,
		Phase:               EdgeStreamPhaseCompleted,
		AccumulatedChars:    handle.accumulated,
		Done:                true,
		EngineKind:          backend,
		Provider:            string(backend),
		ModelID:             modelID,
		FallbackUsed:        fallbackUsed,
		Grounded:            ans.Grounded,
		Citations:           ans.Citations,
		HandoffMarkdown:     ans.HandoffMarkdown,
		LatencyMs:           latencyMs,
	})
}

func (s *AppStore) emitEdgeStreamStopIfUserCanceled(handle *activeEdgeStream, start time.Time) {
	superseded, userCanceled := s.edgeStreamFlags(handle)
	if superseded || !userCanceled {
		return
	}
	backend := resolveEdgeBackend(handle.lastBackend)
	modelID := resolveEdgeModelID(handle.lastModel, backend)
	s.emitEdgeStreamEvent(handle, EdgeStreamEvent{
		StreamID:            handle.id,
		WorkspaceScope:      handle.workspaceScope,
		WorkspaceGeneration: handle.workspaceGen,
		Phase:               EdgeStreamPhaseCanceled,
		AccumulatedChars:    handle.accumulated,
		Done:                true,
		EngineKind:          backend,
		Provider:            string(backend),
		ModelID:             modelID,
		FallbackUsed:        isFallbackEdgeBackend(backend),
		LatencyMs:           time.Since(start).Milliseconds(),
	})
}

func (s *AppStore) isEdgeStreamActive(handle *activeEdgeStream) bool {
	s.edgeStreamMu.Lock()
	active := !s.edgeStreamClosed && s.activeEdgeStream == handle && !handle.superseded && !handle.userCanceled && !handle.terminated
	s.edgeStreamMu.Unlock()
	return active
}

func (s *AppStore) edgeStreamFlags(handle *activeEdgeStream) (superseded bool, userCanceled bool) {
	s.edgeStreamMu.Lock()
	superseded = s.edgeStreamClosed || handle.superseded
	userCanceled = handle.userCanceled
	s.edgeStreamMu.Unlock()
	return superseded, userCanceled
}

func (s *AppStore) clearEdgeStreamHandle(handle *activeEdgeStream) {
	s.edgeStreamMu.Lock()
	handle.terminated = true
	if s.activeEdgeStream == handle {
		s.activeEdgeStream = nil
	}
	s.edgeStreamMu.Unlock()
}

// emitEdgeStreamEvent serializes event delivery under edgeEmitMu -> edgeStreamMu
// so superseded streams can never emit after supersession and seq is strictly monotonic.
func (s *AppStore) emitEdgeStreamEvent(handle *activeEdgeStream, ev EdgeStreamEvent) bool {
	s.edgeEmitMu.Lock()
	defer s.edgeEmitMu.Unlock()

	s.edgeStreamMu.Lock()
	if s.edgeStreamClosed || handle.superseded || handle.terminated || s.edgeFenceGen.Load() != handle.fence {
		s.edgeStreamMu.Unlock()
		return false
	}
	if ev.Phase == EdgeStreamPhaseDelta {
		if s.activeEdgeStream != handle || handle.userCanceled {
			s.edgeStreamMu.Unlock()
			return false
		}
	} else {
		if handle.userCanceled && ev.Phase != EdgeStreamPhaseCanceled {
			ev.Phase = EdgeStreamPhaseCanceled
			ev.ErrorCode = ""
			ev.ErrorMessage = ""
			ev.Citations = nil
			ev.HandoffMarkdown = ""
		}
		handle.terminated = true
		if s.activeEdgeStream == handle {
			s.activeEdgeStream = nil
		}
	}
	handle.seq++
	ev.Seq = handle.seq
	cb := s.onEdgeStreamEvent
	s.edgeStreamMu.Unlock()

	if cb != nil {
		cb(ev)
	}
	return true
}

func resolveEdgeBackend(b edgemodel.BackendKind) edgemodel.BackendKind {
	if b == "" {
		return edgemodel.BackendBuiltin
	}
	return b
}

func isFallbackEdgeBackend(b edgemodel.BackendKind) bool {
	return b == "" || b == edgemodel.BackendBuiltin
}

func resolveEdgeModelID(model string, backend edgemodel.BackendKind) string {
	if trimmed := strings.TrimSpace(model); trimmed != "" {
		return trimmed
	}
	if isFallbackEdgeBackend(backend) {
		return edgeStreamBuiltinModelTag
	}
	return string(edgemodel.ModelEdgeChat15B)
}

func classifyEdgeStreamError(err error) (string, string) {
	switch {
	case errors.Is(err, edgemodel.ErrBridgeSSELineTooLarge):
		return "EDGE_SSE_LINE_TOO_LARGE", "Local model stream line exceeded the 256 KiB safety limit."
	case errors.Is(err, edgemodel.ErrBridgeSSEResponseTooLarge):
		return "EDGE_SSE_RESPONSE_TOO_LARGE", "Local model stream exceeded the 8 MiB response safety limit."
	case errors.Is(err, edgemodel.ErrBridgeSSEIncomplete):
		return "EDGE_SSE_INCOMPLETE", "Local model stream ended unexpectedly before completion."
	case errors.Is(err, edgemodel.ErrBridgeStreamAborted):
		return "EDGE_STREAM_ABORTED", sanitizeEdgeStreamErrorMessage(err.Error())
	case errors.Is(err, edgemodel.ErrBridgeStreamIdleTimeout), errors.Is(err, context.DeadlineExceeded):
		return "EDGE_STREAM_TIMEOUT", "Local model stream timed out while waiting for tokens."
	case errors.Is(err, edgemodel.ErrBridgeEmptyCompletion):
		return "EDGE_EMPTY_COMPLETION", "Local model returned an empty response."
	case errors.Is(err, edgemodel.ErrBridgeUnauthorized):
		return "EDGE_BRIDGE_UNAUTHORIZED", "Local model bridge rejected authentication."
	case errors.Is(err, edgemodel.ErrBridgeUnavailable):
		return "EDGE_BRIDGE_UNAVAILABLE", "Local model bridge is temporarily unavailable."
	case errors.Is(err, edgemodel.ErrBridgeNotLoopback):
		return "EDGE_BRIDGE_NOT_LOOPBACK", "Local model bridge URL must target loopback only."
	default:
		return "EDGE_STREAM_FAILED", sanitizeEdgeStreamErrorMessage(err.Error())
	}
}

func sanitizeEdgeStreamDelta(raw string) string {
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); {
		r, size := utf8.DecodeRuneInString(raw[i:])
		if r == utf8.RuneError && size == 1 {
			i++
			continue
		}
		i += size
		if isUnsafeStreamRune(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func isUnsafeStreamRune(r rune) bool {
	if r == '\n' || r == '\r' || r == '\t' {
		return false
	}
	if r < 0x20 || (r >= 0x7f && r <= 0x9f) || r == '\uFEFF' {
		return true
	}
	if r == '\u200E' || r == '\u200F' || r == '\u061C' ||
		(r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) {
		return true
	}
	return false
}

func splitUTF8Chunks(s string, maxBytes int) []string {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return []string{s}
	}
	var chunks []string
	for len(s) > 0 {
		if len(s) <= maxBytes {
			chunks = append(chunks, s)
			break
		}
		cut := maxBytes
		for cut > 0 && !utf8.RuneStart(s[cut]) {
			cut--
		}
		if cut == 0 {
			_, cut = utf8.DecodeRuneInString(s)
		}
		chunks = append(chunks, s[:cut])
		s = s[cut:]
	}
	return chunks
}

func sanitizeEdgeStreamErrorMessage(raw string) string {
	cleaned := strings.NewReplacer("\r", " ", "\n", " ", "\t", " ").Replace(raw)
	cleaned = sanitizeEdgeStreamDelta(cleaned)
	cleaned = bearerSecretRE.ReplaceAllString(cleaned, "Bearer [REDACTED]")
	cleaned = authHeaderRE.ReplaceAllString(cleaned, "Authorization: [REDACTED]")
	cleaned = skTokenRE.ReplaceAllString(cleaned, "[REDACTED]")
	cleaned = kvSecretRE.ReplaceAllString(cleaned, "$1$2[REDACTED]")
	cleaned = urlUserInfoSecret.ReplaceAllString(cleaned, "://[REDACTED]@")
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		return "Local model streaming failed."
	}
	runes := []rune(cleaned)
	if len(runes) > maxEdgeStreamErrorRunes {
		return string(runes[:maxEdgeStreamErrorRunes]) + "..."
	}
	return cleaned
}
