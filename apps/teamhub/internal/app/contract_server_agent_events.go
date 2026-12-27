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

	ctx := c.Request.Context()
	if filterRoomID != "" {
		authorized, authErr := reader.IsAgentAuthorizedEventRoom(ctx, tenantID, agentActorID, filterRoomID)
		if authErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream authorization is temporarily unavailable")
			return
		}
		if !authorized {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found or is not accessible to this Agent")
			return
		}
	}

	// Subscribe to this Tenant's sharded broker topic BEFORE reading any
	// initial room watermark so commits racing with stream open are never lost.
	subscription := a.broker.Subscribe(realtime.HumanEventsTenantTopic(tenantID))
	defer subscription.Close()

	roomCursors := make(map[string]int64)
	if filterRoomID != "" {
		watermark, wmErr := reader.AgentRoomEventWatermark(ctx, tenantID, agentActorID, filterRoomID)
		if errors.Is(wmErr, pgx.ErrNoRows) {
			a.writeAgentAPIError(c, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, "Room was not found or is not accessible to this Agent")
			return
		}
		if wmErr != nil {
			a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Event stream initialization failed")
			return
		}
		roomCursors[filterRoomID] = watermark
	}

	writer, canStream := a.newSSEWriter(c)
	if !canStream {
		a.writeAgentAPIError(c, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "Streaming response writer is unavailable")
		return
	}
	defer writer.Close()

	timeoutDur := time.Duration(timeoutSeconds) * time.Second
	if a.agentEventStreamTimeoutOverride > 0 {
		timeoutDur = a.agentEventStreamTimeoutOverride
	}
	heartbeatDur := time.Duration(heartbeatSeconds) * time.Second
	if a.agentEventStreamHeartbeatOverride > 0 {
		heartbeatDur = a.agentEventStreamHeartbeatOverride
	}
	streamDeadline := time.Now().Add(timeoutDur)

	// Bypass gzhttp compression buffering and emit an immediate heartbeat frame
	// so gzhttp and intermediate proxies deliver HTTP 200 headers promptly.
	sendAsStored(c)
	c.Header("Content-Type", "application/x-ndjson")
	c.Header("Cache-Control", "no-store")
	c.Header("X-Accel-Buffering", "no")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Status(http.StatusOK)

	writeItem := func(item agentEventStreamItem) bool {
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

	deadline := time.NewTimer(max(0, time.Until(streamDeadline)))
	defer deadline.Stop()
	heartbeat := time.NewTimer(heartbeatDur)
	defer heartbeat.Stop()

	var streamsDoneCh <-chan struct{}
	if a.streamsDone != nil {
		streamsDoneCh = a.streamsDone.Done()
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

	syncRoomThrough := func(roomID string, minWakeSeq, targetSeq int64) bool {
		if filterRoomID != "" && roomID != filterRoomID {
			return true
		}
		authorized, authErr := reader.IsAgentAuthorizedEventRoom(ctx, tenantID, agentActorID, roomID)
		if authErr != nil || !authorized {
			delete(roomCursors, roomID)
			return true
		}
		if _, tracked := roomCursors[roomID]; !tracked {
			if minWakeSeq <= 0 {
				if targetSeq <= 0 {
					return true
				}
				minWakeSeq = targetSeq
			}
			roomCursors[roomID] = minWakeSeq - 1
		}
		for roomCursors[roomID] < targetSeq {
			if emitted >= maxEvents {
				return false
			}
			prevCursor := roomCursors[roomID]
			rows, readErr := reader.ReadAgentRoomEventsThrough(
				ctx,
				scope,
				roomID,
				prevCursor,
				targetSeq,
				agentEventStreamMaxRoomBatchSize,
			)
			if readErr != nil {
				return ctx.Err() == nil
			}
			if len(rows) == 0 {
				roomCursors[roomID] = max(roomCursors[roomID], targetSeq)
				break
			}
			progressed := false
			now := time.Now().UTC()
			for _, row := range rows {
				if row.RoomSeq > roomCursors[roomID] {
					roomCursors[roomID] = row.RoomSeq
					progressed = true
				}
				if row.TenantID != tenantID || row.RoomID != roomID {
					continue
				}
				item, projected := projectAgentStreamRoomEvent(row, now)
				if !projected {
					continue
				}
				if !emitEvent(item) {
					return false
				}
			}
			if len(rows) < agentEventStreamMaxRoomBatchSize || !progressed {
				roomCursors[roomID] = max(roomCursors[roomID], targetSeq)
				break
			}
		}
		return true
	}

	handleBurst := func(wakes []realtime.Event) bool {
		type seqBounds struct {
			minSeq int64
			maxSeq int64
		}
		roomSeqs := make(map[string]seqBounds)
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
				bounds, exists := roomSeqs[roomID]
				if !exists {
					roomSeqs[roomID] = seqBounds{minSeq: wake.Sequence, maxSeq: wake.Sequence}
				} else {
					if wake.Sequence < bounds.minSeq {
						bounds.minSeq = wake.Sequence
					}
					if wake.Sequence > bounds.maxSeq {
						bounds.maxSeq = wake.Sequence
					}
					roomSeqs[roomID] = bounds
				}
				continue
			}
			if hint, ok := realtime.InvalidationFromEvent(wake); ok {
				if hint.TenantID != tenantID {
					continue
				}
				invalidations = append(invalidations, hint)
			}
		}

		if reconcile {
			reconcileRooms := make([]string, 0, len(roomCursors))
			for roomID := range roomCursors {
				reconcileRooms = append(reconcileRooms, roomID)
			}
			slices.Sort(reconcileRooms)
			for _, roomID := range reconcileRooms {
				wm, wmErr := reader.AgentRoomEventWatermark(ctx, tenantID, agentActorID, roomID)
				if wmErr != nil {
					if errors.Is(wmErr, pgx.ErrNoRows) {
						delete(roomCursors, roomID)
					}
					continue
				}
				bounds, exists := roomSeqs[roomID]
				if !exists {
					roomSeqs[roomID] = seqBounds{minSeq: roomCursors[roomID] + 1, maxSeq: wm}
				} else if wm > bounds.maxSeq {
					bounds.maxSeq = wm
					roomSeqs[roomID] = bounds
				}
			}
		}

		if len(roomSeqs) > 0 {
			roomIDs := make([]string, 0, len(roomSeqs))
			for roomID := range roomSeqs {
				roomIDs = append(roomIDs, roomID)
			}
			slices.Sort(roomIDs)
			for _, roomID := range roomIDs {
				bounds := roomSeqs[roomID]
				if !syncRoomThrough(roomID, bounds.minSeq, bounds.maxSeq) {
					return false
				}
			}
		}

		for _, hint := range invalidations {
			switch hint.Resource {
			case realtime.InvalidateRoomRunStatus:
				roomID := strings.TrimSpace(hint.ID)
				if roomID == "" || (filterRoomID != "" && roomID != filterRoomID) || !allowedTypes[agentEventTypeRunUpdated] {
					continue
				}
				authorized, authErr := reader.IsAgentAuthorizedEventRoom(ctx, tenantID, agentActorID, roomID)
				if authErr != nil || !authorized {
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
				if hint.RoomSeq > 0 {
					if cur, tracked := roomCursors[roomID]; tracked && hint.RoomSeq <= cur {
						continue
					}
					if !syncRoomThrough(roomID, hint.RoomSeq, hint.RoomSeq) {
						return false
					}
					continue
				}
				if !allowedTypes[agentEventTypeRoomUpdated] {
					continue
				}
				authorized, authErr := reader.IsAgentAuthorizedEventRoom(ctx, tenantID, agentActorID, roomID)
				if authErr != nil || !authorized {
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
		case <-ctx.Done():
			return
		case <-streamsDoneCh:
			return
		case <-deadline.C:
			return
		case <-subscription.Done():
			return
		case <-heartbeat.C:
			if !writeItem(agentEventStreamItem{
				Seq:        0,
				Type:       agentEventTypeHeartbeat,
				OccurredAt: time.Now().UTC().Format(time.RFC3339),
			}) {
				return
			}
			heartbeat.Reset(heartbeatDur)
		case wake := <-subscription.Events():
			if !handleBurst(subscription.Drain(wake)) {
				return
			}
		}
	}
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
