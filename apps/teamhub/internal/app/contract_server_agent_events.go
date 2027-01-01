package app

import (
	"container/list"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/klauspost/compress/gzhttp"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

const (
	agentEventStreamDefaultTimeoutSeconds   = 60
	agentEventStreamMinTimeoutSeconds       = 1
	agentEventStreamMaxTimeoutSeconds       = 300
	agentEventStreamDefaultMaxEvents        = 100
	agentEventStreamMinMaxEvents            = 1
	agentEventStreamMaxMaxEvents            = 500
	agentEventStreamDefaultHeartbeatSeconds = 15
	agentEventStreamMinHeartbeatSeconds     = 1
	agentEventStreamMaxHeartbeatSeconds     = 60
	agentEventStreamMaxExcerptRunes         = 240
	agentEventStreamMaxStatusRunes          = 64
	agentEventStreamMaxRoomBatchSize        = 100
	agentEventStreamMaxTypeFilters          = 16
	agentEventStreamMaxGapSpan              = 2048
	agentEventStreamGapTTL                  = 30 * time.Second
	agentEventStreamWriteCutoff             = 10 * time.Millisecond
	agentEventStreamMaxRevokedRooms         = 256
	agentEventStreamRetryBase               = 100 * time.Millisecond
	agentEventStreamRetryMax                = 2 * time.Second
)

const (
	agentEventTypeMessageCreated      = "message.created"
	agentEventTypeRunUpdated          = "run.updated"
	agentEventTypeConfirmationUpdated = "confirmation.updated"
	agentEventTypeWorkItemUpdated     = "work_item.updated"
	agentEventTypeRoomUpdated         = "room.updated"
	agentEventTypeHeartbeat           = "heartbeat"
)

var allowlistedAgentEventStreamTypes = map[string]bool{
	agentEventTypeMessageCreated:      true,
	agentEventTypeRunUpdated:          true,
	agentEventTypeConfirmationUpdated: true,
	agentEventTypeWorkItemUpdated:     true,
	agentEventTypeRoomUpdated:         true,
}

type agentEventStreamReader interface {
	IsAgentAuthorizedEventRoom(ctx context.Context, tenantID, agentActorID, roomID string) (bool, error)
	AgentRoomEventBaselines(ctx context.Context, tenantID, agentActorID string, roomIDs []string) (map[string]collaboration.AgentRoomEventBaseline, error)
	AgentAuthorizedRoomEventWatermarks(ctx context.Context, tenantID, agentActorID string) (map[string]collaboration.AgentRoomEventBaseline, error)
	ReadAgentRoomEventsThrough(ctx context.Context, scope collaboration.AgentRoomEventScope, roomID string, afterSeq, throughSeq int64, limit int32) ([]collaboration.AgentStreamRoomEvent, error)
}

var _ agentEventStreamReader = (*collaboration.Service)(nil)

type agentEventStreamItem struct {
	Seq        int64  `json:"seq"`
	Type       string `json:"type"`
	OccurredAt string `json:"occurred_at"`
	RoomID     string `json:"room_id,omitempty"`
	ActorID    string `json:"actor_id,omitempty"`
	ResourceID string `json:"resource_id,omitempty"`
	Status     string `json:"status,omitempty"`
	Excerpt    string `json:"excerpt,omitempty"`
}

func (a *App) eventStreamReader() agentEventStreamReader {
	if a.agentEventStreamReader != nil {
		return a.agentEventStreamReader
	}
	if a.collaboration != nil {
		return a.collaboration
	}
	return nil
}

func marshalAgentEventLine(item agentEventStreamItem) ([]byte, error) {
	encoded, err := json.Marshal(item)
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

func agentEventStreamWorkExpired(streamCtx context.Context, streamWorkDeadline, now time.Time) bool {
	return streamCtx.Err() != nil || !now.Before(streamWorkDeadline)
}

var agentEventStreamHeaderKeys = [...]string{
	http.CanonicalHeaderKey(gzhttp.HeaderNoCompression),
	"Content-Type",
	"Cache-Control",
	"X-Accel-Buffering",
	"X-Content-Type-Options",
}

func snapshotAgentEventStreamHeaders(h http.Header) map[string][]string {
	prev := make(map[string][]string, len(agentEventStreamHeaderKeys))
	for _, key := range agentEventStreamHeaderKeys {
		if vals, ok := h[key]; ok {
			prev[key] = slices.Clone(vals)
		}
	}
	return prev
}

func restoreAgentEventStreamHeaders(h http.Header, prev map[string][]string) {
	for _, key := range agentEventStreamHeaderKeys {
		if vals, ok := prev[key]; ok {
			h[key] = vals
			continue
		}
		h.Del(key)
	}
}

func (a *App) streamAgentEvents(c *gin.Context) {
	params := contractParams[teamhubagentapi.StreamAgentEventsParams](c)

	// Start the single streamDeadline budget BEFORE entry credential
	// authorization so DB pool contention during agentauth is bounded by
	// timeout_seconds. Out-of-range timeout_seconds falls back to the default
	// here and is still rejected with 400 after authentication.
	timeoutDur := time.Duration(agentEventStreamDefaultTimeoutSeconds) * time.Second
	if params.TimeoutSeconds != nil &&
		*params.TimeoutSeconds >= agentEventStreamMinTimeoutSeconds &&
		*params.TimeoutSeconds <= agentEventStreamMaxTimeoutSeconds {
		timeoutDur = time.Duration(*params.TimeoutSeconds) * time.Second
	}
	if a.agentEventStreamTimeoutOverride > 0 {
		timeoutDur = a.agentEventStreamTimeoutOverride
	}

	// Reserve a small tail margin before streamDeadline so streamCtx expires
	// slightly before the socket hard deadline, allowing net/http to flush the
	// chunked EOF trailer strictly within streamDeadline without ever extending
	// the socket write deadline past streamDeadline.
	writeCutoff := min(agentEventStreamWriteCutoff, timeoutDur/5)
	streamDeadline := time.Now().Add(timeoutDur)
	streamWorkDeadline := streamDeadline.Add(-writeCutoff)
	reqCtx := c.Request.Context()
	baseStreamCtx, cancelBaseStream := a.streamContext(reqCtx)
	defer cancelBaseStream()
	streamCtx, cancelStream := context.WithDeadline(baseStreamCtx, streamWorkDeadline)
	defer cancelStream()
	// Check the monotonic streamWorkDeadline synchronously alongside
	// streamCtx.Err() and StopStreams so scheduler lag in context.WithDeadline
	// or context.AfterFunc goroutines can never commit HTTP 200 or write a
	// subsequent frame past streamWorkDeadline.
	streamWorkExpired := func() bool {
		return reqCtx.Err() != nil ||
			(a.streamsDone != nil && a.streamsDone.Err() != nil) ||
			baseStreamCtx.Err() != nil ||
			agentEventStreamWorkExpired(streamCtx, streamWorkDeadline, time.Now())
	}

	if reqCtx.Err() != nil {
		return
	}
	auth, ok := a.authorizeCliFacadeActionWithContext(streamCtx, c, "events_stream")
	if !ok {
		return
	}

	var requestedRoomID string
	if params.RoomId != nil {
		requestedRoomID = strings.TrimSpace(*params.RoomId)
		if !cliOperationIDPattern.MatchString(requestedRoomID) {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "room_id must be a valid identifier")
			return
		}
	}

	allowedTypes, err := parseAgentEventTypesFilter(params.Types)
	if err != nil {
		a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, err.Error())
		return
	}

	if params.TimeoutSeconds != nil {
		timeoutSeconds := *params.TimeoutSeconds
		if timeoutSeconds < agentEventStreamMinTimeoutSeconds || timeoutSeconds > agentEventStreamMaxTimeoutSeconds {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "timeout_seconds must be between 1 and 300")
			return
		}
	}

	maxEvents := agentEventStreamDefaultMaxEvents
	if params.MaxEvents != nil {
		maxEvents = *params.MaxEvents
		if maxEvents < agentEventStreamMinMaxEvents || maxEvents > agentEventStreamMaxMaxEvents {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "max_events must be between 1 and 500")
			return
		}
	}

	heartbeatSeconds := agentEventStreamDefaultHeartbeatSeconds
	if params.HeartbeatSeconds != nil {
		heartbeatSeconds = *params.HeartbeatSeconds
		if heartbeatSeconds < agentEventStreamMinHeartbeatSeconds || heartbeatSeconds > agentEventStreamMaxHeartbeatSeconds {
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "heartbeat_seconds must be between 1 and 60")
			return
		}
	}

	tenantID := strings.TrimSpace(auth.TenantID)
	agentActorID := strings.TrimSpace(auth.AgentActorID)
	if auth.Principal == nil || tenantID == "" || agentActorID == "" {
		a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Agent identity is not bound to a Tenant")
		return
	}

	reader := a.eventStreamReader()
	if a.broker == nil || reader == nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream service is temporarily unavailable")
		return
	}

	// Task contexts are strictly confined to their own active Room and never
	// receive unscoped tenant-wide events.
	filterRoomID := requestedRoomID
	if auth.ParticipantTaskID != "" {
		ctxRoomID := strings.TrimSpace(auth.RoomID)
		if ctxRoomID == "" {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Task context has no bound Room for event streaming")
			return
		}
		if filterRoomID != "" && filterRoomID != ctxRoomID {
			a.writeAgentAPIError(c, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "Task context may stream events only for its bound Room")
			return
		}
		filterRoomID = ctxRoomID
	}

	// Only return silently when the HTTP client itself canceled the request;
	// server shutdown (StopStreams) or timeout before HTTP 200 headers are
	// committed MUST return HTTP 503 rather than an empty HTTP 200.
	if reqCtx.Err() != nil {
		return
	}
	if streamWorkExpired() {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
		return
	}

	heartbeatDur := time.Duration(heartbeatSeconds) * time.Second
	if a.agentEventStreamHeartbeatOverride > 0 {
		heartbeatDur = a.agentEventStreamHeartbeatOverride
	}

	// Subscribe to this Tenant's sharded broker topic BEFORE reading initial
	// DB-authoritative room baselines so commits racing with stream open are
	// either already included in the baseline snapshot or delivered as wakes.
	subscription := a.broker.Subscribe(realtime.HumanEventsTenantTopic(tenantID))
	defer subscription.Close()

	tracker := newAgentRoomStateTracker()
	if filterRoomID != "" {
		baselines, wmErr := reader.AgentRoomEventBaselines(streamCtx, tenantID, agentActorID, []string{filterRoomID})
		if wmErr != nil {
			if reqCtx.Err() != nil {
				return
			}
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization failed")
			return
		}
		baseline, authorized := baselines[filterRoomID]
		if !authorized {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found or is not accessible to this Agent")
			return
		}
		tracker.seedInitial(filterRoomID, baseline)
	} else {
		baselines, wmErr := reader.AgentAuthorizedRoomEventWatermarks(streamCtx, tenantID, agentActorID)
		if wmErr != nil {
			if reqCtx.Err() != nil {
				return
			}
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization failed")
			return
		}
		for roomID, baseline := range baselines {
			tracker.seedInitial(roomID, baseline)
		}
	}

	initLine, marshalErr := marshalAgentEventLine(agentEventStreamItem{
		Seq:        0,
		Type:       agentEventTypeHeartbeat,
		OccurredAt: time.Now().UTC().Format(time.RFC3339),
	})
	if marshalErr != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization failed")
		return
	}

	writer, canStream := a.newSSEWriter(c)
	if !canStream {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Streaming response writer is unavailable")
		return
	}

	// Single atomic gate BEFORE committing HTTP 200 headers: require streamCtx
	// (deadline = streamDeadline - writeCutoff) and the synchronous wall clock
	// to be before streamWorkDeadline AND the first write slot to be prepared
	// within streamDeadline. Re-check cancellation and streamWorkDeadline AFTER
	// prepareWriteUntil (which calls SetWriteDeadline) AND again right after
	// response header preparation immediately before committing HTTP 200, so a
	// concurrent StopStreams or streamWorkDeadline expiry during SetWriteDeadline
	// or header preparation returns HTTP 503 cleanly instead of HTTP 200 even if
	// context.WithDeadline's async timer goroutine has not yet fired.
	if reqCtx.Err() != nil {
		writer.detach()
		return
	}
	if streamWorkExpired() || !writer.prepareWriteUntil(streamDeadline) {
		if reqCtx.Err() != nil {
			writer.detach()
			return
		}
		writer.detachForError()
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
		return
	}
	if reqCtx.Err() != nil {
		writer.detach()
		return
	}
	if streamWorkExpired() {
		if reqCtx.Err() != nil {
			writer.detach()
			return
		}
		writer.detachForError()
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
		return
	}

	// Bypass gzhttp compression buffering and stage streaming response headers
	// before the final pre-commit deadline check so expiry during header prep
	// restores headers and returns HTTP 503 instead of committing HTTP 200.
	priorHeaders := snapshotAgentEventStreamHeaders(c.Writer.Header())
	sendAsStored(c)
	c.Header("Content-Type", "application/x-ndjson")
	c.Header("Cache-Control", "no-store")
	c.Header("X-Accel-Buffering", "no")
	c.Header("X-Content-Type-Options", "nosniff")
	if reqCtx.Err() != nil {
		restoreAgentEventStreamHeaders(c.Writer.Header(), priorHeaders)
		writer.detach()
		return
	}
	if streamWorkExpired() {
		restoreAgentEventStreamHeaders(c.Writer.Header(), priorHeaders)
		if reqCtx.Err() != nil {
			writer.detach()
			return
		}
		writer.detachForError()
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
		return
	}
	defer writer.Close()

	c.Status(http.StatusOK)
	if !writer.writePreparedLine(initLine) {
		return
	}

	writeItem := func(item agentEventStreamItem) bool {
		if streamWorkExpired() {
			return false
		}
		encoded, err := marshalAgentEventLine(item)
		if err != nil {
			return false
		}
		if streamWorkExpired() || !writer.prepareWriteUntil(streamDeadline) {
			return false
		}
		if streamWorkExpired() {
			writer.finishWrite()
			return false
		}
		return writer.writePreparedLine(encoded)
	}

	heartbeat := time.NewTimer(heartbeatDur)
	defer heartbeat.Stop()

	flushHeartbeatIfDue := func() bool {
		select {
		case <-heartbeat.C:
			if streamWorkExpired() {
				return false
			}
			if !writeItem(agentEventStreamItem{
				Seq:        0,
				Type:       agentEventTypeHeartbeat,
				OccurredAt: time.Now().UTC().Format(time.RFC3339),
			}) {
				return false
			}
			heartbeat.Reset(heartbeatDur)
		default:
		}
		return true
	}

	scope := collaboration.AgentRoomEventScope{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		SponsorActorID: strings.TrimSpace(auth.SponsorActorID),
		AlterEgoTaskID: strings.TrimSpace(auth.ParticipantTaskID),
	}

	var (
		seq              int64
		emitted          int
		pendingReconcile bool
		retryTimer       *time.Timer
		retryCh          <-chan time.Time
		retryDelay       = agentEventStreamRetryBase
	)
	defer func() {
		if retryTimer != nil {
			retryTimer.Stop()
		}
	}()

	hasPendingRetry := func() bool {
		return pendingReconcile || tracker.hasPendingRetries()
	}

	stopRetryTimer := func() {
		if retryTimer != nil {
			retryTimer.Stop()
		}
		retryCh = nil
		retryDelay = agentEventStreamRetryBase
	}

	armRetryTimer := func(escalate bool) {
		if !hasPendingRetry() || streamWorkExpired() {
			stopRetryTimer()
			return
		}
		if retryCh != nil {
			return
		}
		delay := retryDelay
		if escalate {
			retryDelay = min(retryDelay*2, agentEventStreamRetryMax)
		}
		if retryTimer == nil {
			retryTimer = time.NewTimer(delay)
		} else {
			retryTimer.Reset(delay)
		}
		retryCh = retryTimer.C
	}

	emitEvent := func(item agentEventStreamItem) (cont bool) {
		if !allowedTypes[item.Type] {
			return true
		}
		seq++
		item.Seq = seq
		if item.OccurredAt == "" {
			item.OccurredAt = time.Now().UTC().Format(time.RFC3339)
		}
		if !writeItem(item) {
			return false
		}
		emitted++
		return emitted < maxEvents
	}

	syncRoomRange := func(roomID string, state *agentRoomCursor, afterSeq, throughSeq int64, recordTarget bool) (cont bool, transientErr bool) {
		if afterSeq < 0 {
			afterSeq = 0
		}
		if throughSeq <= afterSeq {
			tracker.clearPendingTargetIfReached(roomID, state, throughSeq)
			return true, false
		}
		scanCursor := afterSeq
		for scanCursor < throughSeq {
			if streamWorkExpired() || emitted >= maxEvents {
				return false, false
			}
			if !flushHeartbeatIfDue() {
				return false, false
			}
			rows, readErr := reader.ReadAgentRoomEventsThrough(
				streamCtx,
				scope,
				roomID,
				scanCursor,
				throughSeq,
				agentEventStreamMaxRoomBatchSize,
			)
			if readErr != nil {
				if streamWorkExpired() {
					return false, false
				}
				tracker.setPendingTarget(roomID, state, throughSeq)
				return true, true
			}
			if streamWorkExpired() {
				return false, false
			}
			now := time.Now().UTC()
			if len(rows) == 0 {
				if recordTarget {
					tracker.recordTargetSeen(roomID, state, throughSeq, now)
				}
				tracker.clearPendingTargetIfReached(roomID, state, throughSeq)
				return true, false
			}
			progressed := false
			for _, row := range rows {
				if streamWorkExpired() {
					return false, false
				}
				if row.RoomSeq > scanCursor {
					scanCursor = row.RoomSeq
					progressed = true
				}
				if row.TenantID != tenantID || row.RoomID != roomID {
					continue
				}
				if state.hasDelivered(row.RoomSeq) {
					continue
				}
				item, projected := projectAgentStreamRoomEvent(row, now)
				if projected && allowedTypes[item.Type] {
					if !emitEvent(item) {
						return false, false
					}
				}
				tracker.markDelivered(roomID, state, row.RoomSeq, now)
			}
			if len(rows) < agentEventStreamMaxRoomBatchSize || !progressed {
				if recordTarget {
					tracker.recordTargetSeen(roomID, state, throughSeq, now)
				}
				tracker.clearPendingTargetIfReached(roomID, state, throughSeq)
				return true, false
			}
		}
		if recordTarget {
			tracker.recordTargetSeen(roomID, state, throughSeq, time.Now().UTC())
		}
		tracker.clearPendingTargetIfReached(roomID, state, throughSeq)
		return true, false
	}

	syncRoomWithBaseline := func(
		roomID string,
		baseline collaboration.AgentRoomEventBaseline,
		wakes []int64,
		forwardHint int64,
		fullReconcile bool,
	) bool {
		if streamWorkExpired() {
			return false
		}
		if filterRoomID != "" && roomID != filterRoomID {
			return true
		}
		now := time.Now().UTC()
		state := tracker.applyBaseline(roomID, baseline, now)

		target := max(state.highestSeen, baseline.Watermark)
		if len(wakes) > 0 && wakes[len(wakes)-1] > target {
			target = wakes[len(wakes)-1]
		}
		if forwardHint > target {
			target = forwardHint
		}
		if state.pendingTarget > target {
			target = state.pendingTarget
		}

		if fullReconcile || state.pendingTarget > state.contiguous {
			if target <= state.contiguous {
				tracker.clearPendingTargetIfReached(roomID, state, state.contiguous)
				return true
			}
			cont, _ := syncRoomRange(roomID, state, state.contiguous, target, true)
			return cont
		}

		backfillRanges := coalescePendingBackfillRanges(state, wakes)
		for _, rg := range backfillRanges {
			if rg.hi <= state.contiguous {
				continue
			}
			lo := rg.lo
			if state.contiguous < math.MaxInt64 && lo <= state.contiguous {
				lo = state.contiguous + 1
			}
			if lo > rg.hi {
				continue
			}
			cont, transientErr := syncRoomRange(roomID, state, lo-1, rg.hi, false)
			if !cont {
				return false
			}
			if transientErr {
				// Preserve both the failed backfill and any forward target for
				// retryPending; do not proceed to a forward scan that would
				// clear pendingTarget above rg.hi.
				tracker.setPendingTarget(roomID, state, max(target, rg.hi))
				return true
			}
		}
		if target > state.highestSeen {
			cont, _ := syncRoomRange(roomID, state, state.highestSeen, target, true)
			if !cont {
				return false
			}
		}
		return true
	}

	runReconcile := func(roomWakes map[string][]int64, roomForwardHints map[string]int64) bool {
		if streamWorkExpired() {
			return false
		}
		now := time.Now().UTC()
		var (
			reconcileBaselines map[string]collaboration.AgentRoomEventBaseline
			wmErr              error
		)
		if filterRoomID != "" {
			reconcileBaselines, wmErr = reader.AgentRoomEventBaselines(streamCtx, tenantID, agentActorID, []string{filterRoomID})
			if wmErr == nil {
				if _, ok := reconcileBaselines[filterRoomID]; !ok {
					tracker.markRevoked(filterRoomID, now)
				}
			}
		} else {
			reconcileBaselines, wmErr = reader.AgentAuthorizedRoomEventWatermarks(streamCtx, tenantID, agentActorID)
			if wmErr == nil {
				var toRevoke []string
				for roomID, st := range tracker.rooms {
					if streamWorkExpired() {
						return false
					}
					if !st.revoked {
						if _, ok := reconcileBaselines[roomID]; !ok {
							toRevoke = append(toRevoke, roomID)
						}
					}
				}
				slices.Sort(toRevoke)
				for _, roomID := range toRevoke {
					if streamWorkExpired() {
						return false
					}
					tracker.markRevoked(roomID, now)
				}
			}
		}
		if wmErr != nil {
			if streamWorkExpired() {
				return false
			}
			pendingReconcile = true
			return true
		}
		pendingReconcile = false

		roomIDs := make([]string, 0, len(reconcileBaselines))
		for roomID := range reconcileBaselines {
			roomIDs = append(roomIDs, roomID)
		}
		slices.Sort(roomIDs)
		for _, roomID := range roomIDs {
			wakes := roomWakes[roomID]
			if len(wakes) > 1 {
				slices.Sort(wakes)
				wakes = slices.Compact(wakes)
			}
			if !syncRoomWithBaseline(roomID, reconcileBaselines[roomID], wakes, roomForwardHints[roomID], true) {
				return false
			}
		}
		return true
	}

	retryPending := func() bool {
		if streamWorkExpired() {
			return false
		}
		if pendingReconcile {
			return runReconcile(nil, nil)
		}
		pendingRooms := tracker.pendingRetryRoomIDs()
		if len(pendingRooms) == 0 {
			return true
		}
		baselines, wmErr := reader.AgentRoomEventBaselines(streamCtx, tenantID, agentActorID, pendingRooms)
		if wmErr != nil {
			return !streamWorkExpired()
		}
		now := time.Now().UTC()
		for _, roomID := range pendingRooms {
			baseline, authorized := baselines[roomID]
			if !authorized {
				tracker.markRevoked(roomID, now)
				continue
			}
			if !syncRoomWithBaseline(roomID, baseline, nil, 0, false) {
				return false
			}
		}
		return true
	}

	handleBurst := func(wakes []realtime.Event) bool {
		roomWakes := make(map[string][]int64)
		roomForwardHints := make(map[string]int64)
		var invalidations []realtime.Invalidation
		reconcile := false

		for _, wake := range wakes {
			if wake.Kind == realtime.ReconcileKind {
				reconcile = true
				continue
			}
			if roomID, ok := strings.CutPrefix(wake.Topic, "room:"); ok && wake.Kind == "room.event" && wake.Sequence > 0 {
				if wake.TenantID != "" && wake.TenantID != tenantID {
					continue
				}
				if filterRoomID != "" && roomID != filterRoomID {
					continue
				}
				roomWakes[roomID] = append(roomWakes[roomID], wake.Sequence)
				continue
			}
			if hint, ok := realtime.InvalidationFromEvent(wake); ok {
				if hint.TenantID != tenantID {
					continue
				}
				if hint.Resource == realtime.InvalidateRoom && hint.RoomSeq > 0 {
					roomID := strings.TrimSpace(hint.ID)
					if roomID == "" || (filterRoomID != "" && roomID != filterRoomID) {
						continue
					}
					if hint.RoomSeq > roomForwardHints[roomID] {
						roomForwardHints[roomID] = hint.RoomSeq
					}
					continue
				}
				invalidations = append(invalidations, hint)
			}
		}

		if reconcile {
			if !runReconcile(roomWakes, roomForwardHints) {
				return false
			}
		} else if len(roomWakes) > 0 || len(roomForwardHints) > 0 {
			now := time.Now().UTC()
			candidateSet := make(map[string]struct{}, len(roomWakes)+len(roomForwardHints))
			for roomID := range roomWakes {
				candidateSet[roomID] = struct{}{}
			}
			for roomID := range roomForwardHints {
				candidateSet[roomID] = struct{}{}
			}
			var roomsToQuery []string
			for roomID := range candidateSet {
				rw := roomWakes[roomID]
				if len(rw) > 1 {
					slices.Sort(rw)
					rw = slices.Compact(rw)
					roomWakes[roomID] = rw
				}
				fh := roomForwardHints[roomID]
				state, tracked := tracker.rooms[roomID]
				if !tracked || state.revoked {
					// Never initialize an unseen or revoked Room from a bare
					// invalidate.room hint (such as room_pin carrying an old
					// RoomSeq); require a real room.event wake or reconcile.
					if len(rw) == 0 {
						continue
					}
					roomsToQuery = append(roomsToQuery, roomID)
					continue
				}
				tracker.compactRoom(roomID, state, now)
				backfills := coalescePendingBackfillRanges(state, rw)
				maxTarget := state.highestSeen
				if len(rw) > 0 && rw[len(rw)-1] > maxTarget {
					maxTarget = rw[len(rw)-1]
				}
				if fh > maxTarget {
					maxTarget = fh
				}
				if len(backfills) > 0 || maxTarget > state.highestSeen || state.pendingTarget > state.contiguous {
					roomsToQuery = append(roomsToQuery, roomID)
				}
			}
			slices.Sort(roomsToQuery)

			if len(roomsToQuery) > 0 {
				if streamWorkExpired() {
					return false
				}
				burstBaselines, wmErr := reader.AgentRoomEventBaselines(streamCtx, tenantID, agentActorID, roomsToQuery)
				if wmErr != nil {
					if streamWorkExpired() {
						return false
					}
					for _, roomID := range roomsToQuery {
						state, tracked := tracker.rooms[roomID]
						if !tracked || state.revoked {
							pendingReconcile = true
							continue
						}
						target := state.highestSeen
						if rw := roomWakes[roomID]; len(rw) > 0 && rw[len(rw)-1] > target {
							target = rw[len(rw)-1]
						}
						if fh := roomForwardHints[roomID]; fh > target {
							target = fh
						}
						tracker.setPendingTarget(roomID, state, target)
					}
				} else {
					for _, roomID := range roomsToQuery {
						baseline, authorized := burstBaselines[roomID]
						if !authorized {
							tracker.markRevoked(roomID, now)
							continue
						}
						if !syncRoomWithBaseline(roomID, baseline, roomWakes[roomID], roomForwardHints[roomID], false) {
							return false
						}
					}
				}
			}
		}

		for _, hint := range invalidations {
			if streamWorkExpired() {
				return false
			}
			switch hint.Resource {
			case realtime.InvalidateRoomRunStatus:
				roomID := strings.TrimSpace(hint.ID)
				if roomID == "" || (filterRoomID != "" && roomID != filterRoomID) || !allowedTypes[agentEventTypeRunUpdated] {
					continue
				}
				authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, roomID)
				if authErr != nil {
					if streamWorkExpired() {
						return false
					}
					continue
				}
				if !authorized {
					continue
				}
				if !emitEvent(agentEventStreamItem{
					Type:       agentEventTypeRunUpdated,
					OccurredAt: time.Now().UTC().Format(time.RFC3339),
					RoomID:     roomID,
					ResourceID: roomID,
					Status:     "updated",
				}) {
					return false
				}

			case realtime.InvalidateRoom:
				roomID := strings.TrimSpace(hint.ID)
				if roomID == "" || (filterRoomID != "" && roomID != filterRoomID) {
					continue
				}
				if !allowedTypes[agentEventTypeRoomUpdated] {
					continue
				}
				authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, roomID)
				if authErr != nil {
					if streamWorkExpired() {
						return false
					}
					continue
				}
				if !authorized {
					continue
				}
				if !emitEvent(agentEventStreamItem{
					Type:       agentEventTypeRoomUpdated,
					OccurredAt: time.Now().UTC().Format(time.RFC3339),
					RoomID:     roomID,
					ResourceID: roomID,
					Status:     "updated",
				}) {
					return false
				}

			case realtime.InvalidateWorkItems:
				// Never broadcast unscoped tenant-wide work item invalidations
				// to a room-filtered stream, General Agent, or Task Context.
				if !canReceiveTenantWorkItemInvalidations(auth, filterRoomID) || !allowedTypes[agentEventTypeWorkItemUpdated] {
					continue
				}
				resourceID := sanitizeEventIdentifier(hint.ID)
				if !emitEvent(agentEventStreamItem{
					Type:       agentEventTypeWorkItemUpdated,
					OccurredAt: time.Now().UTC().Format(time.RFC3339),
					ResourceID: resourceID,
					Status:     "updated",
				}) {
					return false
				}
			}
		}

		if hasPendingRetry() {
			armRetryTimer(false)
		} else {
			stopRetryTimer()
		}
		return true
	}

	for {
		select {
		case <-streamCtx.Done():
			return
		case <-subscription.Done():
			return
		case <-heartbeat.C:
			if streamWorkExpired() {
				return
			}
			if !writeItem(agentEventStreamItem{
				Seq:        0,
				Type:       agentEventTypeHeartbeat,
				OccurredAt: time.Now().UTC().Format(time.RFC3339),
			}) {
				return
			}
			heartbeat.Reset(heartbeatDur)
		case <-retryCh:
			retryCh = nil
			if streamWorkExpired() {
				return
			}
			if !retryPending() {
				return
			}
			if hasPendingRetry() {
				armRetryTimer(true)
			} else {
				stopRetryTimer()
			}
		case wake := <-subscription.Events():
			if streamWorkExpired() {
				return
			}
			if !handleBurst(subscription.Drain(wake)) {
				return
			}
		}
	}
}

type agentRoomSeqRange struct {
	lo int64
	hi int64
}

type agentGapWindow struct {
	lo         int64
	hi         int64
	observedAt time.Time
}

// agentRoomCursor tracks delivered Room Event sequences for one Room using a
// monotonic contiguous watermark, a strictly bounded set of higher sequences
// delivered ahead of uncommitted/rolled-back gaps, and per-gap observation
// windows so older gaps expire independently of newer gaps.
type agentRoomCursor struct {
	contiguous        int64
	highestSeen       int64
	deliveredAbove    map[int64]struct{}
	gapWindows        []agentGapWindow
	membershipEpochID string
	pendingTarget     int64
	revoked           bool
	revokedAt         time.Time
	revokedElem       *list.Element
}

func newAgentRoomCursor(baseline int64, membershipEpochID string) *agentRoomCursor {
	if baseline < 0 {
		baseline = 0
	}
	return &agentRoomCursor{
		contiguous:        baseline,
		highestSeen:       baseline,
		membershipEpochID: membershipEpochID,
	}
}

// agentRoomStateTracker maintains per-room stream cursors with O(1) amortized
// revoked-room eviction (capped at agentEventStreamMaxRevokedRooms) and an O(1)
// pending-retry room index.
type agentRoomStateTracker struct {
	rooms          map[string]*agentRoomCursor
	revokedOrder   *list.List
	revokedCount   int
	pendingRetries map[string]struct{}
}

func newAgentRoomStateTracker() *agentRoomStateTracker {
	return &agentRoomStateTracker{
		rooms:          make(map[string]*agentRoomCursor),
		revokedOrder:   list.New(),
		pendingRetries: make(map[string]struct{}),
	}
}

func (t *agentRoomStateTracker) seedInitial(roomID string, baseline collaboration.AgentRoomEventBaseline) {
	t.rooms[roomID] = newAgentRoomCursor(max(baseline.Watermark, baseline.MembershipFloorSeq), baseline.MembershipEpochID)
}

func (t *agentRoomStateTracker) applyBaseline(
	roomID string,
	baseline collaboration.AgentRoomEventBaseline,
	now time.Time,
) *agentRoomCursor {
	state, tracked := t.rooms[roomID]
	if !tracked {
		state = newAgentRoomCursor(baseline.MembershipFloorSeq, baseline.MembershipEpochID)
		t.rooms[roomID] = state
		return state
	}
	t.compactRoom(roomID, state, now)
	if baseline.MembershipFloorSeq > state.contiguous {
		state.advanceFloor(baseline.MembershipFloorSeq, now)
	}
	if state.revoked {
		if state.revokedElem != nil {
			t.revokedOrder.Remove(state.revokedElem)
			state.revokedElem = nil
			t.revokedCount--
		}
		state.revoked = false
		state.revokedAt = time.Time{}
	}
	if baseline.MembershipEpochID != "" {
		state.membershipEpochID = baseline.MembershipEpochID
	}
	t.syncPendingRetry(roomID, state)
	return state
}

func (t *agentRoomStateTracker) syncPendingRetry(roomID string, state *agentRoomCursor) {
	if state == nil || state.revoked || state.pendingTarget <= state.contiguous {
		if state != nil {
			state.pendingTarget = 0
		}
		delete(t.pendingRetries, roomID)
		return
	}
	t.pendingRetries[roomID] = struct{}{}
}

func (t *agentRoomStateTracker) compactRoom(roomID string, state *agentRoomCursor, now time.Time) {
	if state == nil {
		delete(t.pendingRetries, roomID)
		return
	}
	state.compact(now)
	t.syncPendingRetry(roomID, state)
}

func (t *agentRoomStateTracker) markDelivered(roomID string, state *agentRoomCursor, seq int64, now time.Time) {
	state.markDelivered(seq, now)
	t.syncPendingRetry(roomID, state)
}

func (t *agentRoomStateTracker) recordTargetSeen(roomID string, state *agentRoomCursor, targetSeq int64, now time.Time) {
	state.recordTargetSeen(targetSeq, now)
	t.syncPendingRetry(roomID, state)
}

func (t *agentRoomStateTracker) markRevoked(roomID string, now time.Time) {
	state, ok := t.rooms[roomID]
	if !ok {
		return
	}
	state.pendingTarget = 0
	delete(t.pendingRetries, roomID)
	state.revokedAt = now
	if state.revoked {
		if state.revokedElem != nil {
			t.revokedOrder.MoveToBack(state.revokedElem)
		}
		return
	}
	state.revoked = true
	state.revokedElem = t.revokedOrder.PushBack(roomID)
	t.revokedCount++

	for t.revokedCount > agentEventStreamMaxRevokedRooms {
		front := t.revokedOrder.Front()
		if front == nil {
			break
		}
		evictID, _ := front.Value.(string)
		t.revokedOrder.Remove(front)
		t.revokedCount--
		delete(t.rooms, evictID)
		delete(t.pendingRetries, evictID)
	}
}

func (t *agentRoomStateTracker) setPendingTarget(roomID string, state *agentRoomCursor, targetSeq int64) {
	state.recordPendingTarget(targetSeq)
	t.syncPendingRetry(roomID, state)
}

func (t *agentRoomStateTracker) clearPendingTargetIfReached(roomID string, state *agentRoomCursor, reachedSeq int64) {
	if state.pendingTarget <= reachedSeq {
		state.pendingTarget = 0
	}
	t.syncPendingRetry(roomID, state)
}

func (t *agentRoomStateTracker) hasPendingRetries() bool {
	return len(t.pendingRetries) > 0
}

func (t *agentRoomStateTracker) pendingRetryRoomIDs() []string {
	if len(t.pendingRetries) == 0 {
		return nil
	}
	out := make([]string, 0, len(t.pendingRetries))
	for roomID := range t.pendingRetries {
		st, ok := t.rooms[roomID]
		if !ok || st.revoked || st.pendingTarget <= st.contiguous {
			delete(t.pendingRetries, roomID)
			continue
		}
		out = append(out, roomID)
	}
	slices.Sort(out)
	return out
}

func (c *agentRoomCursor) recordPendingTarget(targetSeq int64) {
	if targetSeq > c.pendingTarget {
		c.pendingTarget = targetSeq
	}
}

func (c *agentRoomCursor) hasDelivered(seq int64) bool {
	if seq <= 0 || seq <= c.contiguous {
		return true
	}
	_, ok := c.deliveredAbove[seq]
	return ok
}

func (c *agentRoomCursor) markDelivered(seq int64, now time.Time) {
	if seq <= 0 || seq <= c.contiguous {
		return
	}
	if seq > c.highestSeen {
		if seq-c.contiguous > agentEventStreamMaxGapSpan {
			c.advanceContiguousTo(seq - agentEventStreamMaxGapSpan)
		}
		gapStart := max(c.highestSeen, c.contiguous)
		if gapStart < seq-1 {
			c.appendGapWindow(gapStart+1, seq-1, now)
		}
		c.highestSeen = seq
	}
	if c.contiguous < math.MaxInt64 && seq == c.contiguous+1 {
		c.contiguous = seq
		c.drainContiguous()
		c.trimGapWindows()
		c.compact(now)
		return
	}
	if c.deliveredAbove == nil {
		c.deliveredAbove = make(map[int64]struct{})
	}
	c.deliveredAbove[seq] = struct{}{}
	c.compact(now)
}

func (c *agentRoomCursor) recordTargetSeen(targetSeq int64, now time.Time) {
	if targetSeq > c.highestSeen {
		if targetSeq-c.contiguous > agentEventStreamMaxGapSpan {
			c.advanceContiguousTo(targetSeq - agentEventStreamMaxGapSpan)
		}
		gapStart := max(c.highestSeen, c.contiguous)
		if gapStart < targetSeq {
			c.appendGapWindow(gapStart+1, targetSeq, now)
		}
		c.highestSeen = targetSeq
	}
	c.compact(now)
}

func (c *agentRoomCursor) advanceFloor(floor int64, now time.Time) {
	if floor <= c.contiguous {
		return
	}
	if floor > c.highestSeen {
		c.highestSeen = floor
	}
	c.advanceContiguousTo(floor)
	if c.pendingTarget <= c.contiguous {
		c.pendingTarget = 0
	}
	c.compact(now)
}

func (c *agentRoomCursor) appendGapWindow(lo, hi int64, now time.Time) {
	if lo > hi {
		return
	}
	if n := len(c.gapWindows); n > 0 && c.gapWindows[n-1].hi < math.MaxInt64 && c.gapWindows[n-1].hi+1 == lo && c.gapWindows[n-1].observedAt.Equal(now) {
		c.gapWindows[n-1].hi = hi
		return
	}
	c.gapWindows = append(c.gapWindows, agentGapWindow{
		lo:         lo,
		hi:         hi,
		observedAt: now,
	})
}

func (c *agentRoomCursor) trimGapWindows() {
	drop := 0
	for drop < len(c.gapWindows) && c.gapWindows[drop].hi <= c.contiguous {
		drop++
	}
	if drop > 0 {
		c.gapWindows = c.gapWindows[drop:]
	}
	if len(c.gapWindows) == 0 {
		c.gapWindows = nil
		return
	}
	if c.gapWindows[0].lo <= c.contiguous {
		if c.contiguous == math.MaxInt64 {
			c.gapWindows = nil
			return
		}
		c.gapWindows[0].lo = c.contiguous + 1
	}
}

func (c *agentRoomCursor) drainContiguous() {
	for c.contiguous < math.MaxInt64 {
		next := c.contiguous + 1
		if _, ok := c.deliveredAbove[next]; !ok {
			break
		}
		delete(c.deliveredAbove, next)
		c.contiguous = next
	}
	if len(c.deliveredAbove) == 0 {
		c.deliveredAbove = nil
	}
}

func (c *agentRoomCursor) advanceContiguousTo(target int64) {
	if target <= c.contiguous {
		return
	}
	c.contiguous = target
	for seq := range c.deliveredAbove {
		if seq <= c.contiguous {
			delete(c.deliveredAbove, seq)
		}
	}
	c.drainContiguous()
	c.trimGapWindows()
}

func (c *agentRoomCursor) compact(now time.Time) {
	c.drainContiguous()
	c.trimGapWindows()

	if c.highestSeen > c.contiguous && c.highestSeen-c.contiguous > agentEventStreamMaxGapSpan {
		c.advanceContiguousTo(c.highestSeen - agentEventStreamMaxGapSpan)
	}

	for !now.IsZero() && len(c.gapWindows) > 0 && now.Sub(c.gapWindows[0].observedAt) >= agentEventStreamGapTTL {
		c.advanceContiguousTo(c.gapWindows[0].hi)
	}

	if c.pendingTarget <= c.contiguous {
		c.pendingTarget = 0
	}
}

func coalescePendingBackfillRanges(state *agentRoomCursor, sortedWakes []int64) []agentRoomSeqRange {
	var ranges []agentRoomSeqRange
	for _, seq := range sortedWakes {
		if seq > state.highestSeen {
			break
		}
		if state.hasDelivered(seq) {
			continue
		}
		if n := len(ranges); n > 0 && ranges[n-1].hi < math.MaxInt64 && ranges[n-1].hi+1 == seq {
			ranges[n-1].hi = seq
		} else {
			ranges = append(ranges, agentRoomSeqRange{lo: seq, hi: seq})
		}
	}
	return ranges
}

func canReceiveTenantWorkItemInvalidations(auth agentauth.Authorization, filterRoomID string) bool {
	if filterRoomID != "" || auth.Principal == nil {
		return false
	}
	if auth.ParticipantTaskID != "" {
		return false
	}
	if auth.AgentType != "anotherme" {
		return false
	}
	return strings.TrimSpace(auth.SponsorActorID) != ""
}

func parseAgentEventTypesFilter(raw *string) (map[string]bool, error) {
	if raw == nil {
		out := make(map[string]bool, len(allowlistedAgentEventStreamTypes))
		for k := range allowlistedAgentEventStreamTypes {
			out[k] = true
		}
		return out, nil
	}
	value := strings.TrimSpace(*raw)
	if value == "" || len(value) > 256 {
		return nil, errors.New("types must be a comma-separated list of allowlisted event types")
	}
	parts := strings.Split(value, ",")
	if len(parts) > agentEventStreamMaxTypeFilters {
		return nil, errors.New("types specifies too many event filters")
	}
	out := make(map[string]bool, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" || !allowlistedAgentEventStreamTypes[trimmed] {
			return nil, errors.New("types contains an unknown or malformed event type")
		}
		out[trimmed] = true
	}
	return out, nil
}

func projectAgentStreamRoomEvent(row collaboration.AgentStreamRoomEvent, now time.Time) (agentEventStreamItem, bool) {
	occurredAt := row.OccurredAt.UTC()
	if occurredAt.IsZero() {
		occurredAt = now
	}
	item := agentEventStreamItem{
		OccurredAt: occurredAt.Format(time.RFC3339),
		RoomID:     sanitizeEventIdentifier(row.RoomID),
		ActorID:    sanitizeEventIdentifier(row.ActorID),
		ResourceID: sanitizeEventIdentifier(row.ResourceID),
	}

	var payload map[string]any
	if len(row.Payload) > 0 {
		_ = json.Unmarshal(row.Payload, &payload)
	}

	switch row.EventType {
	case "message.created":
		item.Type = agentEventTypeMessageCreated
		item.Excerpt = sanitizeEventExcerpt(extractMessageEventExcerpt(payload))
		item.Status = sanitizeEventStatus(extractMessageEventStatus(payload))
		return item, true

	case "agent_run.status_changed":
		item.Type = agentEventTypeRunUpdated
		runObj := extractMapField(payload, "run")
		item.Status = sanitizeEventStatus(extractRunEventStatus(payload, runObj))
		item.Excerpt = sanitizeEventExcerpt(extractRunEventExcerpt(runObj))
		return item, true

	case "card.changed":
		// Emit confirmation.updated strictly for caller-owned confirmation
		// decisions enriched by collaboration.Service via the scoped
		// decisions join. Never trust raw payload decision metadata so
		// non-confirmation or other Agents' cards always fail closed.
		decisionID := sanitizeEventIdentifier(row.DecisionID)
		if decisionID == "" {
			return agentEventStreamItem{}, false
		}
		item.Type = agentEventTypeConfirmationUpdated
		item.ResourceID = decisionID
		item.Status = normalizeConfirmationStreamStatus(row.DecisionStatus, row.DecisionOutcomeCode, row.DecisionExpiresAt, now)
		summary := strings.TrimSpace(row.DecisionSummary)
		if summary == "" {
			summary = strings.TrimSpace(row.DecisionAction)
		}
		item.Excerpt = sanitizeEventExcerpt(summary)
		return item, true

	case "work_item.changed":
		item.Type = agentEventTypeWorkItemUpdated
		if item.ResourceID == "" {
			item.ResourceID = sanitizeEventIdentifier(extractStringField(payload, "work_item_id"))
		}
		item.Status = sanitizeEventStatus(extractWorkItemEventStatus(row, payload))
		item.Excerpt = sanitizeEventExcerpt(extractWorkItemEventExcerpt(row, payload))
		return item, true

	case "room.updated", "room.member.added", "room.member.removed", "room.deleted":
		item.Type = agentEventTypeRoomUpdated
		item.Status = sanitizeEventStatus(row.EventType)
		item.Excerpt = sanitizeEventExcerpt(extractRoomEventExcerpt(payload))
		return item, true

	default:
		return agentEventStreamItem{}, false
	}
}

func normalizeConfirmationStreamStatus(rawStatus, outcomeCode string, expiresAt *time.Time, now time.Time) string {
	switch strings.TrimSpace(rawStatus) {
	case "pending", "authorizing":
		if expiresAt != nil && !expiresAt.After(now) {
			return "expired"
		}
		return "pending"
	case "approved", "executing", "succeeded", "failed", "unknown", "answered", "consumed":
		return "approved"
	case "denied":
		return "rejected"
	case "expired":
		if outcomeCode == typedcard.OutcomeCodeWithdrawnByAgent || outcomeCode == typedcard.OutcomeCodeStoppedByUser {
			return "cancelled"
		}
		return "expired"
	default:
		return sanitizeEventStatus(rawStatus)
	}
}

func extractMessageEventStatus(payload map[string]any) string {
	if msgObj := extractMapField(payload, "message"); msgObj != nil {
		if kind := extractStringField(msgObj, "message_kind"); kind != "" {
			return kind
		}
		if status := extractStringField(msgObj, "status"); status != "" {
			return status
		}
	}
	return extractStringField(payload, "status")
}

func extractMessageEventExcerpt(payload map[string]any) string {
	if payload == nil {
		return ""
	}
	if msgObj := extractMapField(payload, "message"); msgObj != nil {
		// Real messagecreation.Persisted.payload() emits raw_message, segments,
		// and card_title.
		if raw := extractStringField(msgObj, "raw_message"); raw != "" {
			return raw
		}
		if segText := extractMessageSegmentsText(msgObj["segments"]); segText != "" {
			return segText
		}
		if cardTitle := extractStringField(msgObj, "card_title"); cardTitle != "" {
			return cardTitle
		}
		if body := extractStringField(msgObj, "body"); body != "" {
			return body
		}
		if excerpt := extractStringField(msgObj, "excerpt"); excerpt != "" {
			return excerpt
		}
	}
	if raw := extractStringField(payload, "raw_message"); raw != "" {
		return raw
	}
	if body := extractStringField(payload, "body"); body != "" {
		return body
	}
	return extractStringField(payload, "excerpt")
}

func extractMessageSegmentsText(raw any) string {
	segments, ok := raw.([]any)
	if !ok || len(segments) == 0 {
		return ""
	}
	var parts []string
	for _, entry := range segments {
		seg, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		if content := strings.TrimSpace(extractStringField(seg, "content")); content != "" {
			parts = append(parts, content)
		}
	}
	return strings.Join(parts, " ")
}

func extractRunEventStatus(payload, runObj map[string]any) string {
	if runObj != nil {
		status := extractStringField(runObj, "status")
		if status == "" {
			status = extractStringField(runObj, "run_status")
		}
		if status == "active" {
			if queued, ok := runObj["queued"].(bool); ok && queued {
				return "queued"
			}
		}
		if status != "" {
			return status
		}
	}
	return extractStringField(payload, "status")
}

func extractRunEventExcerpt(runObj map[string]any) string {
	if runObj == nil {
		return ""
	}
	if failureObj := extractMapField(runObj, "failure"); failureObj != nil {
		if detail := extractStringField(failureObj, "detail"); detail != "" {
			return detail
		}
		if code := extractStringField(failureObj, "code"); code != "" {
			return code
		}
	}
	if stopReason := extractStringField(runObj, "stop_reason"); stopReason != "" {
		return stopReason
	}
	if title := extractStringField(runObj, "visibility_title"); title != "" {
		return title
	}
	return extractStringField(runObj, "recovery_interrupted_cause")
}

func extractWorkItemEventStatus(row collaboration.AgentStreamRoomEvent, payload map[string]any) string {
	// Real taskexecution produces task_execution_status directly in payload;
	// workitem/room_events.go produces only work_item_id + version, enriched
	// from work_items via collaboration.Service.
	if status := extractStringField(payload, "task_execution_status"); status != "" {
		return status
	}
	if row.WorkItemTaskExecutionStatus != "" {
		return row.WorkItemTaskExecutionStatus
	}
	if row.WorkItemState != "" {
		return row.WorkItemState
	}
	if wiObj := extractMapField(payload, "work_item"); wiObj != nil {
		if status := extractStringField(wiObj, "task_execution_status"); status != "" {
			return status
		}
		if state := extractStringField(wiObj, "state"); state != "" {
			return state
		}
		if status := extractStringField(wiObj, "status"); status != "" {
			return status
		}
	}
	if state := extractStringField(payload, "state"); state != "" {
		return state
	}
	if status := extractStringField(payload, "status"); status != "" {
		return status
	}
	return "updated"
}

func extractWorkItemEventExcerpt(row collaboration.AgentStreamRoomEvent, payload map[string]any) string {
	if strings.TrimSpace(row.WorkItemTitle) != "" {
		return row.WorkItemTitle
	}
	if wiObj := extractMapField(payload, "work_item"); wiObj != nil {
		if title := extractStringField(wiObj, "title"); title != "" {
			return title
		}
	}
	return extractStringField(payload, "title")
}

func extractRoomEventExcerpt(payload map[string]any) string {
	if roomObj := extractMapField(payload, "room"); roomObj != nil {
		if name := extractStringField(roomObj, "name"); name != "" {
			return name
		}
	}
	if memberObj := extractMapField(payload, "member"); memberObj != nil {
		if actorObj := extractMapField(memberObj, "actor"); actorObj != nil {
			if displayName := extractStringField(actorObj, "display_name"); displayName != "" {
				return displayName
			}
		}
	}
	return ""
}

func extractMapField(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	raw, ok := m[key]
	if !ok {
		return nil
	}
	nested, _ := raw.(map[string]any)
	return nested
}

func extractStringField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	raw, ok := m[key]
	if !ok {
		return ""
	}
	s, _ := raw.(string)
	return s
}

func sanitizeEventIdentifier(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if !cliOperationIDPattern.MatchString(trimmed) {
		return ""
	}
	return trimmed
}

func sanitizeEventStatus(raw string) string {
	cleaned := SanitizeAgentSensitiveText(strings.TrimSpace(raw))
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	return truncateRunesStr(cleaned, agentEventStreamMaxStatusRunes)
}

func sanitizeEventExcerpt(raw string) string {
	cleaned := SanitizeAgentSensitiveText(raw)
	cleaned = SanitizeAgentRationale(cleaned)
	return truncateRunesStr(cleaned, agentEventStreamMaxExcerptRunes)
}
