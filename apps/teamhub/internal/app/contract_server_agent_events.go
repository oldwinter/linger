package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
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
	agentEventStreamMaxTrackedRooms         = 512
	agentEventStreamMaxEvictedRooms         = 2048
	agentEventStreamMaxTrackedIntervals     = 64
	agentEventStreamMaxGapSpan              = 2048
	agentEventStreamGapTTL                  = 30 * time.Second
	agentEventStreamWriteCutoff             = 10 * time.Millisecond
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
	AgentRoomEventWatermark(ctx context.Context, tenantID, agentActorID, roomID string) (int64, error)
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

func (a *App) streamAgentEvents(c *gin.Context) {
	auth, ok := a.authorizeCliFacadeAction(c, "events_stream")
	if !ok {
		return
	}

	params := contractParams[teamhubagentapi.StreamAgentEventsParams](c)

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

	timeoutSeconds := agentEventStreamDefaultTimeoutSeconds
	if params.TimeoutSeconds != nil {
		timeoutSeconds = *params.TimeoutSeconds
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

	timeoutDur := time.Duration(timeoutSeconds) * time.Second
	if a.agentEventStreamTimeoutOverride > 0 {
		timeoutDur = a.agentEventStreamTimeoutOverride
	}
	heartbeatDur := time.Duration(heartbeatSeconds) * time.Second
	if a.agentEventStreamHeartbeatOverride > 0 {
		heartbeatDur = a.agentEventStreamHeartbeatOverride
	}
	streamDeadline := time.Now().Add(timeoutDur)
	baseStreamCtx, cancelBaseStream := a.streamContext(c.Request.Context())
	defer cancelBaseStream()
	streamCtx, cancelStream := context.WithDeadline(baseStreamCtx, streamDeadline)
	defer cancelStream()

	if filterRoomID != "" {
		authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, filterRoomID)
		if authErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream authorization is temporarily unavailable")
			return
		}
		if !authorized {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found or is not accessible to this Agent")
			return
		}
		if streamCtx.Err() != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
			return
		}
	}

	// Capture the stream open timestamp and subscribe to this Tenant's sharded
	// broker topic BEFORE reading any initial room watermark so commits racing
	// with stream open are never lost and unlocked reconcile probes never
	// replay pre-open history.
	streamOpenedAt := time.Now().UTC()
	subscription := a.broker.Subscribe(realtime.HumanEventsTenantTopic(tenantID))
	defer subscription.Close()

	roomStates := make(map[string]*agentRoomSyncState)
	evictedRooms := make(map[string]agentEvictedRoomRecord)
	var accessSeq uint64
	nextAccessSeq := func() uint64 {
		accessSeq++
		return accessSeq
	}
	recordEvictedRoom := func(roomID string, state *agentRoomSyncState) {
		if _, exists := evictedRooms[roomID]; !exists && len(evictedRooms) >= agentEventStreamMaxEvictedRooms {
			var oldestID string
			var oldestSeq uint64
			for id, rec := range evictedRooms {
				if oldestID == "" || rec.evictedSeq < oldestSeq {
					oldestID = id
					oldestSeq = rec.evictedSeq
				}
			}
			if oldestID != "" {
				delete(evictedRooms, oldestID)
			}
		}
		evictedRooms[roomID] = snapshotEvictedRoomState(state, nextAccessSeq())
	}
	putRoomState := func(roomID string, state *agentRoomSyncState) {
		delete(evictedRooms, roomID)
		if _, exists := roomStates[roomID]; !exists && len(roomStates) >= agentEventStreamMaxTrackedRooms {
			var oldestID string
			var oldestSeq uint64
			for id, st := range roomStates {
				if id == filterRoomID {
					continue
				}
				if oldestID == "" || st.lastAccessSeq < oldestSeq {
					oldestID = id
					oldestSeq = st.lastAccessSeq
				}
			}
			if oldestID != "" {
				recordEvictedRoom(oldestID, roomStates[oldestID])
				delete(roomStates, oldestID)
			}
		}
		roomStates[roomID] = state
	}
	if filterRoomID != "" {
		watermark, wmErr := reader.AgentRoomEventWatermark(streamCtx, tenantID, agentActorID, filterRoomID)
		if errors.Is(wmErr, pgx.ErrNoRows) {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found or is not accessible to this Agent")
			return
		}
		if wmErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization failed")
			return
		}
		putRoomState(filterRoomID, newScopedAgentRoomSyncState(watermark, nextAccessSeq()))
	}

	writer, canStream := a.newSSEWriter(c)
	if !canStream {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Streaming response writer is unavailable")
		return
	}
	defer writer.Close()

	if baseStreamCtx.Err() != nil {
		return
	}

	// Reserve a small tail margin before streamDeadline so we never begin a new
	// NDJSON chunk write with sub-millisecond socket budget (which can time out
	// mid-chunk and tear the HTTP response with an unexpected EOF instead of
	// flushing a clean chunked trailer).
	writeCutoff := min(agentEventStreamWriteCutoff, timeoutDur/5)

	// Bypass gzhttp compression buffering and emit an immediate heartbeat frame
	// so gzhttp and intermediate proxies deliver HTTP 200 headers promptly.
	sendAsStored(c)
	c.Header("Content-Type", "application/x-ndjson")
	c.Header("Cache-Control", "no-store")
	c.Header("X-Accel-Buffering", "no")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Status(http.StatusOK)

	writeItem := func(item agentEventStreamItem) bool {
		if streamCtx.Err() != nil || time.Until(streamDeadline) <= writeCutoff {
			return false
		}
		encoded, marshalErr := json.Marshal(item)
		if marshalErr != nil {
			return false
		}
		encoded = append(encoded, '\n')
		return writer.writeLineUntil(encoded, streamDeadline)
	}

	if !writeItem(agentEventStreamItem{
		Seq:        0,
		Type:       agentEventTypeHeartbeat,
		OccurredAt: time.Now().UTC().Format(time.RFC3339),
	}) {
		return
	}

	heartbeat := time.NewTimer(heartbeatDur)
	defer heartbeat.Stop()

	scope := collaboration.AgentRoomEventScope{
		TenantID:       tenantID,
		AgentActorID:   agentActorID,
		SponsorActorID: strings.TrimSpace(auth.SponsorActorID),
		AlterEgoTaskID: strings.TrimSpace(auth.ParticipantTaskID),
	}

	var (
		seq     int64
		emitted int
	)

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

	syncRoomRange := func(roomID string, state *agentRoomSyncState, afterSeq, throughSeq int64, advanceHighWater bool) bool {
		if afterSeq < 0 {
			afterSeq = 0
		}
		if throughSeq <= afterSeq {
			return true
		}
		cursor := afterSeq
		for cursor < throughSeq {
			if streamCtx.Err() != nil || emitted >= maxEvents {
				return false
			}
			rows, readErr := reader.ReadAgentRoomEventsThrough(
				streamCtx,
				scope,
				roomID,
				cursor,
				throughSeq,
				agentEventStreamMaxRoomBatchSize,
			)
			if readErr != nil {
				if streamCtx.Err() != nil {
					return false
				}
				if advanceHighWater && cursor > afterSeq {
					state.advanceHighWaterAt(cursor, time.Now().UTC())
				}
				return true
			}
			if streamCtx.Err() != nil {
				return false
			}
			now := time.Now().UTC()
			if len(rows) == 0 {
				if advanceHighWater {
					state.advanceHighWaterAt(throughSeq, now)
				}
				return true
			}
			progressed := false
			for _, row := range rows {
				if streamCtx.Err() != nil {
					return false
				}
				if row.RoomSeq > cursor {
					cursor = row.RoomSeq
					progressed = true
				}
				if row.TenantID != tenantID || row.RoomID != roomID {
					continue
				}
				if !advanceHighWater && !state.floorLocked && state.retiredThrough == 0 &&
					!row.OccurredAt.IsZero() && row.OccurredAt.Before(streamOpenedAt) {
					state.floorLocked = true
					if row.RoomSeq > state.retiredThrough {
						state.retiredThrough = row.RoomSeq
					}
					state.compactAt(now)
					continue
				}
				if state.isDelivered(row.RoomSeq) {
					continue
				}
				state.markDeliveredAt(row.RoomSeq, now)
				item, projected := projectAgentStreamRoomEvent(row, now)
				if !projected {
					continue
				}
				if !emitEvent(item) {
					return false
				}
			}
			if len(rows) < agentEventStreamMaxRoomBatchSize || !progressed {
				if advanceHighWater {
					state.advanceHighWaterAt(throughSeq, now)
				}
				return true
			}
		}
		if advanceHighWater {
			state.advanceHighWaterAt(throughSeq, time.Now().UTC())
		}
		return true
	}

	// probeUnlockedLeadingGaps recovers live post-open events below an
	// unlocked room's lowest delivered sequence when their wakes were lost or
	// coalesced before a reconcile, without replaying pre-open history.
	probeUnlockedLeadingGaps := func(roomID string, state *agentRoomSyncState, minOccurredAt time.Time) bool {
		leadingHi := state.highWater
		if len(state.delivered) > 0 {
			leadingHi = state.delivered[0].lo - 1
		}
		if leadingHi <= 0 {
			state.floorLocked = true
			state.compactAt(time.Now().UTC())
			return true
		}

		probeFloor := max(int64(1), leadingHi-agentEventStreamMaxGapSpan+1)
		var liveChunks [][]collaboration.AgentStreamRoomEvent
		var historicalSeq int64
		reachedStart := false
		for probeHi := leadingHi; probeHi >= probeFloor; {
			if streamCtx.Err() != nil || emitted >= maxEvents {
				return false
			}
			probeLo := max(probeFloor, probeHi-agentEventStreamMaxRoomBatchSize+1)
			rows, readErr := reader.ReadAgentRoomEventsThrough(
				streamCtx,
				scope,
				roomID,
				probeLo-1,
				probeHi,
				agentEventStreamMaxRoomBatchSize,
			)
			if readErr != nil {
				return streamCtx.Err() == nil
			}
			if streamCtx.Err() != nil {
				return false
			}
			var chunkLive []collaboration.AgentStreamRoomEvent
			hitHistorical := false
			for _, row := range rows {
				if row.TenantID != tenantID || row.RoomID != roomID {
					continue
				}
				if row.OccurredAt.IsZero() || row.OccurredAt.Before(minOccurredAt) {
					if row.RoomSeq > historicalSeq {
						historicalSeq = row.RoomSeq
					}
					hitHistorical = true
					continue
				}
				chunkLive = append(chunkLive, row)
			}
			if len(chunkLive) > 0 {
				if hitHistorical {
					filtered := chunkLive[:0]
					for _, row := range chunkLive {
						if row.RoomSeq > historicalSeq {
							filtered = append(filtered, row)
						}
					}
					chunkLive = filtered
				}
				if len(chunkLive) > 0 {
					liveChunks = append(liveChunks, chunkLive)
				}
			}
			if hitHistorical {
				break
			}
			if probeLo == 1 {
				reachedStart = true
				break
			}
			probeHi = probeLo - 1
		}

		now := time.Now().UTC()
		if historicalSeq > 0 {
			state.floorLocked = true
			if historicalSeq > state.retiredThrough {
				state.retiredThrough = historicalSeq
			}
		} else if reachedStart {
			state.floorLocked = true
		}

		for i := len(liveChunks) - 1; i >= 0; i-- {
			for _, row := range liveChunks[i] {
				if streamCtx.Err() != nil {
					return false
				}
				if state.isDelivered(row.RoomSeq) {
					continue
				}
				state.markDeliveredAt(row.RoomSeq, now)
				item, projected := projectAgentStreamRoomEvent(row, now)
				if !projected {
					continue
				}
				if !emitEvent(item) {
					return false
				}
			}
		}
		state.compactAt(now)
		return true
	}

	syncRoom := func(roomID string, wakes []int64, reconcileWM int64, isReconcile, hasReconcileWM bool) bool {
		if streamCtx.Err() != nil {
			return false
		}
		if filterRoomID != "" && roomID != filterRoomID {
			return true
		}
		if len(wakes) > 1 {
			slices.Sort(wakes)
			wakes = slices.Compact(wakes)
		}

		authChecked := false
		state, tracked := roomStates[roomID]
		if !tracked {
			if len(wakes) == 0 {
				return true
			}
			authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, roomID)
			if authErr != nil {
				return streamCtx.Err() == nil
			}
			if !authorized {
				delete(evictedRooms, roomID)
				return true
			}
			authChecked = true
			if evicted, wasEvicted := evictedRooms[roomID]; wasEvicted {
				state = evicted.restore(nextAccessSeq())
				putRoomState(roomID, state)
			} else {
				state = newUnscopedAgentRoomSyncState(wakes[0]-1, nextAccessSeq())
				putRoomState(roomID, state)
				if !syncRoomRange(roomID, state, wakes[0]-1, wakes[len(wakes)-1], true) {
					return false
				}
				if !isReconcile {
					return true
				}
				if !hasReconcileWM {
					wm, wmErr := reader.AgentRoomEventWatermark(streamCtx, tenantID, agentActorID, roomID)
					if wmErr != nil {
						if streamCtx.Err() != nil {
							return false
						}
						if errors.Is(wmErr, pgx.ErrNoRows) {
							delete(roomStates, roomID)
							delete(evictedRooms, roomID)
							return true
						}
					} else {
						reconcileWM = wm
					}
				}
				if !state.floorLocked && state.retiredThrough == 0 {
					if !probeUnlockedLeadingGaps(roomID, state, streamOpenedAt) {
						return false
					}
				}
				if reconcileWM > state.highWater {
					return syncRoomRange(roomID, state, state.highWater, reconcileWM, true)
				}
				return true
			}
		}

		state.compactAt(time.Now().UTC())
		state.lastAccessSeq = nextAccessSeq()

		backfillRanges := coalescePendingBackfillRanges(state, wakes)
		if isReconcile {
			if gaps := state.openGapRanges(); len(gaps) > 0 {
				backfillRanges = mergeAgentRoomSeqIntervals(append(backfillRanges, gaps...))
			}
		}

		forwardTarget := state.highWater
		if len(wakes) > 0 && wakes[len(wakes)-1] > forwardTarget {
			forwardTarget = wakes[len(wakes)-1]
		}
		if isReconcile && hasReconcileWM && reconcileWM > forwardTarget {
			forwardTarget = reconcileWM
		}
		needsUnlockedReconcile := isReconcile && !state.floorLocked && state.retiredThrough == 0
		needsReconcileWM := isReconcile && !hasReconcileWM
		if len(backfillRanges) == 0 && forwardTarget <= state.highWater && !needsUnlockedReconcile && !needsReconcileWM {
			return true
		}

		if !authChecked {
			if streamCtx.Err() != nil {
				return false
			}
			authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, roomID)
			if authErr != nil {
				return streamCtx.Err() == nil
			}
			if !authorized {
				delete(roomStates, roomID)
				delete(evictedRooms, roomID)
				return true
			}
		}

		if needsReconcileWM {
			wm, wmErr := reader.AgentRoomEventWatermark(streamCtx, tenantID, agentActorID, roomID)
			if wmErr != nil {
				if streamCtx.Err() != nil {
					return false
				}
				if errors.Is(wmErr, pgx.ErrNoRows) {
					delete(roomStates, roomID)
					delete(evictedRooms, roomID)
					return true
				}
			} else if wm > forwardTarget {
				forwardTarget = wm
			}
		}

		if needsUnlockedReconcile {
			if !probeUnlockedLeadingGaps(roomID, state, streamOpenedAt) {
				return false
			}
		}

		for _, rg := range backfillRanges {
			lo := max(rg.lo, state.retiredThrough+1)
			if lo > rg.hi {
				continue
			}
			if !syncRoomRange(roomID, state, lo-1, rg.hi, false) {
				return false
			}
		}
		if forwardTarget > state.highWater {
			if !syncRoomRange(roomID, state, state.highWater, forwardTarget, true) {
				return false
			}
		}
		return true
	}

	handleBurst := func(wakes []realtime.Event) bool {
		roomWakes := make(map[string][]int64)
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
					roomWakes[roomID] = append(roomWakes[roomID], hint.RoomSeq)
					continue
				}
				invalidations = append(invalidations, hint)
			}
		}

		reconcileWatermarks := make(map[string]int64)
		if reconcile {
			reconcileRooms := make([]string, 0, len(roomStates))
			for roomID := range roomStates {
				reconcileRooms = append(reconcileRooms, roomID)
			}
			slices.Sort(reconcileRooms)
			for _, roomID := range reconcileRooms {
				if streamCtx.Err() != nil {
					return false
				}
				wm, wmErr := reader.AgentRoomEventWatermark(streamCtx, tenantID, agentActorID, roomID)
				if wmErr != nil {
					if streamCtx.Err() != nil {
						return false
					}
					if errors.Is(wmErr, pgx.ErrNoRows) {
						delete(roomStates, roomID)
						delete(evictedRooms, roomID)
					}
					continue
				}
				reconcileWatermarks[roomID] = wm
			}
		}

		if len(roomWakes) > 0 || len(reconcileWatermarks) > 0 {
			roomIDSet := make(map[string]struct{}, len(roomWakes)+len(reconcileWatermarks))
			for roomID := range roomWakes {
				roomIDSet[roomID] = struct{}{}
			}
			for roomID := range reconcileWatermarks {
				roomIDSet[roomID] = struct{}{}
			}
			roomIDs := make([]string, 0, len(roomIDSet))
			for roomID := range roomIDSet {
				roomIDs = append(roomIDs, roomID)
			}
			slices.Sort(roomIDs)
			for _, roomID := range roomIDs {
				wm, hasWM := reconcileWatermarks[roomID]
				if !syncRoom(roomID, roomWakes[roomID], wm, reconcile || hasWM, hasWM) {
					return false
				}
			}
		}

		for _, hint := range invalidations {
			if streamCtx.Err() != nil {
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
					if streamCtx.Err() != nil {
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
					if streamCtx.Err() != nil {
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
		return true
	}

	for {
		select {
		case <-streamCtx.Done():
			return
		case <-subscription.Done():
			return
		case <-heartbeat.C:
			if streamCtx.Err() != nil {
				return
			}
			if time.Until(streamDeadline) <= writeCutoff {
				continue
			}
			if !writeItem(agentEventStreamItem{
				Seq:        0,
				Type:       agentEventTypeHeartbeat,
				OccurredAt: time.Now().UTC().Format(time.RFC3339),
			}) {
				return
			}
			heartbeat.Reset(heartbeatDur)
		case wake := <-subscription.Events():
			if streamCtx.Err() != nil {
				return
			}
			if !handleBurst(subscription.Drain(wake)) {
				return
			}
		}
	}
}

type agentRoomSeqInterval struct {
	lo         int64
	hi         int64
	observedAt time.Time
}

type agentEvictedRoomRecord struct {
	floorLocked    bool
	retiredThrough int64
	highWater      int64
	hasLast        bool
	last           agentRoomSeqInterval
	emptyGapSince  time.Time
	evictedSeq     uint64
}

func snapshotEvictedRoomState(state *agentRoomSyncState, evictedSeq uint64) agentEvictedRoomRecord {
	rec := agentEvictedRoomRecord{
		floorLocked:    state.floorLocked,
		retiredThrough: state.retiredThrough,
		highWater:      state.highWater,
		emptyGapSince:  state.emptyGapSince,
		evictedSeq:     evictedSeq,
	}
	if n := len(state.delivered); n > 0 {
		// Preserve the latest delivered interval verbatim and fold any older
		// intervals into retiredThrough so eviction stays strictly O(1) memory.
		for i := 0; i < n-1; i++ {
			if state.delivered[i].hi > rec.retiredThrough {
				rec.retiredThrough = state.delivered[i].hi
			}
			rec.floorLocked = true
		}
		rec.hasLast = true
		rec.last = state.delivered[n-1]
	}
	return rec
}

func (r agentEvictedRoomRecord) restore(accessSeq uint64) *agentRoomSyncState {
	state := &agentRoomSyncState{
		floorLocked:    r.floorLocked,
		retiredThrough: r.retiredThrough,
		highWater:      r.highWater,
		emptyGapSince:  r.emptyGapSince,
		lastAccessSeq:  accessSeq,
	}
	if r.hasLast {
		state.delivered = []agentRoomSeqInterval{r.last}
	}
	return state
}

// agentRoomSyncState tracks processed Room Event sequences for one Room on an
// active Agent event stream. It handles out-of-order wakeups and delayed-commit
// sequence gaps without duplicating deliveries or replaying pre-open history,
// while bounding memory and retention by interval count, sequence span, and TTL.
type agentRoomSyncState struct {
	floorLocked    bool
	retiredThrough int64
	highWater      int64
	delivered      []agentRoomSeqInterval
	emptyGapSince  time.Time
	lastAccessSeq  uint64
}

func newScopedAgentRoomSyncState(watermark int64, accessSeq uint64) *agentRoomSyncState {
	if watermark < 0 {
		watermark = 0
	}
	return &agentRoomSyncState{
		floorLocked:    true,
		retiredThrough: watermark,
		highWater:      watermark,
		lastAccessSeq:  accessSeq,
	}
}

func newUnscopedAgentRoomSyncState(initialHighWater int64, accessSeq uint64) *agentRoomSyncState {
	if initialHighWater < 0 {
		initialHighWater = 0
	}
	return &agentRoomSyncState{
		floorLocked:   false,
		highWater:     initialHighWater,
		lastAccessSeq: accessSeq,
	}
}

func (s *agentRoomSyncState) isDelivered(seq int64) bool {
	if seq <= 0 || seq <= s.retiredThrough {
		return true
	}
	_, found := slices.BinarySearchFunc(s.delivered, seq, func(iv agentRoomSeqInterval, target int64) int {
		if iv.hi < target {
			return -1
		}
		if iv.lo > target {
			return 1
		}
		return 0
	})
	return found
}

func (s *agentRoomSyncState) markDeliveredAt(seq int64, now time.Time) {
	if seq <= 0 || seq <= s.retiredThrough || s.highWater-seq > agentEventStreamMaxGapSpan {
		return
	}
	if seq > s.highWater {
		s.highWater = seq
	}
	if seq == s.retiredThrough+1 {
		s.retiredThrough = seq
		s.compactAt(now)
		return
	}
	if n := len(s.delivered); n > 0 {
		last := &s.delivered[n-1]
		if seq >= last.lo && seq <= last.hi {
			return
		}
		if seq == last.hi+1 {
			last.hi = seq
			s.compactAt(now)
			return
		}
		if seq > last.hi+1 {
			s.delivered = append(s.delivered, agentRoomSeqInterval{lo: seq, hi: seq, observedAt: now})
			s.compactAt(now)
			return
		}
	} else {
		s.delivered = append(s.delivered, agentRoomSeqInterval{lo: seq, hi: seq, observedAt: now})
		s.compactAt(now)
		return
	}

	idx, found := slices.BinarySearchFunc(s.delivered, seq, func(iv agentRoomSeqInterval, target int64) int {
		if iv.hi < target {
			return -1
		}
		if iv.lo > target {
			return 1
		}
		return 0
	})
	if found {
		return
	}
	mergeLeft := idx > 0 && s.delivered[idx-1].hi+1 == seq
	mergeRight := idx < len(s.delivered) && seq+1 == s.delivered[idx].lo
	switch {
	case mergeLeft && mergeRight:
		s.delivered[idx-1].hi = s.delivered[idx].hi
		s.delivered = slices.Delete(s.delivered, idx, idx+1)
	case mergeLeft:
		s.delivered[idx-1].hi = seq
	case mergeRight:
		s.delivered[idx].lo = seq
	default:
		s.delivered = slices.Insert(s.delivered, idx, agentRoomSeqInterval{lo: seq, hi: seq, observedAt: now})
	}
	s.compactAt(now)
}

func (s *agentRoomSyncState) advanceHighWaterAt(seq int64, now time.Time) {
	if seq > s.highWater {
		s.highWater = seq
	}
	s.compactAt(now)
}

func (s *agentRoomSyncState) compactAt(now time.Time) {
	dropLeading := func(count int) {
		if count <= 0 {
			return
		}
		if count >= len(s.delivered) {
			s.delivered = s.delivered[:0]
			return
		}
		copy(s.delivered, s.delivered[count:])
		s.delivered = s.delivered[:len(s.delivered)-count]
	}

	foldContiguous := func() {
		drop := 0
		for drop < len(s.delivered) && s.delivered[drop].lo <= s.retiredThrough+1 {
			if s.delivered[drop].hi > s.retiredThrough {
				s.retiredThrough = s.delivered[drop].hi
			}
			drop++
		}
		dropLeading(drop)
	}

	foldContiguous()

	if excess := len(s.delivered) - agentEventStreamMaxTrackedIntervals; excess > 0 {
		for i := range excess {
			if s.delivered[i].hi > s.retiredThrough {
				s.retiredThrough = s.delivered[i].hi
			}
		}
		dropLeading(excess)
		foldContiguous()
	}

	for len(s.delivered) > 0 {
		if s.floorLocked || s.retiredThrough > 0 {
			spanExpired := s.highWater-s.retiredThrough > agentEventStreamMaxGapSpan
			ttlExpired := !s.delivered[0].observedAt.IsZero() && !now.IsZero() && now.Sub(s.delivered[0].observedAt) >= agentEventStreamGapTTL
			if spanExpired || ttlExpired {
				if s.delivered[0].hi > s.retiredThrough {
					s.retiredThrough = s.delivered[0].hi
				}
				dropLeading(1)
				foldContiguous()
				continue
			}
			break
		}

		// Unscoped room before any retirement: delivered[0].lo is the lowest
		// live sequence observed so far. Keep pre-open history untouched while
		// bounding how long the initial open boundary stays unretired.
		leadSpanExpired := s.highWater-s.delivered[0].lo > agentEventStreamMaxGapSpan
		leadTTLExpired := !s.delivered[0].observedAt.IsZero() && !now.IsZero() && now.Sub(s.delivered[0].observedAt) >= agentEventStreamGapTTL
		if leadSpanExpired || leadTTLExpired {
			if s.delivered[0].hi > s.retiredThrough {
				s.retiredThrough = s.delivered[0].hi
			}
			dropLeading(1)
			foldContiguous()
			continue
		}
		if len(s.delivered) >= 2 {
			gapSpanExpired := s.highWater-s.delivered[0].hi > agentEventStreamMaxGapSpan
			gapTTLExpired := !s.delivered[1].observedAt.IsZero() && !now.IsZero() && now.Sub(s.delivered[1].observedAt) >= agentEventStreamGapTTL
			if gapSpanExpired || gapTTLExpired {
				s.delivered[0].hi = s.delivered[1].hi
				copy(s.delivered[1:], s.delivered[2:])
				s.delivered = s.delivered[:len(s.delivered)-1]
				continue
			}
		}
		break
	}

	if len(s.delivered) > 0 || s.highWater <= s.retiredThrough {
		s.emptyGapSince = time.Time{}
		return
	}

	// Every sequence in (retiredThrough, highWater] was absent from scans.
	if s.floorLocked || s.retiredThrough > 0 {
		if s.highWater-s.retiredThrough > agentEventStreamMaxGapSpan {
			s.retiredThrough = s.highWater - agentEventStreamMaxGapSpan
		}
		if s.emptyGapSince.IsZero() {
			s.emptyGapSince = now
		} else if !now.IsZero() && now.Sub(s.emptyGapSince) >= agentEventStreamGapTTL {
			s.retiredThrough = s.highWater
			s.emptyGapSince = time.Time{}
		}
	}
}

func (s *agentRoomSyncState) openGapRanges() []agentRoomSeqInterval {
	if s.highWater <= s.retiredThrough {
		return nil
	}
	var gaps []agentRoomSeqInterval
	if len(s.delivered) == 0 {
		if s.floorLocked || s.retiredThrough > 0 {
			gaps = append(gaps, agentRoomSeqInterval{lo: s.retiredThrough + 1, hi: s.highWater})
		}
		return gaps
	}
	if (s.floorLocked || s.retiredThrough > 0) && s.delivered[0].lo > s.retiredThrough+1 {
		gaps = append(gaps, agentRoomSeqInterval{lo: s.retiredThrough + 1, hi: s.delivered[0].lo - 1})
	}
	for i := 0; i+1 < len(s.delivered); i++ {
		if s.delivered[i].hi+1 < s.delivered[i+1].lo {
			gaps = append(gaps, agentRoomSeqInterval{lo: s.delivered[i].hi + 1, hi: s.delivered[i+1].lo - 1})
		}
	}
	lastHi := s.delivered[len(s.delivered)-1].hi
	if lastHi < s.highWater {
		gaps = append(gaps, agentRoomSeqInterval{lo: lastHi + 1, hi: s.highWater})
	}
	return gaps
}

func coalescePendingBackfillRanges(state *agentRoomSyncState, sortedWakes []int64) []agentRoomSeqInterval {
	var ranges []agentRoomSeqInterval
	for _, seq := range sortedWakes {
		if seq > state.highWater {
			break
		}
		if state.highWater-seq > agentEventStreamMaxGapSpan || state.isDelivered(seq) {
			continue
		}
		if n := len(ranges); n > 0 && ranges[n-1].hi+1 == seq {
			ranges[n-1].hi = seq
		} else {
			ranges = append(ranges, agentRoomSeqInterval{lo: seq, hi: seq})
		}
	}
	return ranges
}

func mergeAgentRoomSeqIntervals(intervals []agentRoomSeqInterval) []agentRoomSeqInterval {
	if len(intervals) <= 1 {
		return intervals
	}
	slices.SortFunc(intervals, func(a, b agentRoomSeqInterval) int {
		if a.lo != b.lo {
			if a.lo < b.lo {
				return -1
			}
			return 1
		}
		if a.hi < b.hi {
			return -1
		}
		if a.hi > b.hi {
			return 1
		}
		return 0
	})
	merged := intervals[:1]
	for _, iv := range intervals[1:] {
		last := &merged[len(merged)-1]
		if iv.lo <= last.hi+1 {
			if iv.hi > last.hi {
				last.hi = iv.hi
			}
		} else {
			merged = append(merged, iv)
		}
	}
	return merged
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
