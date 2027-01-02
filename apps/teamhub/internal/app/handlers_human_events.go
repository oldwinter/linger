package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// maxEventStreamRoomCursors bounds the per-wake Room reread; a client keeps
// cursors only for the Rooms it displays.
const maxEventStreamRoomCursors = 50

// sseCoalesceWriteBytes bounds each coalesced SSE batch write below the
// mobile gateway's 60 KiB dataChunk so multi-event replays pack into far
// fewer Noise frames without delaying single live events.
const sseCoalesceWriteBytes = 48 * 1024

// maxCachedRoomTenants bounds the process-wide Room-to-Tenant lookup cache
// so Room traffic cannot grow memory without limit.
const maxCachedRoomTenants = 4096

// maxStreamSessionCheckInterval caps how long an active /v0/events stream
// reuses a verified session across rapid wake bursts before revalidating
// against PostgreSQL. Explicit session revocations still wake the stream
// immediately through the Broker's revocation topic.
const maxStreamSessionCheckInterval = 5 * time.Second

const roomTenantFetchTimeout = 5 * time.Second

type roomTenantFlight struct {
	done   chan struct{}
	result map[string]collaboration.RoomRealtimeVisibility
	err    error
}

// roomTenantCache shares immutable Room-to-Tenant and /btw owner visibility
// mappings across all /v0/events streams and the realtime Broker, coalescing
// concurrent misses.
type roomTenantCache struct {
	mu           sync.RWMutex
	tenants      map[string]string
	visibilities map[string]collaboration.RoomRealtimeVisibility
	inflight     map[string]*roomTenantFlight
}

func (c *roomTenantCache) Lookup(roomID string) (string, bool) {
	c.mu.RLock()
	tenantID, ok := c.tenants[roomID]
	c.mu.RUnlock()
	return tenantID, ok
}

func (c *roomTenantCache) Put(roomID, tenantID string) {
	if roomID == "" || tenantID == "" {
		return
	}
	c.mu.Lock()
	if c.tenants == nil {
		c.tenants = make(map[string]string)
	} else if len(c.tenants) >= maxCachedRoomTenants {
		if _, exists := c.tenants[roomID]; !exists {
			clear(c.tenants)
			clear(c.visibilities)
		}
	}
	c.tenants[roomID] = tenantID
	c.mu.Unlock()
}

func (c *roomTenantCache) Resolve(
	ctx context.Context,
	roomIDs []string,
	fetch func(context.Context, []string) (map[string]string, error),
) (map[string]string, error) {
	visibilities, err := c.ResolveVisibilities(ctx, roomIDs, func(fetchCtx context.Context, missing []string) (map[string]collaboration.RoomRealtimeVisibility, error) {
		tenants, fetchErr := fetch(fetchCtx, missing)
		if fetchErr != nil {
			return nil, fetchErr
		}
		out := make(map[string]collaboration.RoomRealtimeVisibility, len(tenants))
		for roomID, tenantID := range tenants {
			out[roomID] = collaboration.RoomRealtimeVisibility{TenantID: tenantID}
		}
		return out, nil
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(visibilities))
	for roomID, vis := range visibilities {
		if roomID != "" && vis.TenantID != "" {
			out[roomID] = vis.TenantID
		}
	}
	return out, nil
}

func (c *roomTenantCache) ResolveVisibilities(
	ctx context.Context,
	roomIDs []string,
	fetch func(context.Context, []string) (map[string]collaboration.RoomRealtimeVisibility, error),
) (map[string]collaboration.RoomRealtimeVisibility, error) {
	result := make(map[string]collaboration.RoomRealtimeVisibility, len(roomIDs))
	var missing []string
	c.mu.RLock()
	for _, roomID := range roomIDs {
		if vis, ok := c.visibilities[roomID]; ok {
			result[roomID] = vis
		} else {
			missing = append(missing, roomID)
		}
	}
	c.mu.RUnlock()
	if len(missing) == 0 {
		return result, nil
	}

	type pendingWait struct {
		roomID string
		flight *roomTenantFlight
	}
	var waits []pendingWait
	var toFetch []string
	var batchFlight *roomTenantFlight

	c.mu.Lock()
	if c.tenants == nil {
		c.tenants = make(map[string]string)
	}
	if c.visibilities == nil {
		c.visibilities = make(map[string]collaboration.RoomRealtimeVisibility)
	}
	if c.inflight == nil {
		c.inflight = make(map[string]*roomTenantFlight)
	}
	seenMissing := make(map[string]struct{}, len(missing))
	for _, roomID := range missing {
		if _, dup := seenMissing[roomID]; dup {
			continue
		}
		seenMissing[roomID] = struct{}{}
		if vis, ok := c.visibilities[roomID]; ok {
			result[roomID] = vis
			continue
		}
		if flight, ok := c.inflight[roomID]; ok {
			waits = append(waits, pendingWait{roomID: roomID, flight: flight})
			continue
		}
		if batchFlight == nil {
			batchFlight = &roomTenantFlight{done: make(chan struct{})}
		}
		c.inflight[roomID] = batchFlight
		toFetch = append(toFetch, roomID)
	}
	c.mu.Unlock()

	if len(toFetch) > 0 {
		fetched, err := func() (fetched map[string]collaboration.RoomRealtimeVisibility, err error) {
			defer func() {
				c.mu.Lock()
				if err == nil && len(fetched) > 0 {
					if len(c.tenants)+len(fetched) > maxCachedRoomTenants || len(c.visibilities)+len(fetched) > maxCachedRoomTenants {
						clear(c.tenants)
						clear(c.visibilities)
					}
					for roomID, vis := range fetched {
						if roomID == "" || vis.TenantID == "" {
							continue
						}
						if _, exists := c.tenants[roomID]; !exists && len(c.tenants) >= maxCachedRoomTenants {
							break
						}
						if _, exists := c.visibilities[roomID]; !exists && len(c.visibilities) >= maxCachedRoomTenants {
							break
						}
						c.tenants[roomID] = vis.TenantID
						c.visibilities[roomID] = vis
					}
				}
				batchFlight.result = fetched
				batchFlight.err = err
				for _, roomID := range toFetch {
					delete(c.inflight, roomID)
				}
				close(batchFlight.done)
				c.mu.Unlock()
			}()
			fetchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), roomTenantFetchTimeout)
			defer cancel()
			return fetch(fetchCtx, toFetch)
		}()
		if err != nil {
			return nil, err
		}
		for _, roomID := range toFetch {
			if vis, ok := fetched[roomID]; ok && vis.TenantID != "" {
				result[roomID] = vis
			}
		}
	}

	for _, w := range waits {
		select {
		case <-w.flight.done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		if w.flight.err != nil {
			return nil, w.flight.err
		}
		if vis, ok := w.flight.result[w.roomID]; ok && vis.TenantID != "" {
			result[w.roomID] = vis
		}
	}
	return result, nil
}

var roomCursorPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}:[0-9]{1,19}$`)

type resourceInvalidatedEvent struct {
	TenantID string `json:"tenant_id"`
	Resource string `json:"resource"`
	ID       string `json:"id"`
	RoomSeq  int64  `json:"room_seq,omitempty"`
}

type roomResyncEvent struct {
	TenantID string `json:"tenant_id"`
	RoomID   string `json:"room_id"`
	RoomSeq  int64  `json:"room_seq"`
	Reason   string `json:"reason"`
}

type humanEventReader interface {
	RoomEventWatermarks(ctx context.Context, accountID string, roomIDs []string) (map[string]int64, error)
	RoomEventsThrough(ctx context.Context, accountID, roomID string, after, through int64, limit int32) ([]collaboration.RoomEventEnvelope, error)
	RoomTenants(ctx context.Context, roomIDs []string) (map[string]string, error)
}

// parseRoomCursors reads roomId:room_seq values. A repeated Room keeps its
// lowest cursor, so nothing the client has not applied is skipped.
func parseRoomCursors(values []string) (map[string]int64, bool) {
	if len(values) > maxEventStreamRoomCursors {
		return nil, false
	}
	cursors := make(map[string]int64, len(values))
	for _, value := range values {
		if !roomCursorPattern.MatchString(value) {
			return nil, false
		}
		roomID, rawSeq, _ := strings.Cut(value, ":")
		seq, err := strconv.ParseInt(rawSeq, 10, 64)
		if err != nil {
			return nil, false
		}
		if current, found := cursors[roomID]; !found || seq < current {
			cursors[roomID] = seq
		}
	}
	return cursors, true
}

// humanWakeBurst is one drained burst of HumanEventsTopic wakes, split by what
// the stream does with each.
type humanWakeBurst struct {
	// reconcile: hints may have been dropped; reread every cursor Room and resync.
	reconcile bool
	// cursorRooms have a Room Event past their cursor and are reread from PostgreSQL.
	cursorRooms []string
	// otherRooms maps each Room without a cursor to the highest room_seq woken.
	otherRooms map[string]int64
	// hints are Tenant invalidations, one per resource and ID.
	hints []realtime.Invalidation
}

func classifyHumanWakes(wakes []realtime.Event, cursors map[string]int64) humanWakeBurst {
	burst := humanWakeBurst{otherRooms: make(map[string]int64)}
	hintIndex := make(map[string]int)
	for _, wake := range wakes {
		if wake.Kind == realtime.ReconcileKind {
			burst.reconcile = true
			continue
		}
		if roomID, found := strings.CutPrefix(wake.Topic, "room:"); found && wake.Kind == "room.event" {
			if cursor, tracked := cursors[roomID]; tracked {
				if wake.Sequence > cursor && !slices.Contains(burst.cursorRooms, roomID) {
					burst.cursorRooms = append(burst.cursorRooms, roomID)
				}
			} else if wake.Sequence > burst.otherRooms[roomID] {
				burst.otherRooms[roomID] = wake.Sequence
			}
			continue
		}
		hint, ok := realtime.InvalidationFromEvent(wake)
		if !ok {
			continue
		}
		key := hint.TenantID + "\x00" + hint.Resource + "\x00" + hint.ID
		if index, seen := hintIndex[key]; seen {
			burst.hints[index].RoomSeq = max(burst.hints[index].RoomSeq, hint.RoomSeq)
			continue
		}
		hintIndex[key] = len(burst.hints)
		burst.hints = append(burst.hints, hint)
	}
	return burst
}

// filteredHumanWakeBurst is a humanWakeBurst narrowed to events owned by one
// stream's Tenant or tracked cursors.
type filteredHumanWakeBurst struct {
	reconcile   bool
	cursorRooms []string
	otherRooms  []realtime.Invalidation
	hints       []realtime.Invalidation
}

func (b filteredHumanWakeBurst) hasWork() bool {
	return b.reconcile || len(b.cursorRooms) > 0 || len(b.otherRooms) > 0 || len(b.hints) > 0
}

// humanEventStream is the state of one /v0/events connection.
type humanEventStream struct {
	app       *App
	ctx       context.Context
	reader    humanEventReader
	sse       *sseWriter
	writer    io.Writer
	flusher   http.Flusher
	accountID string
	// tenantID is the Human's Space, the only Tenant whose hints it forwards.
	tenantID string
	cursors  map[string]int64
	// roomTenants caches each Room's Tenant when no process-wide App cache is
	// attached (for example in unit tests).
	roomTenants     map[string]string
	roomResync      bool
	replayBatchSize int
	replayMaxEvents int
}

// streamEvents is the browser's single business SSE.
func (a *App) streamEvents(c *gin.Context) {
	params := contractParams[httpapi.StreamEventsParams](c)
	var rawCursors []string
	if params.Room != nil {
		rawCursors = *params.Room
	}
	cursors, ok := parseRoomCursors(rawCursors)
	if !ok {
		a.writeError(c, http.StatusBadRequest, "INVALID_ROOM_CURSOR",
			fmt.Sprintf("room must be up to %d roomId:room_seq values", maxEventStreamRoomCursors))
		return
	}
	roomResync := params.RoomResync != nil && *params.RoomResync
	principal := currentPrincipal(c)
	topic := realtime.HumanEventsTopic
	if principal.Session.HumanTenantID != "" {
		topic = realtime.HumanEventsTenantTopic(principal.Session.HumanTenantID)
	}
	// Subscribe before the initial replay so a concurrent commit is either in
	// the replay or observed as a later wake.
	subscription := a.broker.Subscribe(topic)
	defer subscription.Close()
	sessionWatch := a.watchSessionRevocation(principal.Token, principal.Session.AccountID)
	defer sessionWatch.Close()
	tokenRevokedCh, accountRevokedCh := sessionWatch.Channels()

	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Header("Connection", "keep-alive")
	c.Header("X-Accel-Buffering", "no")
	c.Status(http.StatusOK)
	writer, ok := a.newSSEWriter(c)
	if !ok {
		a.internalError(c, "stream events", errors.New("response writer does not support flushing"))
		return
	}
	defer writer.Close()
	if !writer.writeRaw(": connected\n\n") {
		return
	}
	expiry := time.NewTimer(max(time.Millisecond, time.Until(principal.Session.ExpiresAt.Time)))
	defer expiry.Stop()
	if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
		return
	}
	lastSessionCheck := time.Now()
	streamCtx, cancelStream := a.streamContext(c.Request.Context())
	defer cancelStream()
	stream := &humanEventStream{
		app:             a,
		ctx:             streamCtx,
		reader:          a.collaboration,
		sse:             writer,
		accountID:       principal.Session.AccountID,
		tenantID:        principal.Session.HumanTenantID,
		cursors:         cursors,
		roomResync:      roomResync,
		replayBatchSize: a.cfg.SSEReplayBatchSize,
		replayMaxEvents: a.cfg.SSEReplayMaxEvents,
	}
	if !stream.syncCursorRooms(stream.cursorRoomIDs()) || !stream.writeResync("connected") {
		return
	}

	heartbeatInterval := a.cfg.SSEHeartbeatInterval
	if heartbeatInterval <= 0 {
		heartbeatInterval = 15 * time.Second
	}
	sessionCheckInterval := min(heartbeatInterval, maxStreamSessionCheckInterval)
	heartbeat := time.NewTicker(heartbeatInterval)
	defer heartbeat.Stop()
	var streamsDoneCh <-chan struct{}
	if a.streamsDone != nil {
		streamsDoneCh = a.streamsDone.Done()
	}
	for {
		select {
		case <-c.Request.Context().Done():
			return
		case <-streamsDoneCh:
			return
		case <-subscription.Done():
			return
		case wake := <-subscription.Events():
			filtered, ok := stream.filterBurst(classifyHumanWakes(subscription.Drain(wake), stream.cursors))
			if !ok {
				return
			}
			if !filtered.hasWork() {
				continue
			}
			if now := time.Now(); now.Sub(lastSessionCheck) >= sessionCheckInterval {
				if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
					return
				}
				lastSessionCheck = now
			}
			if !stream.apply(filtered) {
				return
			}
		case ev, ok := <-tokenRevokedCh:
			if !ok {
				tokenRevokedCh = nil
			}
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
					return
				}
				lastSessionCheck = time.Now()
			}
		case ev, ok := <-accountRevokedCh:
			if !ok {
				accountRevokedCh = nil
			}
			if !ok || ev.Kind == realtime.SessionRevokedKind {
				if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
					return
				}
				lastSessionCheck = time.Now()
			}
		case <-heartbeat.C:
			// The heartbeat rereads the cursor Rooms, so a lost notification
			// delays a Room Event by at most one heartbeat.
			if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
				return
			}
			lastSessionCheck = time.Now()
			if !stream.syncCursorRooms(stream.cursorRoomIDs()) {
				return
			}
			if !writer.writeRaw(": heartbeat\n\n") {
				return
			}
		case <-expiry.C:
			if !a.resetStreamSessionExpiry(c, writer, principal.Token, expiry) {
				return
			}
			lastSessionCheck = time.Now()
		}
	}
}

func (s *humanEventStream) filterBurst(burst humanWakeBurst) (filteredHumanWakeBurst, bool) {
	filtered := filteredHumanWakeBurst{
		reconcile:   burst.reconcile,
		cursorRooms: burst.cursorRooms,
	}
	roomIDSet := make(map[string]struct{}, len(burst.otherRooms)+len(burst.hints))
	for roomID := range burst.otherRooms {
		roomIDSet[roomID] = struct{}{}
	}
	for _, hint := range burst.hints {
		if hint.TenantID == "" || hint.TenantID != s.tenantID {
			continue
		}
		if (hint.Resource == realtime.InvalidateRoom || hint.Resource == realtime.InvalidateRoomRunStatus || hint.Resource == realtime.InvalidateRoomActivitySummaries) && hint.ID != "" {
			roomIDSet[hint.ID] = struct{}{}
		}
	}
	var visibilities map[string]collaboration.RoomRealtimeVisibility
	if len(roomIDSet) > 0 {
		roomIDs := make([]string, 0, len(roomIDSet))
		for roomID := range roomIDSet {
			roomIDs = append(roomIDs, roomID)
		}
		slices.Sort(roomIDs)
		var ok bool
		visibilities, ok = s.resolveRoomVisibilities(roomIDs)
		if !ok {
			return filteredHumanWakeBurst{}, false
		}
	}
	if len(burst.otherRooms) > 0 {
		roomIDs := make([]string, 0, len(burst.otherRooms))
		for roomID := range burst.otherRooms {
			roomIDs = append(roomIDs, roomID)
		}
		slices.Sort(roomIDs)
		for _, roomID := range roomIDs {
			vis := visibilities[roomID]
			if vis.TenantID == "" || vis.TenantID != s.tenantID {
				continue
			}
			if vis.IsBtw && vis.BtwOwnerAccountID != s.accountID {
				continue
			}
			filtered.otherRooms = append(filtered.otherRooms, realtime.Invalidation{
				TenantID: vis.TenantID, Resource: realtime.InvalidateRoom,
				ID: roomID, RoomSeq: burst.otherRooms[roomID],
			})
		}
	}
	for _, hint := range burst.hints {
		if hint.TenantID == "" || hint.TenantID != s.tenantID {
			continue
		}
		if (hint.Resource == realtime.InvalidateRoom || hint.Resource == realtime.InvalidateRoomRunStatus || hint.Resource == realtime.InvalidateRoomActivitySummaries) && hint.ID != "" {
			if vis, found := visibilities[hint.ID]; found && vis.IsBtw && vis.BtwOwnerAccountID != s.accountID {
				continue
			}
		}
		filtered.hints = append(filtered.hints, hint)
	}
	return filtered, true
}

func (s *humanEventStream) apply(burst filteredHumanWakeBurst) bool {
	if burst.reconcile {
		if !s.syncCursorRooms(s.cursorRoomIDs()) || !s.writeResync("hints_lost") {
			return false
		}
	} else if len(burst.cursorRooms) > 0 && !s.syncCursorRooms(burst.cursorRooms) {
		return false
	}
	for _, hint := range burst.otherRooms {
		if !s.writeInvalidation(hint) {
			return false
		}
	}
	for _, hint := range burst.hints {
		if !s.writeInvalidation(hint) {
			return false
		}
	}
	return true
}

func (s *humanEventStream) cursorRoomIDs() []string {
	roomIDs := make([]string, 0, len(s.cursors))
	for roomID := range s.cursors {
		roomIDs = append(roomIDs, roomID)
	}
	slices.Sort(roomIDs)
	return roomIDs
}

func (s *humanEventStream) eventReader() humanEventReader {
	if s.reader != nil {
		return s.reader
	}
	return s.app.collaboration
}

// syncCursorRooms sends every committed Room Event past each listed cursor.
// A Room the Account can no longer read loses its cursor and yields one room
// hint, so the client refetches it and learns the outcome from that read.
func (s *humanEventStream) syncCursorRooms(roomIDs []string) bool {
	if len(roomIDs) == 0 {
		return true
	}
	latest, err := s.eventReader().RoomEventWatermarks(s.ctx, s.accountID, roomIDs)
	if err != nil {
		return false
	}
	var lost []string
	var tenantLookup []string
	for _, roomID := range roomIDs {
		watermark, readable := latest[roomID]
		if !readable {
			delete(s.cursors, roomID)
			lost = append(lost, roomID)
			tenantLookup = append(tenantLookup, roomID)
			continue
		}
		if s.shouldResyncRoom(roomID, watermark) {
			tenantLookup = append(tenantLookup, roomID)
		}
	}
	var visibilities map[string]collaboration.RoomRealtimeVisibility
	if len(tenantLookup) > 0 {
		var ok bool
		visibilities, ok = s.resolveRoomVisibilities(tenantLookup)
		if !ok {
			return false
		}
	}
	for _, roomID := range roomIDs {
		watermark, readable := latest[roomID]
		if !readable {
			continue
		}
		if s.shouldResyncRoom(roomID, watermark) {
			if !s.sendRoomResync(roomID, watermark, visibilities[roomID].TenantID) {
				return false
			}
			continue
		}
		if s.app != nil {
			s.app.roomTenants.Put(roomID, s.tenantID)
		}
		if !s.sendRoomEvents(roomID, watermark) {
			return false
		}
	}
	for _, roomID := range lost {
		vis := visibilities[roomID]
		if vis.IsBtw && vis.BtwOwnerAccountID != s.accountID {
			continue
		}
		if !s.writeInvalidation(realtime.Invalidation{TenantID: vis.TenantID, Resource: realtime.InvalidateRoom, ID: roomID}) {
			return false
		}
	}
	return true
}

func (s *humanEventStream) shouldResyncRoom(roomID string, through int64) bool {
	cursor := s.cursors[roomID]
	return s.roomResync && s.replayMaxEvents > 0 && through > cursor && through-cursor > int64(s.replayMaxEvents)
}

func (s *humanEventStream) sendRoomResync(roomID string, through int64, tenantID string) bool {
	if tenantID == "" {
		// Room vanished between watermark and tenant lookup; drop cursor.
		delete(s.cursors, roomID)
		return true
	}
	if !s.writeRoomResync(roomResyncEvent{
		TenantID: tenantID,
		RoomID:   roomID,
		RoomSeq:  through,
		Reason:   "replay_limit",
	}) {
		return false
	}
	s.cursors[roomID] = through
	return true
}

func (s *humanEventStream) sendRoomEvents(roomID string, through int64) bool {
	cursor := s.cursors[roomID]
	if through <= cursor {
		return true
	}
	if s.shouldResyncRoom(roomID, through) {
		visibilities, ok := s.resolveRoomVisibilities([]string{roomID})
		if !ok {
			return false
		}
		return s.sendRoomResync(roomID, through, visibilities[roomID].TenantID)
	}
	batchSize := s.replayBatchSize
	if batchSize <= 0 {
		batchSize = 200
	}
	var buf bytes.Buffer
	for s.cursors[roomID] < through {
		prevCursor := s.cursors[roomID]
		rows, err := s.eventReader().RoomEventsThrough(s.ctx, s.accountID, roomID,
			prevCursor, through, int32(batchSize))
		if err != nil {
			return false
		}
		if len(rows) == 0 {
			// Access ended between the watermark and this page; the next
			// sync drops the cursor.
			return true
		}
		buf.Reset()
		bufferedSeq := prevCursor
		flushBuffered := func() bool {
			if buf.Len() == 0 {
				return true
			}
			if !s.writeBytes(buf.Bytes()) {
				return false
			}
			s.cursors[roomID] = bufferedSeq
			buf.Reset()
			return true
		}
		for _, row := range rows {
			if row.RoomSeq <= bufferedSeq {
				continue
			}
			encoded, err := json.Marshal(row)
			if err != nil {
				return false
			}
			frameLen := len("event: room.event\ndata: ") + len(encoded) + len("\n\n")
			if buf.Len() > 0 && buf.Len()+frameLen > sseCoalesceWriteBytes {
				if !flushBuffered() {
					return false
				}
			}
			buf.WriteString("event: room.event\ndata: ")
			buf.Write(encoded)
			buf.WriteString("\n\n")
			bufferedSeq = row.RoomSeq
		}
		if !flushBuffered() {
			return false
		}
		if !s.flush() {
			return false
		}
		if s.cursors[roomID] <= prevCursor {
			return true
		}
	}
	return true
}

func (a *App) lookupRoomVisibilities(ctx context.Context, roomIDs []string) (map[string]collaboration.RoomRealtimeVisibility, error) {
	if a.roomTenantsLookup != nil {
		tenants, err := a.roomTenantsLookup(ctx, roomIDs)
		if err != nil {
			return nil, err
		}
		visibilities := make(map[string]collaboration.RoomRealtimeVisibility, len(tenants))
		for roomID, tenantID := range tenants {
			visibilities[roomID] = collaboration.RoomRealtimeVisibility{TenantID: tenantID}
		}
		return visibilities, nil
	}
	return a.collaboration.RoomRealtimeVisibilities(ctx, roomIDs)
}

// resolveRoomVisibilities fills the Tenant and /btw owner visibility of each
// uncached Room through the process-wide coalesced cache (or the stream's
// local reader/cache in unit tests).
func (s *humanEventStream) resolveRoomVisibilities(roomIDs []string) (map[string]collaboration.RoomRealtimeVisibility, bool) {
	if s.app != nil {
		visibilities, err := s.app.roomTenants.ResolveVisibilities(s.ctx, roomIDs, s.app.lookupRoomVisibilities)
		if err != nil {
			return nil, false
		}
		return visibilities, true
	}
	result := make(map[string]collaboration.RoomRealtimeVisibility, len(roomIDs))
	var unknown []string
	seen := make(map[string]struct{}, len(roomIDs))
	for _, roomID := range roomIDs {
		if _, dup := seen[roomID]; dup {
			continue
		}
		seen[roomID] = struct{}{}
		if tenantID, ok := s.roomTenants[roomID]; ok {
			result[roomID] = collaboration.RoomRealtimeVisibility{TenantID: tenantID}
		} else {
			unknown = append(unknown, roomID)
		}
	}
	if len(unknown) == 0 {
		return result, true
	}
	tenants, err := s.eventReader().RoomTenants(s.ctx, unknown)
	if err != nil {
		return nil, false
	}
	if s.roomTenants == nil {
		s.roomTenants = make(map[string]string, len(tenants))
	}
	for roomID, tenantID := range tenants {
		s.roomTenants[roomID] = tenantID
		result[roomID] = collaboration.RoomRealtimeVisibility{TenantID: tenantID}
	}
	return result, true
}

func (s *humanEventStream) writeBytes(p []byte) bool {
	if s.sse != nil {
		return s.sse.writeBytesBuffered(p)
	}
	_, err := s.writer.Write(p)
	return err == nil
}

func (s *humanEventStream) flush() bool {
	if s.sse != nil {
		return s.sse.flush()
	}
	if s.flusher != nil {
		s.flusher.Flush()
	}
	return true
}

func (s *humanEventStream) writeEvent(event string, payload any) bool {
	if s.sse != nil {
		return s.sse.writeEvent(event, "", payload)
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	if _, err := fmt.Fprintf(s.writer, "event: %s\ndata: %s\n\n", event, encoded); err != nil {
		return false
	}
	return s.flush()
}

// writeInvalidation forwards a hint of the Human's Space; a Room that no
// longer exists has no Tenant and is skipped.
func (s *humanEventStream) writeInvalidation(hint realtime.Invalidation) bool {
	if hint.TenantID == "" || hint.TenantID != s.tenantID {
		return true
	}
	if hint.Resource == realtime.InvalidateMeetings {
		if s.accountID == "" || hint.ID != s.accountID {
			return true
		}
		hint.ID = s.tenantID
	}
	return s.writeEvent("resource.invalidated", resourceInvalidatedEvent{
		TenantID: hint.TenantID, Resource: hint.Resource, ID: hint.ID, RoomSeq: hint.RoomSeq,
	})
}

func (s *humanEventStream) writeRoomResync(event roomResyncEvent) bool {
	return s.writeEvent("room.resync", event)
}

func (s *humanEventStream) writeResync(reason string) bool {
	raw := fmt.Sprintf("event: stream.resync\ndata: {\"reason\":%q}\n\n", reason)
	if s.sse != nil {
		return s.sse.writeRaw(raw)
	}
	if _, err := io.WriteString(s.writer, raw); err != nil {
		return false
	}
	return s.flush()
}
