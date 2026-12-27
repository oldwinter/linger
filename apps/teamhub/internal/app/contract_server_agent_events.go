package app

import (
	"context"
	"encoding/json"
	"errors"
	"math"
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
	streamDeadline := time.Now().Add(timeoutDur)
	baseStreamCtx, cancelBaseStream := a.streamContext(c.Request.Context())
	defer cancelBaseStream()
	streamCtx, cancelStream := context.WithDeadline(baseStreamCtx, streamDeadline)
	defer cancelStream()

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

	if baseStreamCtx.Err() != nil {
		return
	}
	if streamCtx.Err() != nil {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
		return
	}

	heartbeatDur := time.Duration(heartbeatSeconds) * time.Second
	if a.agentEventStreamHeartbeatOverride > 0 {
		heartbeatDur = a.agentEventStreamHeartbeatOverride
	}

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

	// Subscribe to this Tenant's sharded broker topic BEFORE reading initial
	// DB-authoritative room watermarks so commits racing with stream open are
	// either already included in the watermark snapshot or delivered as wakes.
	subscription := a.broker.Subscribe(realtime.HumanEventsTenantTopic(tenantID))
	defer subscription.Close()

	roomStates := make(map[string]*agentRoomCursor)
	initialRoomIDs := make(map[string]bool)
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
		roomStates[filterRoomID] = newAgentRoomCursor(watermark)
		initialRoomIDs[filterRoomID] = true
	} else {
		baselines, wmErr := reader.AgentAuthorizedRoomEventWatermarks(streamCtx, tenantID, agentActorID)
		if wmErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization failed")
			return
		}
		for roomID, baseline := range baselines {
			roomStates[roomID] = newAgentRoomCursor(baseline.Watermark)
			initialRoomIDs[roomID] = true
		}
	}

	// Reserve a small tail margin before streamDeadline so we never commit an
	// empty HTTP 200 or begin a new NDJSON chunk write with sub-millisecond
	// socket budget (which can time out mid-chunk and tear the HTTP response).
	writeCutoff := min(agentEventStreamWriteCutoff, timeoutDur/5)

	if baseStreamCtx.Err() != nil {
		return
	}
	if streamCtx.Err() != nil || time.Until(streamDeadline) <= writeCutoff {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization timed out")
		return
	}

	writer, canStream := a.newSSEWriter(c)
	if !canStream {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Streaming response writer is unavailable")
		return
	}
	defer writer.Close()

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

	flushHeartbeatIfDue := func() bool {
		select {
		case <-heartbeat.C:
			if streamCtx.Err() != nil || time.Until(streamDeadline) <= writeCutoff {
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

	initNewlyAuthorizedRoom := func(baseline collaboration.AgentRoomEventBaseline, wakes []int64) *agentRoomCursor {
		if baseline.MemberJoinSeq > 0 {
			return newAgentRoomCursor(baseline.MemberJoinSeq - 1)
		}
		if baseline.ParentRoomID != "" && initialRoomIDs[baseline.ParentRoomID] {
			// Brand-new child thread created after stream open under a parent
			// Room that was already authorized at open.
			return newAgentRoomCursor(0)
		}
		if len(wakes) > 0 {
			return newAgentRoomCursor(wakes[0] - 1)
		}
		return newAgentRoomCursor(baseline.Watermark)
	}

	syncRoomRange := func(roomID string, state *agentRoomCursor, afterSeq, throughSeq int64, recordTarget bool) bool {
		if afterSeq < 0 {
			afterSeq = 0
		}
		if throughSeq <= afterSeq {
			return true
		}
		scanCursor := afterSeq
		for scanCursor < throughSeq {
			if streamCtx.Err() != nil || emitted >= maxEvents {
				return false
			}
			if !flushHeartbeatIfDue() {
				return false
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
				return streamCtx.Err() == nil
			}
			if streamCtx.Err() != nil {
				return false
			}
			now := time.Now().UTC()
			if len(rows) == 0 {
				if recordTarget {
					state.recordTargetSeen(throughSeq, now)
				}
				return true
			}
			progressed := false
			for _, row := range rows {
				if streamCtx.Err() != nil {
					return false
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
						return false
					}
				}
				state.markDelivered(row.RoomSeq, now)
			}
			if len(rows) < agentEventStreamMaxRoomBatchSize || !progressed {
				if recordTarget {
					state.recordTargetSeen(throughSeq, now)
				}
				return true
			}
		}
		if recordTarget {
			state.recordTargetSeen(throughSeq, time.Now().UTC())
		}
		return true
	}

	syncRoom := func(roomID string, wakes []int64, forwardHint int64, reconcileBaseline *collaboration.AgentRoomEventBaseline) bool {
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

		now := time.Now().UTC()
		state, tracked := roomStates[roomID]

		if reconcileBaseline != nil {
			if !tracked {
				state = initNewlyAuthorizedRoom(*reconcileBaseline, wakes)
				roomStates[roomID] = state
			} else if state.revoked {
				state.revoked = false
				if reconcileBaseline.MemberJoinSeq > 0 {
					state.advanceFloor(reconcileBaseline.MemberJoinSeq-1, now)
				}
			}
			state.compact(now)
			target := max(state.highestSeen, reconcileBaseline.Watermark)
			if len(wakes) > 0 && wakes[len(wakes)-1] > target {
				target = wakes[len(wakes)-1]
			}
			if forwardHint > target {
				target = forwardHint
			}
			if target <= state.contiguous {
				return true
			}
			return syncRoomRange(roomID, state, state.contiguous, target, true)
		}

		authChecked := false
		if !tracked {
			// Never initialize an unseen room from an invalidate.room hint
			// (such as room_pin carrying an existing RoomSeq); wait for a real
			// room.event wake or an authoritative reconcile snapshot.
			if len(wakes) == 0 {
				return true
			}
			authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, roomID)
			if authErr != nil {
				return streamCtx.Err() == nil
			}
			if !authorized {
				return true
			}
			authChecked = true
			baselines, wmErr := reader.AgentAuthorizedRoomEventWatermarks(streamCtx, tenantID, agentActorID)
			if wmErr != nil {
				return streamCtx.Err() == nil
			}
			baseline, ok := baselines[roomID]
			if !ok {
				return true
			}
			state = initNewlyAuthorizedRoom(baseline, wakes)
			roomStates[roomID] = state
		} else {
			state.compact(now)
			if state.revoked {
				if len(wakes) == 0 {
					return true
				}
				authorized, authErr := reader.IsAgentAuthorizedEventRoom(streamCtx, tenantID, agentActorID, roomID)
				if authErr != nil {
					return streamCtx.Err() == nil
				}
				if !authorized {
					return true
				}
				authChecked = true
				baselines, wmErr := reader.AgentAuthorizedRoomEventWatermarks(streamCtx, tenantID, agentActorID)
				if wmErr != nil {
					return streamCtx.Err() == nil
				}
				baseline, ok := baselines[roomID]
				if !ok {
					return true
				}
				state.revoked = false
				if baseline.MemberJoinSeq > 0 {
					state.advanceFloor(baseline.MemberJoinSeq-1, now)
				}
			}
		}

		backfillRanges := coalescePendingBackfillRanges(state, wakes)
		forwardTarget := state.highestSeen
		if len(wakes) > 0 && wakes[len(wakes)-1] > forwardTarget {
			forwardTarget = wakes[len(wakes)-1]
		}
		if forwardHint > forwardTarget {
			forwardTarget = forwardHint
		}
		if len(backfillRanges) == 0 && forwardTarget <= state.highestSeen {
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
				state.revoked = true
				return true
			}
		}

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
			if !syncRoomRange(roomID, state, lo-1, rg.hi, false) {
				return false
			}
		}
		if forwardTarget > state.highestSeen {
			if !syncRoomRange(roomID, state, state.highestSeen, forwardTarget, true) {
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

		var reconcileBaselines map[string]collaboration.AgentRoomEventBaseline
		if reconcile {
			if streamCtx.Err() != nil {
				return false
			}
			if filterRoomID != "" {
				wm, wmErr := reader.AgentRoomEventWatermark(streamCtx, tenantID, agentActorID, filterRoomID)
				if wmErr != nil {
					if streamCtx.Err() != nil {
						return false
					}
					if errors.Is(wmErr, pgx.ErrNoRows) {
						if st, ok := roomStates[filterRoomID]; ok {
							st.revoked = true
						}
					}
				} else {
					reconcileBaselines = map[string]collaboration.AgentRoomEventBaseline{
						filterRoomID: {Watermark: wm},
					}
				}
			} else {
				baselines, wmErr := reader.AgentAuthorizedRoomEventWatermarks(streamCtx, tenantID, agentActorID)
				if wmErr != nil {
					if streamCtx.Err() != nil {
						return false
					}
				} else {
					reconcileBaselines = baselines
					for roomID, st := range roomStates {
						if _, ok := baselines[roomID]; !ok {
							st.revoked = true
						}
					}
				}
			}
		}

		if len(roomWakes) > 0 || len(roomForwardHints) > 0 || len(reconcileBaselines) > 0 {
			roomIDSet := make(map[string]struct{}, len(roomWakes)+len(roomForwardHints)+len(reconcileBaselines))
			for roomID := range roomWakes {
				roomIDSet[roomID] = struct{}{}
			}
			for roomID := range roomForwardHints {
				roomIDSet[roomID] = struct{}{}
			}
			for roomID := range reconcileBaselines {
				roomIDSet[roomID] = struct{}{}
			}
			roomIDs := make([]string, 0, len(roomIDSet))
			for roomID := range roomIDSet {
				roomIDs = append(roomIDs, roomID)
			}
			slices.Sort(roomIDs)
			for _, roomID := range roomIDs {
				var recPtr *collaboration.AgentRoomEventBaseline
				if b, ok := reconcileBaselines[roomID]; ok {
					recCopy := b
					recPtr = &recCopy
				}
				if !syncRoom(roomID, roomWakes[roomID], roomForwardHints[roomID], recPtr) {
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

type agentRoomSeqRange struct {
	lo int64
	hi int64
}

// agentRoomCursor tracks delivered Room Event sequences for one Room using a
// monotonic contiguous watermark plus a strictly bounded set of higher
// sequences delivered ahead of an uncommitted or rolled-back gap.
type agentRoomCursor struct {
	contiguous     int64
	highestSeen    int64
	deliveredAbove map[int64]time.Time
	gapObservedAt  time.Time
	revoked        bool
}

func newAgentRoomCursor(baseline int64) *agentRoomCursor {
	if baseline < 0 {
		baseline = 0
	}
	return &agentRoomCursor{
		contiguous:  baseline,
		highestSeen: baseline,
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
		c.highestSeen = seq
	}
	if c.contiguous < math.MaxInt64 && seq == c.contiguous+1 {
		c.contiguous = seq
		c.drainContiguous()
		c.refreshGapObservedAt(now)
		c.compact(now)
		return
	}
	if c.deliveredAbove == nil {
		c.deliveredAbove = make(map[int64]time.Time)
	}
	if _, exists := c.deliveredAbove[seq]; !exists {
		c.deliveredAbove[seq] = now
	}
	if c.gapObservedAt.IsZero() {
		c.gapObservedAt = now
	}
	c.compact(now)
}

func (c *agentRoomCursor) recordTargetSeen(targetSeq int64, now time.Time) {
	if targetSeq > c.highestSeen {
		c.highestSeen = targetSeq
	}
	if c.highestSeen > c.contiguous && c.gapObservedAt.IsZero() {
		c.gapObservedAt = now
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
	c.refreshGapObservedAt(now)
	c.compact(now)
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
}

func (c *agentRoomCursor) refreshGapObservedAt(now time.Time) {
	if c.contiguous >= c.highestSeen {
		c.gapObservedAt = time.Time{}
		return
	}
	var earliest time.Time
	for _, ts := range c.deliveredAbove {
		if !ts.IsZero() && (earliest.IsZero() || ts.Before(earliest)) {
			earliest = ts
		}
	}
	if !earliest.IsZero() {
		c.gapObservedAt = earliest
	} else if c.gapObservedAt.IsZero() {
		c.gapObservedAt = now
	}
}

func (c *agentRoomCursor) compact(now time.Time) {
	c.drainContiguous()

	if c.highestSeen > c.contiguous && c.highestSeen-c.contiguous > agentEventStreamMaxGapSpan {
		c.advanceContiguousTo(c.highestSeen - agentEventStreamMaxGapSpan)
		c.refreshGapObservedAt(now)
	}

	for c.highestSeen > c.contiguous && !now.IsZero() && !c.gapObservedAt.IsZero() && now.Sub(c.gapObservedAt) >= agentEventStreamGapTTL {
		if len(c.deliveredAbove) == 0 {
			c.contiguous = c.highestSeen
			c.gapObservedAt = time.Time{}
			break
		}
		var minSeq int64
		first := true
		for seq := range c.deliveredAbove {
			if first || seq < minSeq {
				minSeq = seq
				first = false
			}
		}
		c.advanceContiguousTo(minSeq)
		c.refreshGapObservedAt(now)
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
