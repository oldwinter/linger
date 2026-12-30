package state

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

type slowRoomBUpsertStateDB struct {
	cache.DB
	blockRoomB   atomic.Bool
	writeEntered chan struct{}
	releaseWrite chan struct{}
	writeOnce    sync.Once
}

func (w *slowRoomBUpsertStateDB) Transaction(ctx context.Context, stmts []cache.Statement) error {
	if w.blockRoomB.Load() {
		for _, stmt := range stmts {
			if strings.Contains(stmt.SQL, "INSERT INTO messages") && len(stmt.Args) >= 2 && stmt.Args[1] == "room_b" {
				if w.blockRoomB.Swap(false) {
					w.writeOnce.Do(func() { close(w.writeEntered) })
					select {
					case <-w.releaseWrite:
					case <-ctx.Done():
						return ctx.Err()
					}
				}
				break
			}
		}
	}
	return w.DB.Transaction(ctx, stmts)
}

func TestRetractionPublishesTombstoneAndBlocksOnlineSendWhileSlowEmbedderHoldsCacheWriteMu(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	writeEntered := make(chan struct{})
	releaseWrite := make(chan struct{})
	freeWrite := sync.OnceFunc(func() { close(releaseWrite) })
	t.Cleanup(freeWrite)

	var wrappedDB atomic.Pointer[slowRoomBUpsertStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &slowRoomBUpsertStateDB{
			DB:           db,
			writeEntered: writeEntered,
			releaseWrite: releaseWrite,
		}
		wrappedDB.Store(w)
		return w, nil
	}

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	cs := st.Cache()
	if cs == nil {
		t.Fatal("expected SQLite cache store")
	}

	quote := InlineQuote{
		MessageID:  "msg_q",
		Text:       "> Alice:\n> Secret quote in room A",
		SourceText: "> Alice:\n> Secret quote in room A",
	}

	// Queue an offline pure-quote row for room_a so we verify Phase 1 scrubs
	// both tombstones and outbox_queue without waiting on room_b's cacheWriteMu.RLock.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_a", quote.Text, nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("offline enqueue room_a: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	dbWrapper.blockRoomB.Store(true)

	phase1Done := make(chan struct{})
	var phase1Once sync.Once
	st.mu.Lock()
	st.testAfterRetractionPhase1 = func(roomID string) {
		if roomID == "room_a" {
			phase1Once.Do(func() { close(phase1Done) })
		}
	}
	st.mu.Unlock()
	t.Cleanup(func() {
		st.mu.Lock()
		st.testAfterRetractionPhase1 = nil
		st.mu.Unlock()
	})

	// Hold cacheWriteMu.RLock() via slow room_b SQLite message upsert.
	seq1 := int64(1)
	roomBMsg := api.Message{
		ID:         "msg_room_b_1",
		RoomID:     "room_b",
		RoomSeq:    &seq1,
		RawMessage: "Slow room B message",
		CreatedAt:  time.Now().UTC(),
	}
	writeErrCh := make(chan error, 1)
	go func() {
		writeErrCh <- st.writeRoomMessagesToCache(ctx, st.OutboxSession(), cs, "room_b", []api.Message{roomBMsg})
	}()
	select {
	case <-writeEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for slow room_b upsert to acquire cacheWriteMu.RLock")
	}

	// Start RetractRoomMessage on room_a while room_b holds cacheWriteMu.RLock().
	// Phase 1 MUST publish tombstones and scrub outbox_queue immediately.
	evCh := make(chan RetractedMessageEvent, 1)
	go func() {
		evCh <- st.RetractRoomMessage(ctx, "room_a", "msg_q")
	}()
	select {
	case <-phase1Done:
	case <-ctx.Done():
		freeWrite()
		<-writeErrCh
		<-evCh
		t.Fatal("RetractRoomMessage Phase 1 blocked behind room_b cacheWriteMu.RLock")
	}

	// BEFORE unblocking room_b, attempt an online send of quote Q in room_a.
	// It must fail closed immediately with 0 POSTs and ErrQuotedMessageWithdrawn.
	const postEndpoint = "POST /v0/rooms/room_a/messages"
	postsBefore := countEndpointHits(srv, postEndpoint)
	_, sendErr := st.SendMessageWithOptions(ctx, "room_a", quote.Text, nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{quote},
	})
	if !errors.Is(sendErr, ErrQuotedMessageWithdrawn) {
		freeWrite()
		<-writeErrCh
		<-evCh
		t.Fatalf("expected ErrQuotedMessageWithdrawn while room_b held cacheWriteMu.RLock, got %v", sendErr)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 0 {
		freeWrite()
		<-writeErrCh
		<-evCh
		t.Fatalf("expected 0 POSTs to room_a after Phase 1 tombstone publication, got %d", got)
	}
	if rows, err := cs.ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
		freeWrite()
		<-writeErrCh
		<-evCh
		t.Fatalf("expected room_a outbox already scrubbed in Phase 1, got len=%d err=%v", len(rows), err)
	}

	// Release room_b and verify Phase 2 completes cleanly.
	freeWrite()
	if wErr := <-writeErrCh; wErr != nil {
		t.Fatalf("writeRoomMessagesToCache room_b: %v", wErr)
	}
	ev := <-evCh
	if ev.OutboxDroppedCount != 1 || ev.CacheScrubError != "" {
		t.Fatalf("unexpected retraction event after Phase 2: %+v", ev)
	}
}

type gatedInsertStateDB struct {
	cache.DB
	armInsert     atomic.Bool
	insertEntered chan struct{}
	releaseInsert chan struct{}
	insertOnce    sync.Once
}

func (g *gatedInsertStateDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "INTO outbox_queue") && g.armInsert.Load() {
		g.insertOnce.Do(func() { close(g.insertEntered) })
		select {
		case <-g.releaseInsert:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return g.DB.Execute(ctx, sql, args...)
}

func TestLateEnqueueAfterPreFirstSSERecoveryDrainsWithoutStranding(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	releaseSSE := make(chan struct{})
	freeSSE := sync.OnceFunc(func() { close(releaseSSE) })
	t.Cleanup(freeSSE)

	var gateMe atomic.Bool
	meEntered := make(chan struct{})
	releaseMe := make(chan struct{})
	freeMe := sync.OnceFunc(func() { close(releaseMe) })
	t.Cleanup(freeMe)
	var meOnce sync.Once

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/events" {
			select {
			case <-releaseSSE:
			case <-r.Context().Done():
				return
			}
		}
		if r.Method == http.MethodGet && r.URL.Path == "/v0/me" && gateMe.Load() {
			meOnce.Do(func() { close(meEntered) })
			select {
			case <-releaseMe:
			case <-r.Context().Done():
				return
			}
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	insertEntered := make(chan struct{})
	releaseInsert := make(chan struct{})
	freeInsert := sync.OnceFunc(func() { close(releaseInsert) })
	t.Cleanup(freeInsert)

	var wrappedDB atomic.Pointer[gatedInsertStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &gatedInsertStateDB{
			DB:            db,
			insertEntered: insertEntered,
			releaseInsert: releaseInsert,
		}
		wrappedDB.Store(w)
		return w, nil
	}

	notifyCh := make(chan struct{}, 1)
	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
		CacheOpener: opener,
		OnNotify: func() {
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
	})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains initial: %v", err)
	}

	waitSSEState := func(want realtime.StreamState) {
		t.Helper()
		for st.Snapshot().SSEState != want {
			select {
			case <-notifyCh:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for SSEState=%q (got %q)", want, st.Snapshot().SSEState)
			}
		}
	}

	// First /v0/events is still held; go offline -> SSE pauses.
	st.SetOnline(false)
	waitSSEState(realtime.StatePaused)

	// Block reconnect verification (/v0/me) and gate the offline EnqueueOutbox INSERT.
	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	gateMe.Store(true)
	dbWrapper.armInsert.Store(true)

	const postEndpoint = "POST /v0/rooms/room_general/messages"
	postsBefore := countEndpointHits(srv, postEndpoint)

	st.SetOnline(true)
	select {
	case <-meEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for reconnect verification /v0/me")
	}

	// Start SendMessage while workspace is still unverified; it takes the offline
	// outbox path and pauses at INSERT INTO outbox_queue.
	sendErrCh := make(chan error, 1)
	go func() {
		_, sErr := st.SendMessage(ctx, "room_general", "late queued message", nil, nil)
		sendErrCh <- sErr
	}()
	select {
	case <-insertEntered:
	case sErr := <-sendErrCh:
		t.Fatalf("SendMessage finished before reaching gated INSERT: err=%v", sErr)
	case <-ctx.Done():
		t.Fatal("timed out waiting for SendMessage offline INSERT")
	}

	// Allow verification + its tracked drain to finish on the empty outbox queue.
	gateMe.Store(false)
	freeMe()
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after verification: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 0 {
		t.Fatalf("expected 0 POSTs before late INSERT committed, got %d", got)
	}

	// Commit the late INSERT and let the first /v0/events stream connect.
	dbWrapper.armInsert.Store(false)
	freeInsert()
	if sErr := <-sendErrCh; sErr != nil {
		t.Fatalf("SendMessage returned error after late INSERT commit: %v", sErr)
	}

	freeSSE()
	waitSSEState(realtime.StateConnected)
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after late enqueue drain: %v", err)
	}

	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 1 {
		t.Fatalf("late offline enqueue was stranded: got %d POSTs, want 1", got)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 0 {
		t.Fatalf("expected 0 queued rows after recovery drain, got len=%d err=%v", len(rows), err)
	}
}

type liveDropAckFailDB struct {
	cache.DB
	getCount       atomic.Int32
	triggerOnGetN  atomic.Int32
	onGetTriggered func()
	failAck        atomic.Bool
	ackErr         error
}

func (d *liveDropAckFailDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") {
		n := d.getCount.Add(1)
		if target := d.triggerOnGetN.Load(); target > 0 && n == target && d.onGetTriggered != nil {
			d.onGetTriggered()
		}
	}
	return d.DB.Query(ctx, sql, args...)
}

func (d *liveDropAckFailDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "DELETE FROM outbox_queue") && d.failAck.Load() {
		return d.ackErr
	}
	return d.DB.Execute(ctx, sql, args...)
}

func TestPreflightPreservesPausedMarkerWhenLiveShouldDropRowFailsAckOutbox(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	onlineID, _ := srv.UseDuplicateNamedComputers()

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:         "msg_1",
				TenantID:   "ten_1",
				RoomID:     "room_general",
				RawMessage: "Live paused pure quote.",
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	injectedAckErr := errors.New("sqlite delete failed")
	var wrappedDB atomic.Pointer[liveDropAckFailDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &liveDropAckFailDB{DB: db, ackErr: injectedAckErr}
		wrappedDB.Store(w)
		return w, nil
	}

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> Live paused pure quote.",
		SourceText: "> Alice:\n> Live paused pure quote.",
	}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", quote.Text, nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
		InlineQuotes:     []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}

	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	if sent, drainErr := st.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
		t.Fatalf("expected initial target pause, got sent=%d err=%v", sent, drainErr)
	}

	items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 paused outbox item, got len=%d err=%v", len(items), err)
	}
	pausedID := items[0].ID
	if !st.HasPausedTargetOutboxItem(pausedID) {
		t.Fatalf("expected pausedTargetOutbox marker for id=%d", pausedID)
	}

	// Inject the tombstone right as preflightOutboxTargetComputer reads the live
	// SQLite row (2nd GetOutboxItem in DrainMessageOutbox: 1st is post-GetMessage,
	// 2nd is inside preflightOutboxTargetComputer) while failing AckOutbox DELETE.
	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	dbWrapper.getCount.Store(0)
	dbWrapper.onGetTriggered = func() {
		st.mu.Lock()
		st.recordRetractedIDLocked("room_general", quote.MessageID)
		st.mu.Unlock()
	}
	dbWrapper.triggerOnGetN.Store(2)
	dbWrapper.failAck.Store(true)

	_, failErr := st.DrainMessageOutbox(ctx)
	if !errors.Is(failErr, injectedAckErr) {
		t.Fatalf("expected injectedAckErr from failed AckOutbox, got %v", failErr)
	}
	if _, exists, gErr := st.Cache().GetOutboxItem(ctx, pausedID); gErr != nil || !exists {
		t.Fatalf("expected SQLite row preserved after failed AckOutbox (exists=%v err=%v)", exists, gErr)
	}
	if !st.HasPausedTargetOutboxItem(pausedID) {
		t.Fatalf("pausedTargetOutbox marker was cleared prematurely before AckOutbox succeeded")
	}

	// Once AckOutbox succeeds, both the SQLite row and paused marker clear cleanly.
	dbWrapper.triggerOnGetN.Store(0)
	dbWrapper.failAck.Store(false)
	_, okErr := st.DrainMessageOutbox(ctx)
	if !errors.Is(okErr, cache.ErrPermanentOutboxFailure) || !strings.Contains(okErr.Error(), ErrQuotedMessageWithdrawn.Error()) {
		t.Fatalf("expected permanent ErrQuotedMessageWithdrawn after AckOutbox recovery, got %v", okErr)
	}
	if _, exists, gErr := st.Cache().GetOutboxItem(ctx, pausedID); gErr != nil || exists {
		t.Fatalf("expected SQLite row deleted after AckOutbox succeeded (exists=%v err=%v)", exists, gErr)
	}
	if st.HasPausedTargetOutboxItem(pausedID) || st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("expected pausedTargetOutbox cleared after AckOutbox succeeded (has=%v count=%d)",
			st.HasPausedTargetOutboxItem(pausedID), st.PausedTargetOutboxCount())
	}

	// Also verify the pauseTargetComputerOutboxItem live-shouldDrop path preserves an
	// existing paused marker until AckOutbox succeeds.
	st.mu.Lock()
	st.retractedMessages = map[string]map[string]bool{}
	st.retractedRoomOrder = map[string][]string{}
	st.retractedOrder = nil
	st.retractedTotal = 0
	st.online = false
	st.mu.Unlock()
	srv.SetComputerStatus(onlineID, "online", false)
	st.SetCachedComputersForTest([]api.LocalComputer{{ComputerID: onlineID, DisplayName: "MacBook Pro", Status: "online"}}, true)
	if _, err := st.SendMessageWithOptions(ctx, "room_general", quote.Text, nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
		InlineQuotes:     []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("offline enqueue second item: %v", err)
	}
	items2, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items2) != 1 {
		t.Fatalf("expected 1 queued item, got len=%d err=%v", len(items2), err)
	}
	id2 := items2[0].ID
	st.recordPausedTargetOutbox(st.OutboxSession(), id2, pausedOutboxMarker{
		roomID:           "room_general",
		targetComputerID: onlineID,
		code:             api.ErrCodeTargetComputerOffline,
		persisted:        false,
	})
	st.mu.Lock()
	st.recordRetractedIDLocked("room_general", quote.MessageID)
	st.mu.Unlock()
	var firstTargetErr error
	var pl2 messageOutboxPayload
	_ = json.Unmarshal([]byte(items2[0].PayloadJSON), &pl2)
	pauseErr := st.pauseTargetComputerOutboxItem(ctx, st.OutboxSession(), items2[0], "room_general", pl2, api.ErrCodeTargetComputerOffline, nil, &firstTargetErr)
	if !errors.Is(pauseErr, cache.ErrPermanentOutboxFailure) || !strings.Contains(pauseErr.Error(), ErrQuotedMessageWithdrawn.Error()) {
		t.Fatalf("expected permanent ErrQuotedMessageWithdrawn from pauseTargetComputerOutboxItem on live shouldDrop row, got %v", pauseErr)
	}
	if !st.HasPausedTargetOutboxItem(id2) {
		t.Fatalf("pauseTargetComputerOutboxItem cleared pausedTargetOutbox prematurely while SQLite row %d was still live", id2)
	}
}

func TestMixedQuoteRetractedDuringListLocalComputersSendsSurvivingUserText(t *testing.T) {
	t.Parallel()

	t.Run("single-quote-retracted-during-roster-sends-sanitized-text", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		onlineID, _ := srv.UseDuplicateNamedComputers()

		var gateRoster atomic.Bool
		rosterEntered := make(chan struct{})
		releaseRoster := make(chan struct{})
		freeRoster := sync.OnceFunc(func() { close(releaseRoster) })
		t.Cleanup(freeRoster)
		var rosterOnce sync.Once

		var postedMu sync.Mutex
		var postedBodies []string

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID:         "msg_1",
					TenantID:   "ten_1",
					RoomID:     "room_general",
					RawMessage: "SECRET_MIXED_ROSTER",
				})
				return
			}
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") && gateRoster.Load() {
				rosterOnce.Do(func() { close(rosterEntered) })
				select {
				case <-releaseRoster:
				case <-r.Context().Done():
					return
				}
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				raw, _ := io.ReadAll(r.Body)
				postedMu.Lock()
				postedBodies = append(postedBodies, string(raw))
				postedMu.Unlock()
				r.Body = io.NopCloser(strings.NewReader(string(raw)))
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		quote := InlineQuote{
			MessageID:  "msg_1",
			Text:       "> Alice:\n> SECRET_MIXED_ROSTER",
			SourceText: "> Alice:\n> SECRET_MIXED_ROSTER",
		}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", quote.Text+"\n\nkeep my text", nil, nil, SendMessageOptions{
			TargetComputerID: onlineID,
			InlineQuotes:     []InlineQuote{quote},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}

		// Target computer stays online; gate ListLocalComputers during drain.
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()
		gateRoster.Store(true)

		type drainResult struct {
			sent int
			err  error
		}
		drainCh := make(chan drainResult, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainResult{sent: sent, err: dErr}
		}()
		select {
		case <-rosterEntered:
		case <-ctx.Done():
			t.Fatal("timed out waiting for ListLocalComputers preflight")
		}

		// Retract msg_1 while ListLocalComputers is in flight -> SQLite retains "keep my text".
		ev := st.RetractRoomMessage(ctx, "room_general", "msg_1")
		if ev.OutboxUpdatedCount != 1 || ev.OutboxDroppedCount != 0 {
			freeRoster()
			<-drainCh
			t.Fatalf("expected sanitized mixed row (updated=1 dropped=0), got %+v", ev)
		}
		midRows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(midRows) != 1 {
			freeRoster()
			<-drainCh
			t.Fatalf("expected 1 sanitized outbox row in SQLite, got len=%d err=%v", len(midRows), err)
		}
		var midPl messageOutboxPayload
		if err := json.Unmarshal([]byte(midRows[0].PayloadJSON), &midPl); err != nil {
			freeRoster()
			<-drainCh
			t.Fatalf("unmarshal sanitized payload: %v", err)
		}
		if midPl.RawMessage != "keep my text" || len(midPl.InlineQuotes) != 0 {
			freeRoster()
			<-drainCh
			t.Fatalf("unexpected sanitized SQLite payload: %+v", midPl)
		}

		// Release ListLocalComputers (target online) -> drain MUST send "keep my text".
		freeRoster()
		res := <-drainCh
		if res.sent != 1 || res.err != nil {
			t.Fatalf("expected sanitized surviving text sent (sent=1 err=nil), got sent=%d err=%v", res.sent, res.err)
		}

		postedMu.Lock()
		bodies := append([]string(nil), postedBodies...)
		postedMu.Unlock()
		if len(bodies) != 1 {
			t.Fatalf("expected 1 POST with surviving user text, got %d (%v)", len(bodies), bodies)
		}
		if strings.Contains(bodies[0], "SECRET_MIXED_ROSTER") || !strings.Contains(bodies[0], "keep my text") {
			t.Fatalf("POST leaked withdrawn quote or lost surviving text: %s", bodies[0])
		}
		if srv.LastCreateMessageTargetID != onlineID {
			t.Fatalf("expected target_computer_id=%q preserved, got %q", onlineID, srv.LastCreateMessageTargetID)
		}
		if afterRows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(afterRows) != 0 {
			t.Fatalf("expected 0 queued rows after clean send, got len=%d err=%v", len(afterRows), err)
		}
	})

	t.Run("stacked-quotes-rebind-fresh-sendCtx-to-surviving-quote-ref", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		onlineID, _ := srv.UseDuplicateNamedComputers()

		var gateRoster atomic.Bool
		rosterEntered := make(chan struct{})
		releaseRoster := make(chan struct{})
		freeRoster := sync.OnceFunc(func() { close(releaseRoster) })
		t.Cleanup(freeRoster)
		var rosterOnce sync.Once

		post1Entered := make(chan struct{})
		post1Canceled := make(chan struct{})
		var post1EnterOnce, post1CancelOnce sync.Once
		var postCount atomic.Int32
		var postMu sync.Mutex
		var post1Body, post2Body string

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && (r.URL.Path == "/v0/rooms/room_general/messages/msg_1" || r.URL.Path == "/v0/rooms/room_general/messages/msg_2") {
				id := "msg_1"
				raw := "FIRST_SECRET"
				if strings.HasSuffix(r.URL.Path, "/msg_2") {
					id = "msg_2"
					raw = "SECOND_SECRET"
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID:         id,
					TenantID:   "ten_1",
					RoomID:     "room_general",
					RawMessage: raw,
				})
				return
			}
			if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") && gateRoster.Load() {
				rosterOnce.Do(func() { close(rosterEntered) })
				select {
				case <-releaseRoster:
				case <-r.Context().Done():
					return
				}
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				rawBody, _ := io.ReadAll(r.Body)
				attempt := postCount.Add(1)
				if attempt == 1 {
					postMu.Lock()
					post1Body = string(rawBody)
					postMu.Unlock()
					post1EnterOnce.Do(func() { close(post1Entered) })
					<-r.Context().Done()
					post1CancelOnce.Do(func() { close(post1Canceled) })
					return
				}
				postMu.Lock()
				post2Body = string(rawBody)
				postMu.Unlock()
				r.Body = io.NopCloser(strings.NewReader(string(rawBody)))
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> FIRST_SECRET", SourceText: "> Alice:\n> FIRST_SECRET"}
		q2 := InlineQuote{MessageID: "msg_2", Text: "> Bob:\n> SECOND_SECRET", SourceText: "> Bob:\n> SECOND_SECRET"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", q1.Text+"\n\n"+q2.Text+"\n\nkeep my text", nil, nil, SendMessageOptions{
			TargetComputerID: onlineID,
			InlineQuotes:     []InlineQuote{q1, q2},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}

		st.mu.Lock()
		st.online = true
		st.mu.Unlock()
		gateRoster.Store(true)

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sent, err: dErr}
		}()
		select {
		case <-rosterEntered:
		case <-ctx.Done():
			t.Fatal("timed out waiting for ListLocalComputers")
		}

		// Retract first quote during ListLocalComputers; second quote + text survive.
		st.RetractRoomMessage(ctx, "room_general", "msg_1")
		freeRoster()

		select {
		case <-post1Entered:
		case res := <-drainCh:
			t.Fatalf("DrainMessageOutbox exited before CreateMessage with surviving quote q2: sent=%d err=%v", res.sent, res.err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for CreateMessage with surviving quote q2")
		}

		// Retract surviving quote msg_2 during CreateMessage -> fresh sendCtx MUST cancel POST 1,
		// then reconcile the surviving user text and deliver POST 2 without losing "keep my text".
		st.RetractRoomMessage(ctx, "room_general", "msg_2")
		select {
		case <-post1Canceled:
		case <-ctx.Done():
			t.Fatal("re-bound sendCtx did not cancel in-flight CreateMessage when surviving quote msg_2 was retracted")
		}

		res := <-drainCh
		if res.err != nil || res.sent != 1 {
			t.Fatalf("expected surviving user text delivered after stacked quote retraction (sent=1, err=nil), got sent=%d err=%v", res.sent, res.err)
		}
		postMu.Lock()
		gotPost1, gotPost2 := post1Body, post2Body
		postMu.Unlock()
		if strings.Contains(gotPost1, "FIRST_SECRET") || !strings.Contains(gotPost1, "SECOND_SECRET") {
			t.Fatalf("unexpected canceled POST 1 payload: %q", gotPost1)
		}
		if strings.Contains(gotPost2, "FIRST_SECRET") || strings.Contains(gotPost2, "SECOND_SECRET") {
			t.Fatalf("rebound POST 2 leaked withdrawn quote text: %q", gotPost2)
		}
		if !strings.Contains(gotPost2, "keep my text") {
			t.Fatalf("rebound POST 2 dropped surviving user text: %q", gotPost2)
		}
		if srv.LastCreateMessageTargetID != onlineID {
			t.Fatalf("expected target_computer_id=%q preserved on rebound POST 2, got %q", onlineID, srv.LastCreateMessageTargetID)
		}
		if afterRows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(afterRows) != 0 {
			t.Fatalf("expected 0 queued rows after clean surviving send, got len=%d err=%v", len(afterRows), err)
		}
	})

	t.Run("stacked-retractions-exceeding-rebind-cap-preserve-surviving-row", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		postEntered := make(chan int, 8)
		postCanceled := make(chan int, 8)
		var postCount atomic.Int32

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v0/rooms/room_general/messages/msg_cap_") {
				id := strings.TrimPrefix(r.URL.Path, "/v0/rooms/room_general/messages/")
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID:         id,
					TenantID:   "ten_1",
					RoomID:     "room_general",
					RawMessage: "SECRET_" + id,
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				_, _ = io.ReadAll(r.Body)
				attempt := int(postCount.Add(1))
				postEntered <- attempt
				<-r.Context().Done()
				postCanceled <- attempt
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		const quoteTotal = maxOutboxPostRetractionRebinds + 1
		quotes := make([]InlineQuote, 0, quoteTotal)
		var bodyParts []string
		for i := 1; i <= quoteTotal; i++ {
			id := fmt.Sprintf("msg_cap_%d", i)
			qText := fmt.Sprintf("> User%d:\n> SECRET_%s", i, id)
			quotes = append(quotes, InlineQuote{MessageID: id, Text: qText, SourceText: qText})
			bodyParts = append(bodyParts, qText)
		}
		bodyParts = append(bodyParts, "keep beyond cap")

		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", strings.Join(bodyParts, "\n\n"), nil, nil, SendMessageOptions{
			InlineQuotes: quotes,
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sent, err: dErr}
		}()

		for i := 1; i <= quoteTotal; i++ {
			select {
			case got := <-postEntered:
				if got != i {
					t.Fatalf("expected POST attempt %d, got %d", i, got)
				}
			case res := <-drainCh:
				t.Fatalf("drain exited early on attempt %d: sent=%d err=%v", i, res.sent, res.err)
			case <-ctx.Done():
				t.Fatalf("timed out waiting for POST attempt %d", i)
			}
			st.RetractRoomMessage(ctx, "room_general", fmt.Sprintf("msg_cap_%d", i))
			select {
			case <-postCanceled:
			case <-ctx.Done():
				t.Fatalf("POST attempt %d was not canceled by retraction", i)
			}
		}

		res := <-drainCh
		if res.sent != 0 || res.err != nil {
			t.Fatalf("expected non-destructive skip after cap exhaustion (sent=0, err=nil), got sent=%d err=%v", res.sent, res.err)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("rebind cap exhaustion ACK-deleted surviving user row: len=%d err=%v", len(rows), err)
		}
		if rows[0].Attempts != 0 {
			t.Fatalf("rebind cap exhaustion penalized Attempts=%d, want 0", rows[0].Attempts)
		}
		if !strings.Contains(rows[0].PayloadJSON, "keep beyond cap") || strings.Contains(rows[0].PayloadJSON, "SECRET_") {
			t.Fatalf("unexpected surviving sanitized row payload: %s", rows[0].PayloadJSON)
		}
	})
}

type failGetOutboxStateDB struct {
	cache.DB
	failGet atomic.Bool
	getErr  error
}

func (f *failGetOutboxStateDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") && f.failGet.Load() {
		return cache.Rows{}, f.getErr
	}
	return f.DB.Query(ctx, sql, args...)
}

func TestPreflightAndPauseFailClosedOnGetOutboxItemErrorAfterTombstoneEviction(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	onlineID, _ := srv.UseDuplicateNamedComputers()

	var gateRoster atomic.Bool
	rosterEntered := make(chan struct{})
	releaseRoster := make(chan struct{})
	freeRoster := sync.OnceFunc(func() { close(releaseRoster) })
	t.Cleanup(freeRoster)
	var rosterOnce sync.Once

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:         "msg_1",
				TenantID:   "ten_1",
				RoomID:     "room_general",
				RawMessage: "EVICTED_SECRET",
			})
			return
		}
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") && gateRoster.Load() {
			rosterOnce.Do(func() { close(rosterEntered) })
			select {
			case <-releaseRoster:
			case <-r.Context().Done():
				return
			}
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	injectedReadErr := errors.New("sqlite outbox read failed")
	var wrappedDB atomic.Pointer[failGetOutboxStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &failGetOutboxStateDB{DB: db, getErr: injectedReadErr}
		wrappedDB.Store(w)
		return w, nil
	}

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> EVICTED_SECRET",
		SourceText: "> Alice:\n> EVICTED_SECRET",
	}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", quote.Text, nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
		InlineQuotes:     []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.SetDraftFor(ctx, "room_general", "")

	// Computer goes offline on server while cached roster is still online -> hits ListLocalComputers.
	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	gateRoster.Store(true)

	drainErrCh := make(chan error, 1)
	go func() {
		_, dErr := st.DrainMessageOutbox(ctx)
		drainErrCh <- dErr
	}()
	select {
	case <-rosterEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for ListLocalComputers")
	}

	// Retract msg_1 (deletes SQLite row), then evict msg_1's bounded tombstone via 520 withdrawals.
	ev := st.RetractRoomMessage(ctx, "room_general", "msg_1")
	if ev.OutboxDroppedCount != 1 {
		freeRoster()
		<-drainErrCh
		t.Fatalf("expected OutboxDroppedCount=1, got %+v", ev)
	}
	evictIDs := make([]string, 0, maxRetractedPerRoom+8)
	for i := 0; i < maxRetractedPerRoom+8; i++ {
		evictIDs = append(evictIDs, fmt.Sprintf("msg_evict_%04d", i))
	}
	st.RetractRoomMessages(ctx, "room_general", evictIDs)
	if slices.Contains(st.RetractedMessageIDs("room_general"), "msg_1") {
		freeRoster()
		<-drainErrCh
		t.Fatal("expected msg_1 tombstone to be evicted after 520 withdrawals")
	}

	// Fail the next GetOutboxItem read inside pauseTargetComputerOutboxItem.
	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	dbWrapper.failGet.Store(true)
	freeRoster()

	drainErr := <-drainErrCh
	if !errors.Is(drainErr, injectedReadErr) {
		t.Fatalf("expected fail-closed injectedReadErr on GetOutboxItem error, got %v", drainErr)
	}
	if api.IsTargetComputerError(drainErr) {
		t.Fatalf("must not convert GetOutboxItem failure into TargetComputerError: %v", drainErr)
	}

	dbWrapper.failGet.Store(false)
	if rows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
		t.Fatalf("expected 0 SQLite outbox rows, got len=%d err=%v", len(rows), err)
	}
	if st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("leaked phantom pausedTargetOutbox marker on GetOutboxItem error: count=%d", st.PausedTargetOutboxCount())
	}
	if got := st.GetDraft("room_general"); got != "" {
		t.Fatalf("resurrected withdrawn quote into RAM roomDrafts on GetOutboxItem error: %q", got)
	}
	if meta := st.GetDraftMeta("room_general"); meta.TargetComputerID != "" || meta.ReplyToID != "" || len(meta.InlineQuotes) != 0 {
		t.Fatalf("resurrected withdrawn draft meta on GetOutboxItem error: %+v", meta)
	}
	if drafts, err := st.Cache().ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
		t.Fatalf("resurrected withdrawn draft into SQLite room_draft_meta on GetOutboxItem error: %+v err=%v", drafts, err)
	}

	// Also verify preflightOutboxTargetComputer fails closed on GetOutboxItem error.
	var firstTargetErr error
	pl := messageOutboxPayload{
		CreateMessageRequest:   api.CreateMessageRequest{RawMessage: "Paused prompt", TargetComputerID: onlineID},
		TargetRevalidationCode: api.ErrCodeTargetComputerOffline,
	}
	dbWrapper.failGet.Store(true)
	pfErr := st.preflightOutboxTargetComputer(ctx, st.OutboxSession(), cache.OutboxItem{ID: 999}, "room_general", &pl, &firstTargetErr, nil, nil)
	dbWrapper.failGet.Store(false)
	if !errors.Is(pfErr, injectedReadErr) {
		t.Fatalf("expected preflightOutboxTargetComputer to fail closed with injectedReadErr, got %v", pfErr)
	}
	if firstTargetErr != nil || st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("preflightOutboxTargetComputer mutated state on GetOutboxItem error: firstTargetErr=%v paused=%d",
			firstTargetErr, st.PausedTargetOutboxCount())
	}
}

type gatedGetOutboxStateDB struct {
	cache.DB
	armGet     atomic.Bool
	getEntered chan struct{}
	releaseGet chan struct{}
	getOnce    sync.Once
}

func (g *gatedGetOutboxStateDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") && g.armGet.Load() {
		g.getOnce.Do(func() { close(g.getEntered) })
		select {
		case <-g.releaseGet:
		case <-ctx.Done():
			return cache.Rows{}, ctx.Err()
		}
	}
	return g.DB.Query(ctx, sql, args...)
}

func TestRevalidatePausedTargetOutboxSerializesWithDrainAndRechecksLiveCode(t *testing.T) {
	t.Parallel()

	t.Run("standalone-revalidate-serializes-under-messageDrainMu", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		onlineID, _ := srv.UseDuplicateNamedComputers()

		getEntered := make(chan struct{})
		releaseGet := make(chan struct{})
		freeGet := sync.OnceFunc(func() { close(releaseGet) })
		t.Cleanup(freeGet)

		var wrappedDB atomic.Pointer[gatedGetOutboxStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &gatedGetOutboxStateDB{
				DB:         db,
				getEntered: getEntered,
				releaseGet: releaseGet,
			}
			wrappedDB.Store(w)
			return w, nil
		}

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "Paused targeted task", nil, nil, SendMessageOptions{
			TargetComputerID: onlineID,
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}

		srv.SetComputerStatus(onlineID, "offline", false)
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()
		if sent, drainErr := st.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
			t.Fatalf("expected initial target pause, got sent=%d err=%v", sent, drainErr)
		}

		items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(items) != 1 {
			t.Fatalf("expected 1 paused outbox item, got len=%d err=%v", len(items), err)
		}
		pausedID := items[0].ID

		// Bring computer back online and gate DrainMessageOutbox on its live-row GetOutboxItem read.
		srv.SetComputerStatus(onlineID, "online", false)
		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.armGet.Store(true)

		drainErrCh := make(chan error, 1)
		go func() {
			_, dErr := st.DrainMessageOutbox(ctx)
			drainErrCh <- dErr
		}()
		select {
		case <-getEntered:
		case <-ctx.Done():
			t.Fatal("timed out waiting for DrainMessageOutbox live-row GetOutboxItem read")
		}

		// Launch standalone RevalidatePausedTargetOutboxForComputer while drain holds messageDrainMu.
		revalAtLock := make(chan struct{})
		var revalOnce sync.Once
		st.mu.Lock()
		st.testBeforeRevalidateDrainMuLock = func() {
			revalOnce.Do(func() { close(revalAtLock) })
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testBeforeRevalidateDrainMuLock = nil
			st.mu.Unlock()
		})

		type revalResult struct {
			count int
			err   error
		}
		revalCh := make(chan revalResult, 1)
		go func() {
			n, rErr := st.RevalidatePausedTargetOutboxForComputer(ctx, "room_general", onlineID, nil)
			revalCh <- revalResult{count: n, err: rErr}
		}()
		select {
		case <-revalAtLock:
		case res := <-revalCh:
			freeGet()
			<-drainErrCh
			t.Fatalf("RevalidatePausedTargetOutboxForComputer finished before reaching messageDrainMu: %+v", res)
		case <-ctx.Done():
			freeGet()
			<-drainErrCh
			t.Fatal("timed out waiting for RevalidatePausedTargetOutboxForComputer to reach messageDrainMu")
		}
		select {
		case res := <-revalCh:
			freeGet()
			<-drainErrCh
			t.Fatalf("RevalidatePausedTargetOutboxForComputer bypassed messageDrainMu while drain held live read: %+v", res)
		default:
		}

		// Release the drain read; revalidation must then execute cleanly with zero SQLite/marker divergence.
		dbWrapper.armGet.Store(false)
		freeGet()
		<-drainErrCh
		revalRes := <-revalCh
		if revalRes.err != nil || revalRes.count != 1 {
			t.Fatalf("expected revalidated=1 err=nil, got %+v", revalRes)
		}

		liveItem, exists, gErr := st.Cache().GetOutboxItem(ctx, pausedID)
		if gErr != nil || !exists {
			t.Fatalf("expected revalidated SQLite row present (exists=%v err=%v)", exists, gErr)
		}
		var livePl messageOutboxPayload
		if err := json.Unmarshal([]byte(liveItem.PayloadJSON), &livePl); err != nil {
			t.Fatalf("unmarshal live payload: %v", err)
		}
		if livePl.TargetRevalidationCode != "" {
			t.Fatalf("expected SQLite TargetRevalidationCode cleared, got %q", livePl.TargetRevalidationCode)
		}
		if st.HasPausedTargetOutboxItem(pausedID) || st.PausedTargetOutboxCount() != 0 {
			t.Fatalf("SQLite code cleared but pausedTargetOutbox diverged (has=%v count=%d)",
				st.HasPausedTargetOutboxItem(pausedID), st.PausedTargetOutboxCount())
		}

		if _, err := st.RefreshLocalComputers(ctx); err != nil {
			t.Fatalf("RefreshLocalComputers: %v", err)
		}
		sent, drainErr := st.DrainMessageOutbox(ctx)
		if drainErr != nil || sent != 1 {
			t.Fatalf("expected clean delivery after serialized revalidation, got sent=%d err=%v", sent, drainErr)
		}
		if rows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
			t.Fatalf("expected 0 outbox rows after delivery, got len=%d err=%v", len(rows), err)
		}
	})

	t.Run("preflight-rechecks-live-TargetRevalidationCode-before-recording-marker", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		onlineID, _ := srv.UseDuplicateNamedComputers()

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "Stale pause snapshot", nil, nil, SendMessageOptions{
			TargetComputerID: onlineID,
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}

		srv.SetComputerStatus(onlineID, "offline", false)
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()
		if sent, drainErr := st.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
			t.Fatalf("expected initial pause, got sent=%d err=%v", sent, drainErr)
		}

		items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(items) != 1 {
			t.Fatalf("expected 1 outbox row, got len=%d err=%v", len(items), err)
		}
		staleItem := items[0]
		var stalePl messageOutboxPayload
		if err := json.Unmarshal([]byte(staleItem.PayloadJSON), &stalePl); err != nil {
			t.Fatalf("unmarshal stale item: %v", err)
		}
		if stalePl.TargetRevalidationCode != api.ErrCodeTargetComputerOffline {
			t.Fatalf("expected stale snapshot to carry TARGET_COMPUTER_OFFLINE, got %q", stalePl.TargetRevalidationCode)
		}

		// Revalidate the row in SQLite + memory while computer is back online.
		srv.SetComputerStatus(onlineID, "online", false)
		if _, err := st.RefreshLocalComputers(ctx); err != nil {
			t.Fatalf("RefreshLocalComputers: %v", err)
		}
		if n, err := st.RevalidatePausedTargetOutboxForComputer(ctx, "room_general", onlineID, nil); err != nil || n != 1 {
			t.Fatalf("RevalidatePausedTargetOutboxForComputer: n=%d err=%v", n, err)
		}

		// Feed the stale paused snapshot into preflightOutboxTargetComputer; it must
		// re-read the live SQLite row, see TargetRevalidationCode == "", and NOT re-add a marker.
		var firstTargetErr error
		if err := st.preflightOutboxTargetComputer(ctx, st.OutboxSession(), staleItem, "room_general", &stalePl, &firstTargetErr, nil, nil); err != nil {
			t.Fatalf("expected preflightOutboxTargetComputer to honor live cleared code, got %v", err)
		}
		if firstTargetErr != nil || stalePl.TargetRevalidationCode != "" {
			t.Fatalf("expected cleared code and nil target error, got code=%q err=%v", stalePl.TargetRevalidationCode, firstTargetErr)
		}
		if st.HasPausedTargetOutboxItem(staleItem.ID) || st.PausedTargetOutboxCount() != 0 {
			t.Fatalf("preflight re-inserted stale pausedTargetOutbox marker: has=%v count=%d",
				st.HasPausedTargetOutboxItem(staleItem.ID), st.PausedTargetOutboxCount())
		}
	})
}

func TestRetractionPhase2ReorderedNeverResurrectsNewerRetractionInDraftOrRoomPreview(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, withSurvivingEarlierMsg bool) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		if cs == nil {
			t.Fatal("expected SQLite cache store")
		}

		baseTime := time.Date(2026, 12, 30, 3, 0, 0, 0, time.UTC)
		seq0, seq1, seq2 := int64(1), int64(2), int64(3)
		msgM0 := api.Message{
			ID:         "msg_m0",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq0,
			Author:     api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage: "Public surviving baseline",
			CreatedAt:  baseTime,
		}
		msgQ1 := api.Message{
			ID:         "msg_q1",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq1,
			Author:     api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage: "SECRET_Q1_BODY",
			CreatedAt:  baseTime.Add(time.Second),
		}
		msgQ2 := api.Message{
			ID:         "msg_q2",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq2,
			Author:     api.ActorRef{ID: "act_b", DisplayName: "Bob"},
			RawMessage: "SECRET_Q2_PREVIEW",
			CreatedAt:  baseTime.Add(2 * time.Second),
		}

		seedMsgs := []api.Message{msgQ1, msgQ2}
		if withSurvivingEarlierMsg {
			seedMsgs = append([]api.Message{msgM0}, seedMsgs...)
		}
		session := st.OutboxSession()
		if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", seedMsgs); err != nil {
			t.Fatalf("writeRoomMessagesToCache: %v", err)
		}
		st.mu.Lock()
		st.roomMessages["room_general"] = append([]api.Message(nil), seedMsgs...)
		for i := range st.rooms {
			if st.rooms[i].ID == "room_general" {
				st.rooms[i].LatestMessage = latestMessageSummaryFrom(msgQ2)
			}
		}
		roomsCopy := append([]api.RoomListItem(nil), st.rooms...)
		st.mu.Unlock()
		if err := st.writeRoomsToCache(ctx, session, cs, roomsCopy); err != nil {
			t.Fatalf("writeRoomsToCache: %v", err)
		}

		q1 := InlineQuote{MessageID: "msg_q1", Text: "> Alice:\n> SECRET_Q1_BODY", SourceText: "> Alice:\n> SECRET_Q1_BODY"}
		q2 := InlineQuote{MessageID: "msg_q2", Text: "> Bob:\n> SECRET_Q2_PREVIEW", SourceText: "> Bob:\n> SECRET_Q2_PREVIEW"}
		st.SetDraftWithMetaFor(ctx, "room_general", q1.Text+"\n\n"+q2.Text+"\n\nkeep", "", []InlineQuote{q1, q2})

		// Pause ONLY Q1 right after Phase 1 finishes, letting Q2 complete both
		// Phase 1 and Phase 2 before Q1 resumes Phase 2.
		q1Phase1Done := make(chan struct{})
		releaseQ1Phase2 := make(chan struct{})
		freeQ1Phase2 := sync.OnceFunc(func() { close(releaseQ1Phase2) })
		t.Cleanup(freeQ1Phase2)
		var pauseFirst atomic.Bool
		pauseFirst.Store(true)

		var emittedMu sync.Mutex
		var emittedEvents []RetractedMessageEvent
		st.mu.Lock()
		st.onMessageRetracted = func(ev RetractedMessageEvent) {
			emittedMu.Lock()
			emittedEvents = append(emittedEvents, ev)
			emittedMu.Unlock()
		}
		st.testAfterRetractionPhase1 = func(roomID string) {
			if roomID == "room_general" && pauseFirst.CompareAndSwap(true, false) {
				close(q1Phase1Done)
				select {
				case <-releaseQ1Phase2:
				case <-ctx.Done():
				}
			}
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.onMessageRetracted = nil
			st.mu.Unlock()
		})

		q1EvCh := make(chan RetractedMessageEvent, 1)
		go func() {
			q1EvCh <- st.RetractRoomMessage(ctx, "room_general", "msg_q1")
		}()
		select {
		case <-q1Phase1Done:
		case <-ctx.Done():
			t.Fatal("timed out waiting for Q1 Phase 1")
		}

		// Finish Q2 completely (Phase 1 + Phase 2) while Q1 is paused before Phase 2.
		q2Ev := st.RetractRoomMessage(ctx, "room_general", "msg_q2")
		if q2Ev.CacheScrubError != "" {
			freeQ1Phase2()
			<-q1EvCh
			t.Fatalf("unexpected Q2 CacheScrubError: %+v", q2Ev)
		}

		// Now resume Q1's older Phase 2 and verify it NEVER resurrects Q2 in
		// SQLite room_draft_meta, rooms.latest_message, or any emitted RetractedMessageEvent.
		freeQ1Phase2()
		q1Ev := <-q1EvCh
		if q1Ev.CacheScrubError != "" {
			t.Fatalf("unexpected Q1 CacheScrubError: %+v", q1Ev)
		}
		if strings.Contains(q1Ev.DraftText, "SECRET_Q2_PREVIEW") || strings.Contains(q1Ev.DraftText, "SECRET_Q1_BODY") || q1Ev.DraftText != "keep" {
			t.Fatalf("reordered Q1 returned stale DraftText=%q, want \"keep\"", q1Ev.DraftText)
		}
		emittedMu.Lock()
		eventsCopy := append([]RetractedMessageEvent(nil), emittedEvents...)
		emittedMu.Unlock()
		if len(eventsCopy) < 2 {
			t.Fatalf("expected >=2 emitted RetractedMessageEvent callbacks (Q2 and Q1), got %d", len(eventsCopy))
		}
		for i, ev := range eventsCopy {
			if strings.Contains(ev.DraftText, "SECRET_Q2_PREVIEW") || strings.Contains(ev.DraftText, "SECRET_Q1_BODY") {
				t.Fatalf("emitted RetractedMessageEvent[%d] leaked withdrawn quote in DraftText: %+v", i, ev)
			}
			if ev.DraftCleared && ev.DraftText != "keep" {
				t.Fatalf("emitted RetractedMessageEvent[%d] had stale DraftText=%q, want \"keep\"", i, ev.DraftText)
			}
		}

		rawDrafts, err := cs.ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		rawDraft := rawDrafts["room_general"]
		if !strings.Contains(rawDraft, "keep") {
			t.Fatalf("expected surviving draft 'keep' in SQLite room_draft_meta, got %q", rawDraft)
		}
		if strings.Contains(rawDraft, "SECRET_Q1_BODY") || strings.Contains(rawDraft, "SECRET_Q2_PREVIEW") ||
			strings.Contains(rawDraft, "msg_q1") || strings.Contains(rawDraft, "msg_q2") {
			t.Fatalf("reordered Q1 Phase 2 resurrected withdrawn quote in SQLite room_draft_meta: %q", rawDraft)
		}

		cachedRooms, err := cs.ListRooms(ctx, "ten_1")
		if err != nil {
			t.Fatalf("ListRooms: %v", err)
		}
		var generalRoom *api.RoomListItem
		for i := range cachedRooms {
			if cachedRooms[i].ID == "room_general" {
				generalRoom = &cachedRooms[i]
				break
			}
		}
		if generalRoom == nil {
			t.Fatal("expected room_general in SQLite cache")
		}
		if withSurvivingEarlierMsg {
			if generalRoom.LatestMessage == nil || generalRoom.LatestMessage.ID != "msg_m0" {
				t.Fatalf("expected SQLite rooms.latest_message=msg_m0, got %+v", generalRoom.LatestMessage)
			}
		} else {
			if generalRoom.LatestMessage != nil {
				t.Fatalf("reordered Q1 Phase 2 resurrected withdrawn room preview in SQLite: %+v", generalRoom.LatestMessage)
			}
		}
		if msgs, err := cs.ListMessages(ctx, "room_general", 50); err != nil {
			t.Fatalf("ListMessages: %v", err)
		} else {
			for _, m := range msgs {
				if m.ID == "msg_q1" || m.ID == "msg_q2" {
					t.Fatalf("withdrawn message %s remained in SQLite messages: %+v", m.ID, msgs)
				}
			}
		}
	}

	t.Run("with-surviving-earlier-preview", func(t *testing.T) { runCase(t, true) })
	t.Run("empty-timeline-nil-preview", func(t *testing.T) { runCase(t, false) })
}

type failDraftDeleteStateDB struct {
	cache.DB
	failDelete atomic.Bool
	delErr     error
}

func (f *failDraftDeleteStateDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "DELETE FROM room_draft_meta") && f.failDelete.Load() {
		return f.delErr
	}
	return f.DB.Execute(ctx, sql, args...)
}

func TestRetractionFailedDraftMetaDeleteRetriedByFlushPendingCacheScrubs(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, dbHealthyBeforeEmptyRAMSend bool) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		injectedDelErr := errors.New("sqlite room_draft_meta delete failed")
		var wrappedDB atomic.Pointer[failDraftDeleteStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &failDraftDeleteStateDB{DB: db, delErr: injectedDelErr}
			wrappedDB.Store(w)
			return w, nil
		}

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q := InlineQuote{MessageID: "msg_q", Text: "> Alice:\n> DRAFT_SECRET_Q", SourceText: "> Alice:\n> DRAFT_SECRET_Q"}
		st.SetDraftWithMetaFor(ctx, "room_general", q.Text, "", []InlineQuote{q})

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.failDelete.Store(true)

		ev := st.RetractRoomMessage(ctx, "room_general", "msg_q")
		if ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError when DELETE FROM room_draft_meta fails in Phase 2")
		}
		if got := st.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("expected PendingCacheScrubCount=1 after failed draft delete, got %d", got)
		}
		if got := st.GetDraft("room_general"); got != "" {
			t.Fatalf("expected RAM draft cleared in Phase 1, got %q", got)
		}

		if dbHealthyBeforeEmptyRAMSend {
			dbWrapper.failDelete.Store(false)
		}
		// Reject an online-style pure-Q send while RAM draft is already empty.
		_, sendErr := st.SendMessageWithOptions(ctx, "room_general", q.Text, nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{q},
		})
		if !errors.Is(sendErr, ErrQuotedMessageWithdrawn) {
			t.Fatalf("expected ErrQuotedMessageWithdrawn on pure-Q send, got %v", sendErr)
		}

		if !dbHealthyBeforeEmptyRAMSend {
			// Verify retry still fails closed while DB delete is unhealthy.
			if rErr := st.RetryPendingCacheScrubs(ctx); !errors.Is(rErr, injectedDelErr) {
				t.Fatalf("expected RetryPendingCacheScrubs to surface delete error, got %v", rErr)
			}
			if got := st.PendingCacheScrubCount(); got != 1 {
				t.Fatalf("expected pending scrub preserved after failed retry, got %d", got)
			}
			dbWrapper.failDelete.Store(false)
		}

		if err := st.RetryPendingCacheScrubs(ctx); err != nil {
			t.Fatalf("RetryPendingCacheScrubs on healthy DB: %v", err)
		}
		if got := st.PendingCacheScrubCount(); got != 0 {
			t.Fatalf("expected PendingCacheScrubCount=0 after healthy retry, got %d", got)
		}
		rawDrafts, err := st.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		if rawDrafts["room_general"] != "" {
			t.Fatalf("withdrawn quote remained in SQLite room_draft_meta after pending scrub retry: %q", rawDrafts["room_general"])
		}
	}

	t.Run("retry-on-healthy-db-after-empty-ram-send", func(t *testing.T) { runCase(t, false) })
	t.Run("healthy-db-during-empty-ram-send", func(t *testing.T) { runCase(t, true) })
}

func TestQueueHelperMessageLateEnqueueRecoversAfterPreFirstSSERecovery(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	releaseSSE := make(chan struct{})
	freeSSE := sync.OnceFunc(func() { close(releaseSSE) })
	t.Cleanup(freeSSE)

	var gateMe atomic.Bool
	meEntered := make(chan struct{})
	releaseMe := make(chan struct{})
	freeMe := sync.OnceFunc(func() { close(releaseMe) })
	t.Cleanup(freeMe)
	var meOnce sync.Once

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/events" {
			select {
			case <-releaseSSE:
			case <-r.Context().Done():
				return
			}
		}
		if r.Method == http.MethodGet && r.URL.Path == "/v0/me" && gateMe.Load() {
			meOnce.Do(func() { close(meEntered) })
			select {
			case <-releaseMe:
			case <-r.Context().Done():
				return
			}
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	insertEntered := make(chan struct{})
	releaseInsert := make(chan struct{})
	freeInsert := sync.OnceFunc(func() { close(releaseInsert) })
	t.Cleanup(freeInsert)

	var wrappedDB atomic.Pointer[gatedInsertStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &gatedInsertStateDB{
			DB:            db,
			insertEntered: insertEntered,
			releaseInsert: releaseInsert,
		}
		wrappedDB.Store(w)
		return w, nil
	}

	notifyCh := make(chan struct{}, 1)
	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
		CacheOpener: opener,
		OnNotify: func() {
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
	})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains initial: %v", err)
	}

	waitSSEState := func(want realtime.StreamState) {
		t.Helper()
		for st.Snapshot().SSEState != want {
			select {
			case <-notifyCh:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for SSEState=%q (got %q)", want, st.Snapshot().SSEState)
			}
		}
	}

	st.SetOnline(false)
	waitSSEState(realtime.StatePaused)

	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	gateMe.Store(true)
	dbWrapper.armInsert.Store(true)

	const directRoomEndpoint = "POST /v0/tenants/ten_1/direct-rooms"
	const dmMsgEndpoint = "POST /v0/rooms/room_dm_agent_helper_1/messages"
	directBefore := countEndpointHits(srv, directRoomEndpoint)
	dmPostsBefore := countEndpointHits(srv, dmMsgEndpoint)

	st.SetOnline(true)
	select {
	case <-meEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for /v0/me")
	}

	queueErrCh := make(chan error, 1)
	go func() {
		queueErrCh <- st.QueueHelperMessage(ctx, "helper_1", "agent_helper_1", "Late helper prompt")
	}()
	select {
	case <-insertEntered:
	case qErr := <-queueErrCh:
		t.Fatalf("QueueHelperMessage finished before reaching gated INSERT: err=%v", qErr)
	case <-ctx.Done():
		t.Fatal("timed out waiting for QueueHelperMessage gated INSERT")
	}

	// Verification + tracked drain finish on empty outbox queue before INSERT commits.
	gateMe.Store(false)
	freeMe()
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after verification: %v", err)
	}
	if got := countEndpointHits(srv, directRoomEndpoint) - directBefore; got != 0 {
		t.Fatalf("expected 0 direct-room requests before INSERT committed, got %d", got)
	}

	// Commit late QueueHelperMessage INSERT, then allow initial SSE to connect.
	dbWrapper.armInsert.Store(false)
	freeInsert()
	if qErr := <-queueErrCh; qErr != nil {
		t.Fatalf("QueueHelperMessage returned error: %v", qErr)
	}

	freeSSE()
	waitSSEState(realtime.StateConnected)
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after QueueHelperMessage late enqueue: %v", err)
	}

	if got := countEndpointHits(srv, directRoomEndpoint) - directBefore; got != 1 {
		t.Fatalf("late QueueHelperMessage was stranded: got %d direct-room requests, want 1", got)
	}
	if got := countEndpointHits(srv, dmMsgEndpoint) - dmPostsBefore; got != 1 {
		t.Fatalf("expected 1 delivered helper DM POST, got %d", got)
	}
	if rows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
		t.Fatalf("expected 0 queued rows after late helper drain, got len=%d err=%v", len(rows), err)
	}
}

func TestLateEnqueueOfflineSendBeforeSetOnlineSucceedsAndClearsDraft(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	releaseSSE := make(chan struct{})
	freeSSE := sync.OnceFunc(func() { close(releaseSSE) })
	t.Cleanup(freeSSE)

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/events" {
			select {
			case <-releaseSSE:
			case <-r.Context().Done():
				return
			}
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	insertEntered := make(chan struct{})
	releaseInsert := make(chan struct{})
	freeInsert := sync.OnceFunc(func() { close(releaseInsert) })
	t.Cleanup(freeInsert)

	var wrappedDB atomic.Pointer[gatedInsertStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &gatedInsertStateDB{
			DB:            db,
			insertEntered: insertEntered,
			releaseInsert: releaseInsert,
		}
		wrappedDB.Store(w)
		return w, nil
	}

	notifyCh := make(chan struct{}, 1)
	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
		CacheOpener: opener,
		OnNotify: func() {
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
	})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains initial: %v", err)
	}

	waitSSEState := func(want realtime.StreamState) {
		t.Helper()
		for st.Snapshot().SSEState != want {
			select {
			case <-notifyCh:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for SSEState=%q (got %q)", want, st.Snapshot().SSEState)
			}
		}
	}

	st.SetOnline(false)
	waitSSEState(realtime.StatePaused)

	// Seed composer draft in both RAM and SQLite before starting offline SendMessage.
	st.SetDraftFor(ctx, "room_general", "offline before SetOnline")
	genBefore := st.OutboxSession().Generation

	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	dbWrapper.armInsert.Store(true)

	const postEndpoint = "POST /v0/rooms/room_general/messages"
	postsBefore := countEndpointHits(srv, postEndpoint)

	// Start SendMessage WHILE OFFLINE (before SetOnline(true)) and pause at INSERT.
	sendErrCh := make(chan error, 1)
	go func() {
		_, sErr := st.SendMessage(ctx, "room_general", "offline before SetOnline", nil, nil)
		sendErrCh <- sErr
	}()
	select {
	case <-insertEntered:
	case sErr := <-sendErrCh:
		t.Fatalf("SendMessage finished before gated INSERT: %v", sErr)
	case <-ctx.Done():
		t.Fatal("timed out waiting for offline SendMessage INSERT")
	}

	// SetOnline(true) bumps workspaceGen on the SAME workspace, verifies identity,
	// and drains the empty queue before the gated INSERT commits.
	st.SetOnline(true)
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after SetOnline(true): %v", err)
	}
	genAfter := st.OutboxSession().Generation
	if genAfter <= genBefore {
		t.Fatalf("expected SetOnline(true) to advance workspaceGen (%d -> %d)", genBefore, genAfter)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 0 {
		t.Fatalf("expected 0 POSTs before INSERT committed, got %d", got)
	}

	// Release INSERT: SendMessage must succeed (nil, NOT context.Canceled), clear
	// the sent draft in both RAM & SQLite, and trigger recovery delivery.
	dbWrapper.armInsert.Store(false)
	freeInsert()
	if sErr := <-sendErrCh; sErr != nil {
		t.Fatalf("offline SendMessage started before SetOnline(true) returned %v, want nil", sErr)
	}

	freeSSE()
	waitSSEState(realtime.StateConnected)
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after late recovery drain: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 1 {
		t.Fatalf("expected 1 delivered POST, got %d", got)
	}
	if rows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
		t.Fatalf("expected 0 queued rows, got len=%d err=%v", len(rows), err)
	}
	if got := st.GetDraft("room_general"); got != "" {
		t.Fatalf("sent draft retained in RAM after offline SendMessage: %q", got)
	}
	if drafts, err := st.Cache().ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
		t.Fatalf("sent draft retained in SQLite room_draft_meta: %+v err=%v", drafts, err)
	}
}

func TestLateEnqueueClearsDraftBeforeRecoveryDrainRestoresPausedTargetDraft(t *testing.T) {
	t.Parallel()

	t.Run("late-recovery-drain-restores-paused-target-draft-without-wipe", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		onlineID, _ := srv.UseDuplicateNamedComputers()

		releaseSSE := make(chan struct{})
		freeSSE := sync.OnceFunc(func() { close(releaseSSE) })
		t.Cleanup(freeSSE)

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/events" {
				select {
				case <-releaseSSE:
				case <-r.Context().Done():
					return
				}
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		insertEntered := make(chan struct{})
		releaseInsert := make(chan struct{})
		freeInsert := sync.OnceFunc(func() { close(releaseInsert) })
		t.Cleanup(freeInsert)

		var wrappedDB atomic.Pointer[gatedInsertStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &gatedInsertStateDB{
				DB:            db,
				insertEntered: insertEntered,
				releaseInsert: releaseInsert,
			}
			wrappedDB.Store(w)
			return w, nil
		}

		notifyCh := make(chan struct{}, 1)
		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{
			ConfigStore: cfgStore,
			DataDir:     dir,
			CacheOpener: opener,
			OnNotify: func() {
				select {
				case notifyCh <- struct{}{}:
				default:
				}
			},
		})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains initial: %v", err)
		}

		waitSSEState := func(want realtime.StreamState) {
			t.Helper()
			for st.Snapshot().SSEState != want {
				select {
				case <-notifyCh:
				case <-ctx.Done():
					t.Fatalf("timed out waiting for SSEState=%q (got %q)", want, st.Snapshot().SSEState)
				}
			}
		}

		st.SetOnline(false)
		waitSSEState(realtime.StatePaused)

		st.SetDraftWithFullMetaFor(ctx, "room_general", "Run diagnostic on target", "", nil, &onlineID)

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.armInsert.Store(true)

		sendErrCh := make(chan error, 1)
		go func() {
			_, sErr := st.SendMessageWithOptions(ctx, "room_general", "Run diagnostic on target", nil, nil, SendMessageOptions{
				TargetComputerID: onlineID,
			})
			sendErrCh <- sErr
		}()
		select {
		case <-insertEntered:
		case sErr := <-sendErrCh:
			t.Fatalf("SendMessage finished before gated INSERT: %v", sErr)
		case <-ctx.Done():
			t.Fatal("timed out waiting for gated INSERT")
		}

		// Target computer goes offline while workspace reconnects and drains empty queue.
		srv.SetComputerStatus(onlineID, "offline", false)
		st.SetOnline(true)
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains after SetOnline(true): %v", err)
		}

		dbWrapper.armInsert.Store(false)
		freeInsert()
		if sErr := <-sendErrCh; sErr != nil {
			t.Fatalf("offline targeted SendMessage returned %v, want nil", sErr)
		}

		freeSSE()
		waitSSEState(realtime.StateConnected)
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains after paused-target recovery: %v", err)
		}

		if st.PausedTargetOutboxCount() != 1 {
			t.Fatalf("expected 1 paused target outbox item, got %d", st.PausedTargetOutboxCount())
		}
		if got := st.GetDraft("room_general"); got != "Run diagnostic on target" {
			t.Fatalf("expected restored draft in RAM, got %q", got)
		}
		if meta := st.GetDraftMeta("room_general"); meta.TargetComputerID != onlineID {
			t.Fatalf("expected restored target_computer_id=%q in RAM, got %+v", onlineID, meta)
		}
		rawDrafts, err := st.Cache().ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		if !strings.Contains(rawDrafts["room_general"], "Run diagnostic on target") || !strings.Contains(rawDrafts["room_general"], onlineID) {
			t.Fatalf("delayed enqueue DELETE wiped restored SQLite draft: %q", rawDrafts["room_general"])
		}
	})

	t.Run("stale-writeRoomDraftToCache-never-overwrites-newer-live-ram-draft", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		session := st.OutboxSession()

		// Block cacheWriteMu.Lock() temporarily while a stale delete call starts.
		st.cacheWriteMu.RLock()
		staleDone := make(chan error, 1)
		go func() {
			st.writeRoomDraftToCache(ctx, session, cs, "room_general", "", RoomDraftMeta{})
			staleDone <- nil
		}()
		waitGoroutineBlockedIn(t, ctx, "writeRoomDraftToCache", "RWMutex).Lock", staleDone, func() {
			st.cacheWriteMu.RUnlock()
		})

		// While the stale empty-draft write is blocked, restore a live draft in RAM.
		st.mu.Lock()
		st.roomDrafts["room_general"] = "Live restored draft"
		st.roomDraftMeta["room_general"] = RoomDraftMeta{TargetComputerID: "comp_live"}
		st.roomDraftSeq["room_general"]++
		st.mu.Unlock()

		st.cacheWriteMu.RUnlock()
		<-staleDone

		rawDrafts, err := cs.ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		if !strings.Contains(rawDrafts["room_general"], "Live restored draft") || !strings.Contains(rawDrafts["room_general"], "comp_live") {
			t.Fatalf("stale writeRoomDraftToCache overwrote newer live RAM draft: %q", rawDrafts["room_general"])
		}
	})
}

type failNthGetOutboxStateDB struct {
	cache.DB
	failOnHit atomic.Int32
	getHits   atomic.Int32
	getErr    error
}

func (f *failNthGetOutboxStateDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") {
		hit := f.getHits.Add(1)
		if target := f.failOnHit.Load(); target > 0 && hit == target {
			return cache.Rows{}, f.getErr
		}
	}
	return f.DB.Query(ctx, sql, args...)
}

func TestPreflightGetOutboxItemErrorAtMaxAttemptsMinusOneNeverAckDeletesRow(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, clearPersistedCode bool, failHit int32) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)
		onlineID, _ := srv.UseDuplicateNamedComputers()

		injectedReadErr := errors.New("sqlite transient read error at attempts=4")
		var wrappedDB atomic.Pointer[failNthGetOutboxStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &failNthGetOutboxStateDB{DB: db, getErr: injectedReadErr}
			wrappedDB.Store(w)
			return w, nil
		}

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "Paused prompt at attempt 4", nil, nil, SendMessageOptions{
			TargetComputerID: onlineID,
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}

		srv.SetComputerStatus(onlineID, "offline", false)
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()
		if sent, dErr := st.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(dErr) {
			t.Fatalf("expected initial target pause, got sent=%d err=%v", sent, dErr)
		}

		cs := st.Cache()
		rows, err := cs.ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 paused outbox row, got len=%d err=%v", len(rows), err)
		}
		itemID := rows[0].ID
		if !st.HasPausedTargetOutboxItem(itemID) {
			t.Fatalf("expected pausedTargetOutbox marker for item %d", itemID)
		}

		if clearPersistedCode {
			// Exercise the in-memory !marker.persisted retry branch (target_computer.go:490).
			var pl messageOutboxPayload
			if uErr := json.Unmarshal([]byte(rows[0].PayloadJSON), &pl); uErr != nil {
				t.Fatalf("unmarshal payload: %v", uErr)
			}
			pl.TargetRevalidationCode = ""
			if uErr := cs.UpdateOutboxPayload(ctx, itemID, pl); uErr != nil {
				t.Fatalf("UpdateOutboxPayload: %v", uErr)
			}
			st.mu.Lock()
			m := st.pausedTargetOutbox[itemID]
			m.persisted = false
			st.pausedTargetOutbox[itemID] = m
			st.mu.Unlock()
		}

		// Bump Attempts to MaxOutboxAttempts - 1 (4) so any counted send failure
		// would hit exhausted := item.Attempts+1 >= MaxOutboxAttempts and AckOutbox.
		wantAttempts := cache.MaxOutboxAttempts - 1
		for i := 0; i < wantAttempts; i++ {
			if mErr := cs.MarkOutboxAttempt(ctx, itemID, "prior network timeout"); mErr != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, mErr)
			}
		}

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.getHits.Store(0)
		dbWrapper.failOnHit.Store(failHit)
		sent, drainErr := st.DrainMessageOutbox(ctx)
		dbWrapper.failOnHit.Store(0)

		if gotHits := dbWrapper.getHits.Load(); gotHits < failHit {
			t.Fatalf("expected at least %d GetOutboxItem reads to reach target_computer preflight branch, got %d", failHit, gotHits)
		}
		if sent != 0 || !errors.Is(drainErr, injectedReadErr) {
			t.Fatalf("expected sent=0 and injectedReadErr, got sent=%d err=%v", sent, drainErr)
		}

		afterRows, err := cs.ListOutboxByKind(ctx, "message.create")
		if err != nil || len(afterRows) != 1 {
			t.Fatalf("preflight GetOutboxItem error ACK-deleted paused row at Attempts=%d: len=%d err=%v", wantAttempts, len(afterRows), err)
		}
		if afterRows[0].Attempts != wantAttempts {
			t.Fatalf("preflight GetOutboxItem error incremented Attempts: got %d want %d", afterRows[0].Attempts, wantAttempts)
		}
		if !st.HasPausedTargetOutboxItem(itemID) || st.PausedTargetOutboxCount() != 1 {
			t.Fatalf("preflight GetOutboxItem error cleared pausedTargetOutbox marker: has=%v count=%d",
				st.HasPausedTargetOutboxItem(itemID), st.PausedTargetOutboxCount())
		}
	}

	t.Run("drain-first-read-branch", func(t *testing.T) { runCase(t, false, 1) })
	t.Run("persisted-revalidation-code-branch", func(t *testing.T) { runCase(t, false, 2) })
	t.Run("unpersisted-marker-retry-branch", func(t *testing.T) { runCase(t, true, 2) })
}

func TestLateEnqueueScheduleDrainWithNilConnSessionCtxDoesNotDeadlock(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	session := st.OutboxSession()
	st.mu.Lock()
	st.connSessionCtx = nil
	st.mu.Unlock()

	done := make(chan struct{})
	go func() {
		st.scheduleLateOutboxDrainIfRecovered(session.Cache, session.Scope, session.TenantID)
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("scheduleLateOutboxDrainIfRecovered deadlocked recursively on s.mu when connSessionCtx == nil")
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}
}

type hookDraftDeleteStateDB struct {
	cache.DB
	armDelete atomic.Bool
	onDelete  func() error
}

func (h *hookDraftDeleteStateDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "DELETE FROM room_draft_meta") && h.armDelete.CompareAndSwap(true, false) {
		if h.onDelete != nil {
			if err := h.onDelete(); err != nil {
				return err
			}
		}
	}
	return h.DB.Execute(ctx, sql, args...)
}

func TestRetractionPhase2AndPendingScrubSurviveSetOnlineWorkspaceGenBump(t *testing.T) {
	t.Parallel()

	t.Run("set-online-false-right-after-phase1-still-scrubs-sqlite", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		seq1 := int64(1)
		msgQ := api.Message{
			ID:         "msg_q_offline",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq1,
			Author:     api.ActorRef{ID: "act_a", DisplayName: "Alice"},
			RawMessage: "SECRET_PHASE2_OFFLINE",
			CreatedAt:  time.Date(2026, 12, 30, 4, 0, 0, 0, time.UTC),
		}
		session := st.OutboxSession()
		if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{msgQ}); err != nil {
			t.Fatalf("writeRoomMessagesToCache: %v", err)
		}
		st.mu.Lock()
		st.roomMessages["room_general"] = []api.Message{msgQ}
		st.mu.Unlock()

		q := InlineQuote{MessageID: "msg_q_offline", Text: "> Alice:\n> SECRET_PHASE2_OFFLINE", SourceText: "> Alice:\n> SECRET_PHASE2_OFFLINE"}
		st.SetDraftWithMetaFor(ctx, "room_general", q.Text, "", []InlineQuote{q})

		phase1Done := make(chan struct{})
		releasePhase2 := make(chan struct{})
		freePhase2 := sync.OnceFunc(func() { close(releasePhase2) })
		t.Cleanup(freePhase2)
		var once sync.Once
		st.mu.Lock()
		st.testAfterRetractionPhase1 = func(roomID string) {
			if roomID == "room_general" {
				once.Do(func() { close(phase1Done) })
				select {
				case <-releasePhase2:
				case <-ctx.Done():
				}
			}
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.mu.Unlock()
		})

		genBefore := st.OutboxSession().Generation
		evCh := make(chan RetractedMessageEvent, 1)
		go func() {
			evCh <- st.RetractRoomMessage(ctx, "room_general", "msg_q_offline")
		}()
		select {
		case <-phase1Done:
		case <-ctx.Done():
			t.Fatal("timed out waiting for Phase 1")
		}

		// Bump workspaceGen via SetOnline(false) on the same workspace before Phase 2.
		st.SetOnline(false)
		genAfter := st.OutboxSession().Generation
		if genAfter <= genBefore {
			freePhase2()
			<-evCh
			t.Fatalf("expected SetOnline(false) to advance workspaceGen (%d -> %d)", genBefore, genAfter)
		}

		freePhase2()
		ev := <-evCh
		if ev.CacheScrubError != "" {
			t.Fatalf("unexpected CacheScrubError: %+v", ev)
		}
		if msgs, err := cs.ListMessages(ctx, "room_general", 50); err != nil || len(msgs) != 0 {
			t.Fatalf("Phase 2 skipped SQLite message scrub after SetOnline(false): msgs=%+v err=%v", msgs, err)
		}
		if drafts, err := cs.ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
			t.Fatalf("Phase 2 skipped SQLite draft scrub after SetOnline(false): drafts=%+v err=%v", drafts, err)
		}
	})

	t.Run("set-online-false-during-failed-draft-delete-records-pending-scrub", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		injectedErr := errors.New("sqlite delete failed during SetOnline(false)")
		var wrappedDB atomic.Pointer[hookDraftDeleteStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &hookDraftDeleteStateDB{DB: db}
			wrappedDB.Store(w)
			return w, nil
		}

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q := InlineQuote{MessageID: "msg_q_pending", Text: "> Alice:\n> PENDING_GEN_BUMP_SECRET", SourceText: "> Alice:\n> PENDING_GEN_BUMP_SECRET"}
		st.SetDraftWithMetaFor(ctx, "room_general", q.Text, "", []InlineQuote{q})

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		genBefore := st.OutboxSession().Generation
		dbWrapper.onDelete = func() error {
			// Trigger SetOnline(false) right inside the failing DELETE FROM room_draft_meta
			// so workspaceGen advances before recordPendingCacheScrubLocked runs.
			st.SetOnline(false)
			return injectedErr
		}
		dbWrapper.armDelete.Store(true)

		ev := st.RetractRoomMessage(ctx, "room_general", "msg_q_pending")
		if ev.CacheScrubError == "" {
			t.Fatal("expected CacheScrubError from injected draft delete failure")
		}
		genAfter := st.OutboxSession().Generation
		if genAfter <= genBefore {
			t.Fatalf("expected SetOnline(false) to advance workspaceGen (%d -> %d)", genBefore, genAfter)
		}
		if got := st.PendingCacheScrubCount(); got != 1 {
			t.Fatalf("failed draft scrub lost pendingCacheScrubs across SetOnline(false) gen bump: pending=%d want 1", got)
		}

		// Retry on healthy DB must scrub SQLite room_draft_meta and drain pending to 0.
		if err := st.RetryPendingCacheScrubs(ctx); err != nil {
			t.Fatalf("RetryPendingCacheScrubs: %v", err)
		}
		if got := st.PendingCacheScrubCount(); got != 0 {
			t.Fatalf("expected PendingCacheScrubCount=0 after healthy retry, got %d", got)
		}
		if drafts, err := st.Cache().ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
			t.Fatalf("withdrawn draft remained in SQLite after RetryPendingCacheScrubs: drafts=%+v err=%v", drafts, err)
		}
	})

	t.Run("workspace-disconnect-before-phase2-aborts-and-suppresses-stale-event", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_q1", Text: "> Alice:\n> Q1_RESET", SourceText: "> Alice:\n> Q1_RESET"}
		st.SetDraftWithMetaFor(ctx, "room_general", q1.Text+"\n\nkeep", "", []InlineQuote{q1})

		phase1Done := make(chan struct{})
		releasePhase2 := make(chan struct{})
		freePhase2 := sync.OnceFunc(func() { close(releasePhase2) })
		t.Cleanup(freePhase2)
		var emitted atomic.Int32
		var once sync.Once
		st.mu.Lock()
		st.onMessageRetracted = func(RetractedMessageEvent) { emitted.Add(1) }
		st.testAfterRetractionPhase1 = func(roomID string) {
			if roomID == "room_general" {
				once.Do(func() { close(phase1Done) })
				select {
				case <-releasePhase2:
				case <-ctx.Done():
				}
			}
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.onMessageRetracted = nil
			st.mu.Unlock()
		})

		evCh := make(chan RetractedMessageEvent, 1)
		go func() {
			evCh <- st.RetractRoomMessage(ctx, "room_general", "msg_q1")
		}()
		select {
		case <-phase1Done:
		case <-ctx.Done():
			t.Fatal("timed out waiting for Phase 1")
		}

		// Disconnect tears down the workspace before Phase 2 runs.
		st.Disconnect()
		freePhase2()
		<-evCh

		if got := emitted.Load(); got != 0 {
			t.Fatalf("expected 0 stale RetractedMessageEvent emissions after workspace disconnect, got %d", got)
		}
	})
}

func TestLateEnqueueBoundSessionAndBlockedDraftWriteAcrossSetOnlineReconnect(t *testing.T) {
	t.Parallel()

	t.Run("session-bind-ctx-offline-send-survives-set-online-true", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		releaseSSE := make(chan struct{})
		freeSSE := sync.OnceFunc(func() { close(releaseSSE) })
		t.Cleanup(freeSSE)

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/events" {
				select {
				case <-releaseSSE:
				case <-r.Context().Done():
					return
				}
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		insertEntered := make(chan struct{})
		releaseInsert := make(chan struct{})
		freeInsert := sync.OnceFunc(func() { close(releaseInsert) })
		t.Cleanup(freeInsert)

		var wrappedDB atomic.Pointer[gatedInsertStateDB]
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			db, err := baseOpener(oCtx, path, busyTimeout)
			if err != nil {
				return nil, err
			}
			w := &gatedInsertStateDB{
				DB:            db,
				insertEntered: insertEntered,
				releaseInsert: releaseInsert,
			}
			wrappedDB.Store(w)
			return w, nil
		}

		notifyCh := make(chan struct{}, 4)
		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{
			ConfigStore: cfgStore,
			DataDir:     dir,
			CacheOpener: opener,
			OnNotify: func() {
				select {
				case notifyCh <- struct{}{}:
				default:
				}
			},
		})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains initial: %v", err)
		}

		waitSSEState := func(want realtime.StreamState) {
			t.Helper()
			for st.Snapshot().SSEState != want {
				select {
				case <-notifyCh:
				case <-ctx.Done():
					t.Fatalf("timed out waiting for SSEState=%q (got %q)", want, st.Snapshot().SSEState)
				}
			}
		}

		st.SetOnline(false)
		waitSSEState(realtime.StatePaused)

		st.SetDraftFor(ctx, "room_general", "bound session offline send")
		offlineSession := st.OutboxSession()
		boundCtx, releaseBound := offlineSession.Bind(ctx)
		defer releaseBound()

		dbWrapper := wrappedDB.Load()
		if dbWrapper == nil {
			t.Fatal("expected wrapped DB")
		}
		dbWrapper.armInsert.Store(true)

		const postEndpoint = "POST /v0/rooms/room_general/messages"
		postsBefore := countEndpointHits(srv, postEndpoint)

		// Exact CoreBridge pattern: pass session.Bind(ctx) into SendMessage while offline.
		sendErrCh := make(chan error, 1)
		go func() {
			_, sErr := st.SendMessage(boundCtx, "room_general", "bound session offline send", nil, nil)
			sendErrCh <- sErr
		}()
		select {
		case <-insertEntered:
		case sErr := <-sendErrCh:
			t.Fatalf("SendMessage finished before gated INSERT: %v", sErr)
		case <-ctx.Done():
			t.Fatal("timed out waiting for gated INSERT")
		}

		// SetOnline(true) bumps workspaceGen and cancels boundCtx while INSERT is in flight.
		st.SetOnline(true)
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains after SetOnline(true): %v", err)
		}
		select {
		case <-boundCtx.Done():
		case <-ctx.Done():
			freeInsert()
			<-sendErrCh
			t.Fatal("expected SetOnline(true) workspaceGen bump to cancel ephemeral boundCtx")
		}

		dbWrapper.armInsert.Store(false)
		freeInsert()
		if sErr := <-sendErrCh; sErr != nil {
			t.Fatalf("session.Bind(ctx) offline SendMessage failed across same-owner SetOnline(true): %v", sErr)
		}

		freeSSE()
		waitSSEState(realtime.StateConnected)
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains after late recovery drain: %v", err)
		}
		if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 1 {
			t.Fatalf("expected 1 delivered POST, got %d", got)
		}
		if rows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
			t.Fatalf("expected 0 queued rows, got len=%d err=%v", len(rows), err)
		}
		if got := st.GetDraft("room_general"); got != "" {
			t.Fatalf("sent draft retained in RAM: %q", got)
		}
		if drafts, err := st.Cache().ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
			t.Fatalf("sent draft retained in SQLite room_draft_meta: %+v err=%v", drafts, err)
		}
	})

	t.Run("writeRoomDraftToCache-blocked-behind-cacheWriteMu-deletes-after-gen-bump", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		st.SetDraftFor(ctx, "room_general", "Sent draft waiting on cacheWriteMu")
		beforeDrafts, err := cs.ListRoomDraftMeta(ctx)
		if err != nil || !strings.Contains(beforeDrafts["room_general"], "Sent draft waiting on cacheWriteMu") {
			t.Fatalf("expected seeded SQLite draft, got %+v err=%v", beforeDrafts, err)
		}

		// Clear RAM draft, capture bound session, and block writeRoomDraftToCache behind cacheWriteMu.RLock().
		st.mu.Lock()
		delete(st.roomDrafts, "room_general")
		delete(st.roomDraftMeta, "room_general")
		st.roomDraftSeq["room_general"]++
		session := st.outboxSessionLocked()
		st.mu.Unlock()
		boundCtx, releaseBound := session.Bind(ctx)
		defer releaseBound()

		st.cacheWriteMu.RLock()
		doneCh := make(chan error, 1)
		go func() {
			st.writeRoomDraftToCache(boundCtx, session, cs, "room_general", "", RoomDraftMeta{})
			doneCh <- nil
		}()
		waitGoroutineBlockedIn(t, ctx, "writeRoomDraftToCache", "RWMutex).Lock", doneCh, func() {
			st.cacheWriteMu.RUnlock()
		})

		// Advance workspaceGen across same-owner SetOnline(false) -> SetOnline(true),
		// which synchronously bumps workspaceGen and cancels ephemeral boundCtx.
		// Release cacheWriteMu.RUnlock() before WaitBackgroundDrains so SetOnline(true)'s
		// background refresh (which also needs cacheWriteMu.RLock) cannot stall behind
		// writeRoomDraftToCache's queued cacheWriteMu.Lock().
		genBefore := session.Generation
		st.SetOnline(false)
		st.SetOnline(true)
		if genAfter := st.OutboxSession().Generation; genAfter <= genBefore {
			st.cacheWriteMu.RUnlock()
			<-doneCh
			t.Fatalf("expected workspaceGen bump (%d -> %d)", genBefore, genAfter)
		}
		select {
		case <-boundCtx.Done():
		case <-ctx.Done():
			st.cacheWriteMu.RUnlock()
			<-doneCh
			t.Fatal("expected ephemeral boundCtx canceled by workspaceGen bump")
		}

		st.cacheWriteMu.RUnlock()
		<-doneCh
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains: %v", err)
		}

		if got := st.GetDraft("room_general"); got != "" {
			t.Fatalf("expected empty RAM draft, got %q", got)
		}
		if afterDrafts, err := cs.ListRoomDraftMeta(ctx); err != nil || afterDrafts["room_general"] != "" {
			t.Fatalf("writeRoomDraftToCache skipped SQLite delete after same-owner gen bump: %+v err=%v", afterDrafts, err)
		}
	})
}

func TestRetractionEventEmissionUnconditionalLiveDraftAndOrderedNotify(t *testing.T) {
	t.Parallel()

	t.Run("E1-unrelated-retraction-refreshes-live-draft-even-when-draftCleared-false", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		// Draft references ONLY Q2 (not Q1), so Q1's Phase 1 has draftCleared == false.
		q2 := InlineQuote{MessageID: "msg_q2", Text: "> Bob:\n> SECRET_Q2_E1", SourceText: "> Bob:\n> SECRET_Q2_E1"}
		st.SetDraftWithMetaFor(ctx, "room_general", q2.Text+"\n\nkeep", "msg_q2", []InlineQuote{q2})

		q1Phase1Done := make(chan struct{})
		releaseQ1Phase2 := make(chan struct{})
		freeQ1Phase2 := sync.OnceFunc(func() { close(releaseQ1Phase2) })
		t.Cleanup(freeQ1Phase2)
		var pauseFirst atomic.Bool
		pauseFirst.Store(true)

		var emittedMu sync.Mutex
		var emitted []RetractedMessageEvent
		st.mu.Lock()
		st.onMessageRetracted = func(ev RetractedMessageEvent) {
			emittedMu.Lock()
			emitted = append(emitted, ev)
			emittedMu.Unlock()
		}
		st.testAfterRetractionPhase1 = func(roomID string) {
			if roomID == "room_general" && pauseFirst.CompareAndSwap(true, false) {
				close(q1Phase1Done)
				select {
				case <-releaseQ1Phase2:
				case <-ctx.Done():
				}
			}
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.onMessageRetracted = nil
			st.mu.Unlock()
		})

		q1EvCh := make(chan RetractedMessageEvent, 1)
		go func() {
			q1EvCh <- st.RetractRoomMessage(ctx, "room_general", "msg_q1")
		}()
		select {
		case <-q1Phase1Done:
		case <-ctx.Done():
			t.Fatal("timed out waiting for unrelated Q1 Phase 1")
		}

		// Finish Q2 completely -> live RAM draft becomes "keep" with empty replyToID.
		q2Ev := st.RetractRoomMessage(ctx, "room_general", "msg_q2")
		if q2Ev.DraftText != "keep" || q2Ev.DraftReplyToID != "" {
			freeQ1Phase2()
			<-q1EvCh
			t.Fatalf("unexpected Q2 event: %+v", q2Ev)
		}

		freeQ1Phase2()
		q1Ev := <-q1EvCh
		if q1Ev.DraftText != "keep" || q1Ev.DraftReplyToID != "" || strings.Contains(q1Ev.DraftText, "SECRET_Q2_E1") {
			t.Fatalf("unrelated Q1 returned stale Phase-1 draft fields: %+v", q1Ev)
		}
		emittedMu.Lock()
		evs := append([]RetractedMessageEvent(nil), emitted...)
		emittedMu.Unlock()
		if len(evs) != 2 {
			t.Fatalf("expected 2 emitted events, got %d", len(evs))
		}
		for i, ev := range evs {
			if ev.DraftText != "keep" || ev.DraftReplyToID != "" || strings.Contains(ev.DraftText, "SECRET_Q2_E1") {
				t.Fatalf("emitted[%d] leaked stale Phase-1 draft: %+v", i, ev)
			}
		}
	})

	t.Run("E2-retraction-finishing-during-notify-never-allows-stale-emission-after-clean", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		q1InNotify := make(chan struct{})
		releaseQ1Notify := make(chan struct{})
		freeQ1Notify := sync.OnceFunc(func() { close(releaseQ1Notify) })
		t.Cleanup(freeQ1Notify)
		var armNotifyPause atomic.Bool

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{
			ConfigStore: cfgStore,
			DataDir:     dir,
			OnNotify: func() {
				if armNotifyPause.CompareAndSwap(true, false) {
					close(q1InNotify)
					<-releaseQ1Notify
				}
			},
		})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_q1", Text: "> Alice:\n> SECRET_Q1_E2", SourceText: "> Alice:\n> SECRET_Q1_E2"}
		q2 := InlineQuote{MessageID: "msg_q2", Text: "> Bob:\n> SECRET_Q2_E2", SourceText: "> Bob:\n> SECRET_Q2_E2"}
		st.SetDraftWithMetaFor(ctx, "room_general", q1.Text+"\n\n"+q2.Text+"\n\nkeep", "msg_q2", []InlineQuote{q1, q2})

		var emittedMu sync.Mutex
		var emitted []RetractedMessageEvent
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			emittedMu.Lock()
			emitted = append(emitted, ev)
			emittedMu.Unlock()
		})

		// Pause Q1 inside s.notify() AFTER Phase 2 finished with DraftText="Q2 + keep".
		armNotifyPause.Store(true)
		q1EvCh := make(chan RetractedMessageEvent, 1)
		go func() {
			q1EvCh <- st.RetractRoomMessage(ctx, "room_general", "msg_q1")
		}()
		select {
		case <-q1InNotify:
		case <-ctx.Done():
			t.Fatal("timed out waiting for Q1 to enter s.notify()")
		}

		// While Q1 is paused inside s.notify(), finish Q2 completely so onRetracted(ev2)
		// fires with clean DraftText="keep".
		q2Ev := st.RetractRoomMessage(ctx, "room_general", "msg_q2")
		if q2Ev.DraftText != "keep" || q2Ev.DraftReplyToID != "" {
			freeQ1Notify()
			<-q1EvCh
			t.Fatalf("unexpected Q2 event: %+v", q2Ev)
		}

		// Release Q1 from s.notify(); retractedEmitMu must refresh Q1's event from
		// live RAM ("keep") before invoking onRetracted(ev1).
		freeQ1Notify()
		q1Ev := <-q1EvCh
		if q1Ev.DraftText != "keep" || q1Ev.DraftReplyToID != "" || strings.Contains(q1Ev.DraftText, "SECRET_Q2_E2") {
			t.Fatalf("Q1 returned stale DraftText after Q2 finished during notify: %+v", q1Ev)
		}

		emittedMu.Lock()
		evs := append([]RetractedMessageEvent(nil), emitted...)
		emittedMu.Unlock()
		if len(evs) != 2 {
			t.Fatalf("expected 2 emitted RetractedMessageEvent callbacks, got %d", len(evs))
		}
		for i, ev := range evs {
			if ev.DraftText != "keep" || ev.DraftReplyToID != "" || strings.Contains(ev.DraftText, "SECRET_Q2_E2") || strings.Contains(ev.DraftText, "SECRET_Q1_E2") {
				t.Fatalf("emitted[%d] regressed clean composer with stale draft: %+v", i, ev)
			}
		}
	})
}

func TestRetractionPhase2SurvivesCallerAndBoundContextCancellation(t *testing.T) {
	t.Parallel()

	t.Run("W1a-load-room-messages-bound-ctx-set-online-false-after-phase1-scrubs-sqlite", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var serveWithdrawn atomic.Bool
		seq5 := int64(5)
		baseTime := time.Date(2026, 12, 30, 6, 0, 0, 0, time.UTC)

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages" && serveWithdrawn.Load() {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.MessagePage{
					Items: []api.Message{{
						ID:          "msg_w1a",
						TenantID:    "ten_1",
						RoomID:      "room_general",
						RoomSeq:     &seq5,
						Author:      api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
						MessageKind: "withdrawn",
						Withdrawn:   true,
						CreatedAt:   baseTime,
					}},
					SnapshotRoomSeq: seq5,
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		session := st.OutboxSession()
		seedMsg := api.Message{
			ID:         "msg_w1a",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq5,
			Author:     api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
			RawMessage: "SECRET_W1A_SQLITE",
			CreatedAt:  baseTime,
		}
		if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{seedMsg}); err != nil {
			t.Fatalf("seed SQLite message: %v", err)
		}
		st.mu.Lock()
		st.roomBodies.current = "room_general"
		st.roomMessages["room_general"] = []api.Message{seedMsg}
		st.mu.Unlock()

		phase1Done := make(chan struct{})
		releasePhase2 := make(chan struct{})
		freePhase2 := sync.OnceFunc(func() { close(releasePhase2) })
		t.Cleanup(freePhase2)
		var once sync.Once
		st.mu.Lock()
		st.testAfterRetractionPhase1 = func(roomID string) {
			if roomID == "room_general" {
				once.Do(func() { close(phase1Done) })
				select {
				case <-releasePhase2:
				case <-ctx.Done():
				}
			}
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.mu.Unlock()
		})

		// Call LoadRoomMessages with a bridge-bound context (exact CoreBridge pattern).
		boundCtx, releaseBound := session.Bind(ctx)
		defer releaseBound()
		serveWithdrawn.Store(true)
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- st.LoadRoomMessages(boundCtx, "room_general", false)
		}()
		select {
		case <-phase1Done:
		case err := <-loadErrCh:
			t.Fatalf("LoadRoomMessages exited before Phase 1 barrier: err=%v", err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for LoadRoomMessages Phase 1")
		}

		// SetOnline(false) advances workspaceGen and cancels boundCtx before Phase 2 runs.
		st.SetOnline(false)
		select {
		case <-boundCtx.Done():
		case <-ctx.Done():
			freePhase2()
			<-loadErrCh
			t.Fatal("expected SetOnline(false) to cancel boundCtx")
		}

		freePhase2()
		<-loadErrCh

		if msgs, err := cs.ListMessages(ctx, "room_general", 50); err != nil {
			t.Fatalf("ListMessages: %v", err)
		} else {
			for _, m := range msgs {
				if m.ID == "msg_w1a" || strings.Contains(m.RawMessage, "SECRET_W1A_SQLITE") {
					t.Fatalf("withdrawn plaintext survived in SQLite after SetOnline(false) canceled boundCtx: %+v", m)
				}
			}
		}
		if hits, err := cs.Search(ctx, "SECRET_W1A_SQLITE", 10); err != nil || len(hits) != 0 {
			t.Fatalf("withdrawn plaintext survived in FTS after SetOnline(false): hits=%+v err=%v", hits, err)
		}
	})

	t.Run("W1b-real-caller-ctx-canceled-after-phase1-still-scrubs-sqlite", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		session := st.OutboxSession()
		seq6 := int64(6)
		seedMsg := api.Message{
			ID:         "msg_w1b",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq6,
			Author:     api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
			RawMessage: "SECRET_W1B_CALLER_CANCEL",
			CreatedAt:  time.Date(2026, 12, 30, 6, 5, 0, 0, time.UTC),
		}
		if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{seedMsg}); err != nil {
			t.Fatalf("seed SQLite message: %v", err)
		}
		q := InlineQuote{MessageID: "msg_w1b", Text: "> Alex:\n> SECRET_W1B_CALLER_CANCEL", SourceText: "> Alex:\n> SECRET_W1B_CALLER_CANCEL"}
		st.SetDraftWithMetaFor(ctx, "room_general", q.Text, "", []InlineQuote{q})

		phase1Done := make(chan struct{})
		releasePhase2 := make(chan struct{})
		freePhase2 := sync.OnceFunc(func() { close(releasePhase2) })
		t.Cleanup(freePhase2)
		var once sync.Once
		st.mu.Lock()
		st.testAfterRetractionPhase1 = func(roomID string) {
			if roomID == "room_general" {
				once.Do(func() { close(phase1Done) })
				select {
				case <-releasePhase2:
				case <-ctx.Done():
				}
			}
		}
		st.mu.Unlock()
		t.Cleanup(func() {
			st.mu.Lock()
			st.testAfterRetractionPhase1 = nil
			st.mu.Unlock()
		})

		// Real caller cancels their own ctx after Phase 1 without switching workspace.
		callerCtx, cancelCaller := context.WithCancel(ctx)
		evCh := make(chan RetractedMessageEvent, 1)
		go func() {
			evCh <- st.RetractRoomMessage(callerCtx, "room_general", "msg_w1b")
		}()
		select {
		case <-phase1Done:
		case <-ctx.Done():
			t.Fatal("timed out waiting for Phase 1")
		}
		cancelCaller()
		freePhase2()
		ev := <-evCh
		if ev.CacheScrubError != "" {
			t.Fatalf("Phase 2 failed when caller canceled ctx after Phase 1: %+v", ev)
		}
		if msgs, err := cs.ListMessages(ctx, "room_general", 50); err != nil {
			t.Fatalf("ListMessages: %v", err)
		} else {
			for _, m := range msgs {
				if m.ID == "msg_w1b" || strings.Contains(m.RawMessage, "SECRET_W1B_CALLER_CANCEL") {
					t.Fatalf("withdrawn plaintext survived in SQLite after caller cancel: %+v", m)
				}
			}
		}
		if drafts, err := cs.ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
			t.Fatalf("withdrawn draft survived in SQLite after caller cancel: drafts=%+v err=%v", drafts, err)
		}
	})
}

func TestLateEnqueueNestedBindAndPostBindCallerCancelRespectCancelCause(t *testing.T) {
	t.Parallel()

	t.Run("C1-double-nested-bind-clears-sqlite-draft-across-gen-bump", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		st.SetDraftFor(ctx, "room_general", "Double bound sent draft")

		// Exact CoreBridge bridge.go:704 + sendMessageInternal store_c1.go:476 double Bind.
		st.mu.Lock()
		delete(st.roomDrafts, "room_general")
		delete(st.roomDraftMeta, "room_general")
		st.roomDraftSeq["room_general"]++
		session := st.outboxSessionLocked()
		st.mu.Unlock()

		b1, r1 := session.Bind(ctx)
		defer r1()
		b2, r2 := session.Bind(b1)
		defer r2()

		st.cacheWriteMu.RLock()
		doneCh := make(chan error, 1)
		go func() {
			st.writeRoomDraftToCache(b2, session, cs, "room_general", "", RoomDraftMeta{})
			doneCh <- nil
		}()
		waitGoroutineBlockedIn(t, ctx, "writeRoomDraftToCache", "RWMutex).Lock", doneCh, func() {
			st.cacheWriteMu.RUnlock()
		})

		genBefore := session.Generation
		st.SetOnline(false)
		st.SetOnline(true)
		if genAfter := st.OutboxSession().Generation; genAfter <= genBefore {
			st.cacheWriteMu.RUnlock()
			<-doneCh
			t.Fatalf("expected gen bump (%d -> %d)", genBefore, genAfter)
		}
		select {
		case <-b1.Done():
		case <-ctx.Done():
			st.cacheWriteMu.RUnlock()
			<-doneCh
			t.Fatal("expected outer bound b1 canceled")
		}
		select {
		case <-b2.Done():
		case <-ctx.Done():
			st.cacheWriteMu.RUnlock()
			<-doneCh
			t.Fatal("expected inner bound b2 canceled")
		}

		st.cacheWriteMu.RUnlock()
		<-doneCh
		if err := st.WaitBackgroundDrains(ctx); err != nil {
			t.Fatalf("WaitBackgroundDrains: %v", err)
		}

		if drafts, err := cs.ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
			t.Fatalf("double-nested Bind failed to delete sent SQLite draft across gen bump: %+v err=%v", drafts, err)
		}
	})

	t.Run("C2-post-bind-caller-cancel-while-blocked-does-not-persist-draft", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		cs := st.Cache()
		st.SetDraftFor(ctx, "room_general", "Original persisted draft")
		beforeDrafts, err := cs.ListRoomDraftMeta(ctx)
		if err != nil || !strings.Contains(beforeDrafts["room_general"], "Original persisted draft") {
			t.Fatalf("expected original draft in SQLite, got %+v err=%v", beforeDrafts, err)
		}

		session := st.OutboxSession()
		boundCtx, releaseBound := session.Bind(ctx)
		defer releaseBound()
		// Caller wraps boundCtx AFTER Bind and cancels wCtx while SetDraftFor blocks on cacheWriteMu.
		wCtx, cancelW := context.WithCancel(boundCtx)

		st.cacheWriteMu.RLock()
		doneCh := make(chan error, 1)
		go func() {
			st.SetDraftFor(wCtx, "room_general", "Canceled replacement draft")
			doneCh <- nil
		}()
		waitGoroutineBlockedIn(t, ctx, "writeRoomDraftToCache", "RWMutex).Lock", doneCh, func() {
			st.cacheWriteMu.RUnlock()
		})

		cancelW()
		st.cacheWriteMu.RUnlock()
		<-doneCh

		afterDrafts, err := cs.ListRoomDraftMeta(ctx)
		if err != nil {
			t.Fatalf("ListRoomDraftMeta: %v", err)
		}
		if strings.Contains(afterDrafts["room_general"], "Canceled replacement draft") {
			t.Fatalf("post-Bind canceled caller persisted replacement draft into SQLite: %q", afterDrafts["room_general"])
		}
		if !strings.Contains(afterDrafts["room_general"], "Original persisted draft") {
			t.Fatalf("expected original SQLite draft preserved after caller cancel, got %q", afterDrafts["room_general"])
		}
	})
}

func TestEmbedderLoopbackHTTPNeverRunsUnderCacheWriteMu(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var embedRequests atomic.Int32
	var heldUnderLock atomic.Int32
	embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "mlx_swift",
				"data": []map[string]string{
					{"id": string(edgemodel.ModelEmbedMultilingual)},
				},
			})
		case "/v1/embeddings":
			embedRequests.Add(1)
			// TryLock returns false if ANY goroutine holds either RLock OR Lock on
			// cacheWriteMu or outboxMu.
			if !st.cacheWriteMu.TryLock() {
				heldUnderLock.Add(1)
			} else {
				st.cacheWriteMu.Unlock()
			}
			if !st.outboxMu.TryLock() {
				heldUnderLock.Add(1)
			} else {
				st.outboxMu.Unlock()
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{
					{"index": 0, "embedding": []float32{0.6, 0.8, 0.0, 0.0}},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(embedSrv.Close)

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:     true,
		Backend:     "auto",
		BridgeURL:   embedSrv.URL,
		MaxMemoryMB: 2048,
	})
	probe := em.ProbeBridge(ctx)
	if !probe.BridgeReachable {
		t.Fatalf("expected loopback embedder bridge reachable, got %+v", probe)
	}

	cs := st.Cache()
	st.mu.Lock()
	st.edgeModel = em
	st.mu.Unlock()
	st.attachCacheEmbedder(cs)

	baseTime := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	seq1, seq2 := int64(1), int64(2)
	replyRef := "msg_l1_secret"
	msgSecret := api.Message{
		ID:         "msg_l1_secret",
		TenantID:   "ten_1",
		RoomID:     "room_general",
		RoomSeq:    &seq1,
		Author:     api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
		RawMessage: "SECRET_L1_EMBED_TARGET",
		CreatedAt:  baseTime,
	}
	msgReply := api.Message{
		ID:               "msg_l1_reply",
		TenantID:         "ten_1",
		RoomID:           "room_general",
		RoomSeq:          &seq2,
		Author:           api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
		RawMessage:       "Followup surviving note",
		ReplyToMessageID: &replyRef,
		ContextMessages: []api.MessageContextPreview{{
			MessageID:  "msg_l1_secret",
			Author:     api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
			RawMessage: "SECRET_L1_EMBED_TARGET",
		}},
		CreatedAt: baseTime.Add(time.Second),
	}

	session := st.OutboxSession()
	// 1. Message upsert with loopback HTTP embedder enabled.
	if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{msgSecret, msgReply}); err != nil {
		t.Fatalf("writeRoomMessagesToCache: %v", err)
	}

	// 2. Room upsert with loopback HTTP embedder enabled.
	st.mu.RLock()
	roomsCopy := append([]api.RoomListItem(nil), st.rooms...)
	st.mu.RUnlock()
	if err := st.writeRoomsToCache(ctx, session, cs, roomsCopy); err != nil {
		t.Fatalf("writeRoomsToCache: %v", err)
	}

	// 3. Retraction Phase 2 scrubbing msgSecret + re-embedding surviving msgReply.
	ev := st.RetractRoomMessage(ctx, "room_general", "msg_l1_secret")
	if ev.CacheScrubError != "" {
		t.Fatalf("unexpected CacheScrubError: %+v", ev)
	}

	if got := embedRequests.Load(); got < 3 {
		t.Fatalf("expected >=3 real loopback POST /v1/embeddings calls (upsert + rooms + scrub refresh), got %d", got)
	}
	if got := heldUnderLock.Load(); got != 0 {
		t.Fatalf("loopback POST /v1/embeddings executed while cacheWriteMu was locked %d times (want 0)", got)
	}

	// Verify retracted vector is deleted while surviving reply vector was refreshed.
	hits, err := cs.VectorSearch(ctx, []float32{0.6, 0.8, 0.0, 0.0}, 20)
	if err != nil {
		t.Fatalf("VectorSearch: %v", err)
	}
	foundReply := false
	for _, h := range hits {
		if h.EntityID == "msg_l1_secret" {
			t.Fatalf("retracted message vector survived in entity_embeddings: %+v", h)
		}
		if h.EntityID == "msg_l1_reply" {
			foundReply = true
		}
	}
	if !foundReply {
		t.Fatalf("expected surviving scrubbed message vector refreshed in entity_embeddings, got hits=%+v", hits)
	}
}

type r6FaultOutboxDB struct {
	cache.DB
	failUpdateOutbox atomic.Bool
	failDeleteOutbox atomic.Bool
	updateFaultHits  atomic.Int32
	deleteFaultHits  atomic.Int32
}

func (d *r6FaultOutboxDB) Execute(ctx context.Context, sql string, args ...any) error {
	if d.failUpdateOutbox.Load() && strings.HasPrefix(strings.TrimSpace(sql), "UPDATE outbox_queue SET payload_json = ? WHERE id = ?") {
		d.updateFaultHits.Add(1)
		return errors.New("simulated SQLite WAL update failure")
	}
	if d.failDeleteOutbox.Load() && strings.HasPrefix(strings.TrimSpace(sql), "DELETE FROM outbox_queue WHERE id = ?") {
		d.deleteFaultHits.Add(1)
		return errors.New("simulated SQLite AckOutbox delete failure")
	}
	return d.DB.Execute(ctx, sql, args...)
}

func TestMixedQuotePrePostWALAndSameKey409Reconciliation(t *testing.T) {
	t.Parallel()

	t.Run("M1-same-author-identical-text-with-different-target-or-uploads-never-false-acks", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		post1Entered := make(chan struct{})
		post1Canceled := make(chan struct{})
		var p1EnterOnce, p1CancelOnce sync.Once
		var postCount atomic.Int32
		var serverCommits atomic.Int32
		var committedBody string
		var mu sync.Mutex
		committedIdem := map[string]string{}

		seq20 := int64(20)
		baseTime := time.Date(2026, 12, 30, 9, 0, 0, 0, time.UTC)

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "SECRET_R6_M1",
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				rawBody, _ := io.ReadAll(r.Body)
				bodyStr := string(rawBody)
				key := r.Header.Get("Idempotency-Key")
				attempt := postCount.Add(1)
				if attempt == 1 {
					// Proxy drops POST 1 before server commit.
					p1EnterOnce.Do(func() { close(post1Entered) })
					<-r.Context().Done()
					p1CancelOnce.Do(func() { close(post1Canceled) })
					return
				}
				mu.Lock()
				prevBody, existed := committedIdem[key]
				if !existed {
					committedIdem[key] = bodyStr
					committedBody = bodyStr
				}
				mu.Unlock()
				if existed && prevBody != bodyStr {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"conflict"}}`))
					return
				}
				serverCommits.Add(1)
				r.Body = io.NopCloser(strings.NewReader(bodyStr))
			}
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages" && postCount.Load() >= 1 && serverCommits.Load() == 0 {
				// Another SELF-AUTHORED message with the EXACT same wire text (different target/uploads)
				// already exists on the server. Same-key WAL must NEVER falsely ACK our dropped POST!
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.MessagePage{
					Items: []api.Message{{
						ID:               "msg_self_other_device",
						TenantID:         "ten_1",
						RoomID:           "room_general",
						RoomSeq:          &seq20,
						Author:           api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
						RawMessage:       "> Alice:\n> SECRET_R6_M1\n\nOK",
						TargetComputerID: "comp_other",
						CreatedAt:        baseTime,
					}},
					SnapshotRoomSeq: seq20,
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> SECRET_R6_M1", SourceText: "> Alice:\n> SECRET_R6_M1"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", q1.Text+"\n\nOK", nil, []string{"up_1"}, SendMessageOptions{
			InlineQuotes: []InlineQuote{q1},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sent, err: dErr}
		}()
		select {
		case <-post1Entered:
		case res := <-drainCh:
			t.Fatalf("drain exited before POST 1: sent=%d err=%v", res.sent, res.err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for POST 1")
		}

		st.RetractRoomMessage(ctx, "room_general", "msg_1")
		select {
		case <-post1Canceled:
		case <-ctx.Done():
			t.Fatal("POST 1 not canceled")
		}

		res := <-drainCh
		if res.err != nil || res.sent != 1 {
			t.Fatalf("expected sent=1 err=nil, got sent=%d err=%v", res.sent, res.err)
		}
		if got := serverCommits.Load(); got != 1 {
			t.Fatalf("M1 regression: falsely ACKed against another self message instead of committing ours (commits=%d)", got)
		}
		mu.Lock()
		body := committedBody
		mu.Unlock()
		if !strings.Contains(body, `"OK"`) || !strings.Contains(body, `"up_1"`) || strings.Contains(body, "SECRET_R6_M1") {
			t.Fatalf("unexpected committed sanitized payload: %s", body)
		}
	})

	t.Run("M2-has-more-without-cursor-reconciles-committed-post1-via-atomic-409", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		post1Entered := make(chan struct{})
		post1Canceled := make(chan struct{})
		var p1EnterOnce, p1CancelOnce sync.Once
		var postCount atomic.Int32
		var serverCommits atomic.Int32
		var conflict409 atomic.Int32
		var mu sync.Mutex
		committedIdem := map[string]string{}

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "SECRET_R6_M2",
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				rawBody, _ := io.ReadAll(r.Body)
				bodyStr := string(rawBody)
				key := r.Header.Get("Idempotency-Key")
				attempt := postCount.Add(1)
				if attempt == 1 {
					mu.Lock()
					committedIdem[key] = bodyStr
					mu.Unlock()
					serverCommits.Add(1)
					p1EnterOnce.Do(func() { close(post1Entered) })
					<-r.Context().Done()
					p1CancelOnce.Do(func() { close(post1Canceled) })
					return
				}
				mu.Lock()
				prevBody, existed := committedIdem[key]
				mu.Unlock()
				if existed && prevBody != bodyStr {
					conflict409.Add(1)
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"conflict"}}`))
					return
				}
				serverCommits.Add(1)
				w.WriteHeader(http.StatusCreated)
				return
			}
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages" && postCount.Load() >= 1 {
				// Return HasMore=true with missing NextCursor (which broke client pagination heuristics).
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.MessagePage{
					Items:           []api.Message{},
					Page:            api.PageMeta{HasMore: true, Limit: 20, NextCursor: nil},
					SnapshotRoomSeq: 100,
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> SECRET_R6_M2", SourceText: "> Alice:\n> SECRET_R6_M2"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", q1.Text+"\n\nkeep m2", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{q1},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sent, err: dErr}
		}()
		select {
		case <-post1Entered:
		case res := <-drainCh:
			t.Fatalf("drain exited before POST 1: sent=%d err=%v", res.sent, res.err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for POST 1")
		}

		st.RetractRoomMessage(ctx, "room_general", "msg_1")
		select {
		case <-post1Canceled:
		case <-ctx.Done():
			t.Fatal("POST 1 not canceled")
		}

		res := <-drainCh
		if res.err != nil || res.sent != 1 {
			t.Fatalf("expected atomic 409 WAL reconcile to succeed, got sent=%d err=%v", res.sent, res.err)
		}
		if got := serverCommits.Load(); got != 1 {
			t.Fatalf("expected 1 server commit total, got %d", got)
		}
		if got := conflict409.Load(); got != 1 {
			t.Fatalf("expected 1 atomic 409 conflict, got %d", got)
		}
		if rows, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
			t.Fatalf("expected 0 outbox rows, got len=%d err=%v", len(rows), err)
		}
	})

	t.Run("M3-P2a-prepost-wal-fault-fails-closed-and-ack-fault-after-201-never-reposts", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var postCount atomic.Int32
		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				postCount.Add(1)
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		var faultDB *r6FaultOutboxDB
		var dbMu sync.Mutex
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			rawDB, openErr := baseOpener(oCtx, path, busyTimeout)
			if openErr != nil {
				return nil, openErr
			}
			wrapped := &r6FaultOutboxDB{DB: rawDB}
			dbMu.Lock()
			faultDB = wrapped
			dbMu.Unlock()
			return wrapped, nil
		}
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{
			ConfigStore: cfgStore,
			DataDir:     dir,
			CacheOpener: opener,
		})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "wal-and-ack-fault", nil, nil, SendMessageOptions{}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		dbMu.Lock()
		fdb := faultDB
		dbMu.Unlock()

		// Subcase (a): Pre-POST WAL UPDATE fails -> MUST fail closed with 0 POSTs and 0 attempts!
		fdb.failUpdateOutbox.Store(true)
		sent1, err1 := st.DrainMessageOutbox(ctx)
		if sent1 != 0 || err1 == nil {
			t.Fatalf("expected fail-closed error when pre-POST WAL update fails, got sent=%d err=%v", sent1, err1)
		}
		if got := postCount.Load(); got != 0 {
			t.Fatalf("fired POST despite pre-POST WAL failure: postCount=%d", got)
		}
		if got := fdb.updateFaultHits.Load(); got < 1 {
			t.Fatalf("expected pre-POST WAL update fault to be hit, got %d", got)
		}
		rows1, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows1) != 1 || rows1[0].Attempts != 0 {
			t.Fatalf("expected untouched row at attempts=0 after WAL fault, got rows=%+v err=%v", rows1, err)
		}

		// Subcase (b): WAL succeeds, POST returns 201 + sets CommittedOnServer=true,
		// then AckOutbox DELETE faults -> Drain #2 MUST send 0 additional POSTs and ACK cleanly!
		fdb.failUpdateOutbox.Store(false)
		fdb.failDeleteOutbox.Store(true)
		sent2, err2 := st.DrainMessageOutbox(ctx)
		if sent2 != 0 || err2 == nil {
			t.Fatalf("expected AckOutbox fault to surface error, got sent=%d err=%v", sent2, err2)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("expected exactly 1 POST before AckOutbox fault, got %d", got)
		}
		if got := fdb.deleteFaultHits.Load(); got < 1 {
			t.Fatalf("expected AckOutbox delete fault to be hit, got %d", got)
		}
		rows2, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows2) != 1 {
			t.Fatalf("expected 1 row remaining after AckOutbox fault, got rows=%+v err=%v", rows2, err)
		}
		var savedPl messageOutboxPayload
		if err := json.Unmarshal([]byte(rows2[0].PayloadJSON), &savedPl); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		if !savedPl.CommittedOnServer {
			t.Fatalf("expected CommittedOnServer=true persisted after 201 before AckOutbox fault, got %+v", savedPl)
		}

		fdb.failDeleteOutbox.Store(false)
		sent3, err3 := st.DrainMessageOutbox(ctx)
		if err3 != nil || sent3 != 1 {
			t.Fatalf("expected drain 3 to ACK committed row cleanly, got sent=%d err=%v", sent3, err3)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("M3-P2a regression: re-POSTed committed row after AckOutbox fault (postCount=%d)", got)
		}
		if rows3, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows3) != 0 {
			t.Fatalf("expected 0 outbox rows after recovery ACK, got len=%d err=%v", len(rows3), err)
		}
	})

	t.Run("M3-P2c-post1-commits-right-before-post2-reconciles-via-409-and-genuine-409-stays-permanent", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		post1Entered := make(chan struct{})
		post1Canceled := make(chan struct{})
		commitPost1Now := make(chan struct{})
		post1Committed := make(chan struct{})
		var p1EnterOnce, p1CancelOnce sync.Once
		var postCount atomic.Int32
		var serverCommits atomic.Int32
		var mu sync.Mutex
		committedIdem := map[string]string{}

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "SECRET_R6_M3P2C",
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				rawBody, _ := io.ReadAll(r.Body)
				bodyStr := string(rawBody)
				key := r.Header.Get("Idempotency-Key")
				attempt := postCount.Add(1)
				if attempt == 1 {
					p1EnterOnce.Do(func() { close(post1Entered) })
					<-r.Context().Done()
					p1CancelOnce.Do(func() { close(post1Canceled) })
					// Server finishes committing POST 1 asynchronously right as POST 2 arrives!
					go func() {
						<-commitPost1Now
						mu.Lock()
						committedIdem[key] = bodyStr
						mu.Unlock()
						serverCommits.Add(1)
						close(post1Committed)
					}()
					return
				}
				if attempt == 2 {
					// Simulate POST 1 committing 1ns before POST 2 reaches TeamHub's tx.
					close(commitPost1Now)
					<-post1Committed
				}
				mu.Lock()
				prevBody, existed := committedIdem[key]
				mu.Unlock()
				if existed && prevBody != bodyStr {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"idempotency key was used with different input"}}`))
					return
				}
				if key == "genuine_409_key" {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"external key collision"}}`))
					return
				}
				serverCommits.Add(1)
				r.Body = io.NopCloser(strings.NewReader(bodyStr))
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> SECRET_R6_M3P2C", SourceText: "> Alice:\n> SECRET_R6_M3P2C"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", q1.Text+"\n\nkeep race", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{q1},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sent, err: dErr}
		}()
		select {
		case <-post1Entered:
		case res := <-drainCh:
			t.Fatalf("drain exited before POST 1: sent=%d err=%v", res.sent, res.err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for POST 1")
		}

		st.RetractRoomMessage(ctx, "room_general", "msg_1")
		select {
		case <-post1Canceled:
		case <-ctx.Done():
			t.Fatal("POST 1 not canceled")
		}

		res := <-drainCh
		if res.err != nil || res.sent != 1 {
			t.Fatalf("M3-P2c regression: expected atomic 409 reconcile (sent=1, err=nil), got sent=%d err=%v", res.sent, res.err)
		}
		if got := serverCommits.Load(); got != 1 {
			t.Fatalf("M3-P2c regression: produced %d server commits instead of 1", got)
		}

		// Case E: Unrelated genuine 409 IDEMPOTENCY_KEY_REUSED (unchanged payload)
		// must still surface as a permanent error (NOT falsely treated as committed).
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "genuine collision body", nil, nil, SendMessageOptions{
			ClientMessageID: "genuine_409_key",
		}); err != nil {
			t.Fatalf("offline enqueue genuine 409: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		sentGen, errGen := st.DrainMessageOutbox(ctx)
		if sentGen != 0 || !errors.Is(errGen, cache.ErrPermanentOutboxFailure) || !strings.Contains(errGen.Error(), "IDEMPOTENCY_KEY_REUSED") {
			t.Fatalf("expected unchanged-payload 409 to remain permanent error, got sent=%d err=%v", sentGen, errGen)
		}
	})
}

func TestLateEnqueueSameOwnerCacheContextRejectsPostBindCancelWhileParkedOnStoreLock(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	cs := st.Cache()
	session := st.OutboxSession()
	boundCtx, releaseBound := session.Bind(ctx)
	defer releaseBound()
	wCtx, cancelW := context.WithCancel(boundCtx)

	// Hold s.mu.RLock() so sameOwnerCacheContext parks deterministically on s.mu.Lock().
	st.mu.RLock()
	entered := make(chan struct{})
	type res struct {
		dbCtx  context.Context
		cancel context.CancelFunc
		err    error
	}
	resCh := make(chan res, 1)
	go func() {
		close(entered)
		dbCtx, cFn, cErr := st.sameOwnerCacheContext(wCtx, session, cs)
		resCh <- res{dbCtx: dbCtx, cancel: cFn, err: cErr}
	}()
	<-entered

	// Wait until the goroutine is blocked attempting s.mu.Lock() (a second RLock
	// does NOT block while no writer is waiting; once a writer is queued on
	// sync.RWMutex, a probe goroutine calling TryRLock returns false!).
	for st.mu.TryRLock() {
		st.mu.RUnlock()
		runtime.Gosched()
	}

	// Cancel post-Bind child wCtx while sameOwnerCacheContext is parked on s.mu.Lock()!
	cancelW()
	st.mu.RUnlock()

	got := <-resCh
	if got.cancel != nil {
		got.cancel()
	}
	if !errors.Is(got.err, context.Canceled) {
		t.Fatalf("C2 regression: sameOwnerCacheContext returned err=%v (dbCtx=%v) after post-Bind cancel while parked on s.mu.Lock, want context.Canceled", got.err, got.dbCtx)
	}
}

func TestEmbedder3StepInversionNeverResurrectsAfter512EvictionsOrOverwritesNewerState(t *testing.T) {
	t.Parallel()

	t.Run("L1-P1-paused-embedding-after-512-tombstone-evictions-never-resurrects", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		embedEntered := make(chan struct{})
		releaseEmbed := make(chan struct{})
		freeEmbed := sync.OnceFunc(func() { close(releaseEmbed) })
		t.Cleanup(freeEmbed)
		var gateEmbed atomic.Bool
		var enterOnce sync.Once
		var heldLockHits atomic.Int32

		embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "mlx_swift",
					"data":    []map[string]string{{"id": string(edgemodel.ModelEmbedMultilingual)}},
				})
			case "/v1/embeddings":
				if !st.cacheWriteMu.TryLock() {
					heldLockHits.Add(1)
				} else {
					st.cacheWriteMu.Unlock()
				}
				if !st.outboxMu.TryLock() {
					heldLockHits.Add(1)
				} else {
					st.outboxMu.Unlock()
				}
				if gateEmbed.Load() {
					enterOnce.Do(func() { close(embedEntered) })
					select {
					case <-releaseEmbed:
					case <-r.Context().Done():
						return
					}
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{{"index": 0, "embedding": []float32{1.0, 0.0, 0.0, 0.0}}},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(embedSrv.Close)

		em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto", BridgeURL: embedSrv.URL, MaxMemoryMB: 2048})
		if probe := em.ProbeBridge(ctx); !probe.BridgeReachable {
			t.Fatalf("embed bridge unreachable: %+v", probe)
		}
		cs := st.Cache()
		st.mu.Lock()
		st.edgeModel = em
		st.mu.Unlock()
		st.attachCacheEmbedder(cs)

		seq5 := int64(5)
		msg := api.Message{
			ID:         "msg_l1_p1_evicted",
			TenantID:   "ten_1",
			RoomID:     "room_general",
			RoomSeq:    &seq5,
			Author:     api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"},
			RawMessage: "SECRET_L1_P1_EVICTED_TOMBSTONE",
			CreatedAt:  time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC),
		}

		session := st.OutboxSession()
		gateEmbed.Store(true)
		writeDone := make(chan error, 1)
		go func() {
			writeDone <- st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{msg})
		}()
		select {
		case <-embedEntered:
		case err := <-writeDone:
			t.Fatalf("writeRoomMessagesToCache exited before embedding pause: err=%v", err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for embedding HTTP call")
		}

		// Retract msg_l1_p1_evicted while embedding HTTP is paused, verify deletion,
		// then retract 520 more IDs to evict its bounded per-room tombstone!
		gateEmbed.Store(false)
		st.RetractRoomMessage(ctx, "room_general", "msg_l1_p1_evicted")
		evictIDs := make([]string, 520)
		for i := range evictIDs {
			evictIDs[i] = fmt.Sprintf("msg_evict_%04d", i)
		}
		st.RetractRoomMessages(ctx, "room_general", evictIDs)
		st.mu.RLock()
		stillInTombstones := st.retractedMessages["room_general"]["msg_l1_p1_evicted"]
		st.mu.RUnlock()
		if stillInTombstones {
			t.Fatal("expected msg_l1_p1_evicted to be evicted from bounded 512 tombstone set")
		}

		// Release paused embedding HTTP call -> MUST NOT resurrect message, FTS, or vector!
		freeEmbed()
		if err := <-writeDone; err != nil {
			t.Fatalf("writeRoomMessagesToCache: %v", err)
		}
		if got := heldLockHits.Load(); got != 0 {
			t.Fatalf("embedding HTTP ran under cacheWriteMu/outboxMu %d times", got)
		}

		if msgs, err := cs.ListMessages(ctx, "room_general", 50); err != nil {
			t.Fatalf("ListMessages: %v", err)
		} else {
			for _, m := range msgs {
				if m.ID == "msg_l1_p1_evicted" || strings.Contains(m.RawMessage, "SECRET_L1_P1_EVICTED_TOMBSTONE") {
					t.Fatalf("L1-P1 regression: resurrected deleted message after tombstone eviction: %+v", m)
				}
			}
		}
		if hits, err := cs.Search(ctx, "SECRET_L1_P1_EVICTED_TOMBSTONE", 10); err != nil || len(hits) != 0 {
			t.Fatalf("L1-P1 regression: resurrected FTS entry: hits=%+v err=%v", hits, err)
		}
		if vhits, err := cs.VectorSearch(ctx, []float32{1.0, 0.0, 0.0, 0.0}, 20); err != nil {
			t.Fatalf("VectorSearch: %v", err)
		} else {
			for _, h := range vhits {
				if h.EntityID == "msg_l1_p1_evicted" {
					t.Fatalf("L1-P1 regression: resurrected vector entry: %+v", h)
				}
			}
		}
	})

	t.Run("L1-P2-paused-embedding-never-overwrites-newer-message-body-room-title-or-vector", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		st, _, _, _ := newTargetComputerTestStore(t, srv)
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		waitInitialConnectSettled(t, ctx, st)

		oldMsgPaused := make(chan struct{})
		releaseOldMsg := make(chan struct{})
		freeOldMsg := sync.OnceFunc(func() { close(releaseOldMsg) })
		t.Cleanup(freeOldMsg)

		oldRoomPaused := make(chan struct{})
		releaseOldRoom := make(chan struct{})
		freeOldRoom := sync.OnceFunc(func() { close(releaseOldRoom) })
		t.Cleanup(freeOldRoom)

		var msgPauseOnce, roomPauseOnce sync.Once
		var heldLockHits atomic.Int32

		embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "mlx_swift",
					"data":    []map[string]string{{"id": string(edgemodel.ModelEmbedMultilingual)}},
				})
			case "/v1/embeddings":
				if !st.cacheWriteMu.TryLock() {
					heldLockHits.Add(1)
				} else {
					st.cacheWriteMu.Unlock()
				}
				if !st.outboxMu.TryLock() {
					heldLockHits.Add(1)
				} else {
					st.outboxMu.Unlock()
				}
				rawBody, _ := io.ReadAll(r.Body)
				bodyStr := string(rawBody)
				vec := []float32{0.0, 1.0, 0.0, 0.0} // newer vector
				if strings.Contains(bodyStr, "OLD_MESSAGE_BODY") {
					vec = []float32{1.0, 0.0, 0.0, 0.0} // stale vector
					msgPauseOnce.Do(func() { close(oldMsgPaused) })
					select {
					case <-releaseOldMsg:
					case <-r.Context().Done():
						return
					}
				} else if strings.Contains(bodyStr, "OLD_ROOM_TITLE") {
					vec = []float32{1.0, 0.0, 0.0, 0.0} // stale vector
					roomPauseOnce.Do(func() { close(oldRoomPaused) })
					select {
					case <-releaseOldRoom:
					case <-r.Context().Done():
						return
					}
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{{"index": 0, "embedding": vec}},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(embedSrv.Close)

		em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto", BridgeURL: embedSrv.URL, MaxMemoryMB: 2048})
		if probe := em.ProbeBridge(ctx); !probe.BridgeReachable {
			t.Fatalf("embed bridge unreachable: %+v", probe)
		}
		cs := st.Cache()
		st.mu.Lock()
		st.edgeModel = em
		st.mu.Unlock()
		st.attachCacheEmbedder(cs)

		session := st.OutboxSession()
		now := time.Date(2026, 12, 30, 10, 15, 0, 0, time.UTC)
		seq8 := int64(8)

		// 1. Message L1-P2: pause old message embedding, persist newer body + newer vector, then release old embedding.
		oldMsg := api.Message{
			ID: "msg_l1_p2", TenantID: "ten_1", RoomID: "room_general", RoomSeq: &seq8,
			Author: api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"}, RawMessage: "OLD_MESSAGE_BODY", CreatedAt: now,
		}
		newMsg := oldMsg
		newMsg.RawMessage = "NEW_MESSAGE_BODY"

		oldMsgDone := make(chan error, 1)
		go func() {
			oldMsgDone <- st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{oldMsg})
		}()
		select {
		case <-oldMsgPaused:
		case err := <-oldMsgDone:
			t.Fatalf("old message write exited before pause: %v", err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for old message embedding pause")
		}

		if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{newMsg}); err != nil {
			t.Fatalf("newer writeRoomMessagesToCache: %v", err)
		}
		freeOldMsg()
		if err := <-oldMsgDone; err != nil {
			t.Fatalf("old writeRoomMessagesToCache: %v", err)
		}

		// 2. Room L1-P2: pause old room embedding, persist newer title + newer vector, then release old embedding.
		oldRoom := api.RoomListItem{
			ID: "room_general", TenantID: "ten_1", Kind: "group", Name: "OLD_ROOM_TITLE", CreatedAt: now, UpdatedAt: now,
		}
		newRoom := oldRoom
		newRoom.Name = "NEW_ROOM_TITLE"

		st.mu.Lock()
		st.rooms = []api.RoomListItem{oldRoom}
		st.mu.Unlock()
		oldRoomDone := make(chan error, 1)
		go func() {
			oldRoomDone <- st.writeRoomsToCache(ctx, session, cs, []api.RoomListItem{oldRoom})
		}()
		select {
		case <-oldRoomPaused:
		case err := <-oldRoomDone:
			t.Fatalf("old room write exited before pause: %v", err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for old room embedding pause")
		}

		st.mu.Lock()
		st.rooms = []api.RoomListItem{newRoom}
		st.mu.Unlock()
		if err := st.writeRoomsToCache(ctx, session, cs, []api.RoomListItem{newRoom}); err != nil {
			t.Fatalf("newer writeRoomsToCache: %v", err)
		}
		freeOldRoom()
		if err := <-oldRoomDone; err != nil {
			t.Fatalf("old writeRoomsToCache: %v", err)
		}

		if got := heldLockHits.Load(); got != 0 {
			t.Fatalf("embedding HTTP ran under cacheWriteMu/outboxMu %d times", got)
		}

		// Assert newer message body AND newer message vector survived!
		msgs, err := cs.ListMessages(ctx, "room_general", 50)
		if err != nil {
			t.Fatalf("ListMessages: %v", err)
		}
		foundNewMsg := false
		for _, m := range msgs {
			if m.ID == "msg_l1_p2" {
				foundNewMsg = true
				if m.RawMessage != "NEW_MESSAGE_BODY" {
					t.Fatalf("L1-P2 regression: stale message write overwrote newer body: got %q", m.RawMessage)
				}
			}
		}
		if !foundNewMsg {
			t.Fatal("missing msg_l1_p2 in SQLite")
		}

		// Assert newer room title survived!
		rooms, err := cs.ListRooms(ctx, "ten_1")
		if err != nil {
			t.Fatalf("ListRooms: %v", err)
		}
		foundNewRoom := false
		for _, rm := range rooms {
			if rm.ID == "room_general" {
				foundNewRoom = true
				if rm.Name != "NEW_ROOM_TITLE" {
					t.Fatalf("L1-P2 regression: stale room write overwrote newer title: got %q", rm.Name)
				}
			}
		}
		if !foundNewRoom {
			t.Fatal("missing room_general in SQLite")
		}

		// Assert VectorSearch matches newer vector [0,1,0,0] and NOT stale vector [1,0,0,0]!
		staleHits, err := cs.VectorSearch(ctx, []float32{1.0, 0.0, 0.0, 0.0}, 20)
		if err != nil {
			t.Fatalf("VectorSearch stale: %v", err)
		}
		for _, h := range staleHits {
			if h.EntityID == "msg_l1_p2" || h.EntityID == "room_general" {
				t.Fatalf("L1-P2 regression: stale vector overwrote newer vector for %s: %+v", h.EntityID, h)
			}
		}
		newHits, err := cs.VectorSearch(ctx, []float32{0.0, 1.0, 0.0, 0.0}, 20)
		if err != nil {
			t.Fatalf("VectorSearch new: %v", err)
		}
		var hasNewMsgVec, hasNewRoomVec bool
		for _, h := range newHits {
			if h.EntityID == "msg_l1_p2" && h.Snippet == "NEW_MESSAGE_BODY" {
				hasNewMsgVec = true
			}
			if h.EntityID == "room_general" && h.Title == "NEW_ROOM_TITLE" {
				hasNewRoomVec = true
			}
		}
		if !hasNewMsgVec || !hasNewRoomVec {
			t.Fatalf("expected newer vectors for both msg_l1_p2 and room_general, got hits=%+v", newHits)
		}
	})
}

func TestMixedQuoteR7CallerSuppliedKeyAndDoubleFaultCommittedTracking(t *testing.T) {
	t.Parallel()

	t.Run("F1a-caller-supplied-preexisting-key-409-never-falsely-reports-sent", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		const callerKey = "caller_preexisting_key_f1a"
		post1Entered := make(chan struct{})
		post1Canceled := make(chan struct{})
		var p1EnterOnce, p1CancelOnce sync.Once
		var postCount atomic.Int32
		var commitsForThisSend atomic.Int32

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "SECRET_F1A",
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				_, _ = io.ReadAll(r.Body)
				attempt := postCount.Add(1)
				if attempt == 1 {
					// Proxy drops POST 1 (B1) before reaching the server.
					p1EnterOnce.Do(func() { close(post1Entered) })
					<-r.Context().Done()
					p1CancelOnce.Do(func() { close(post1Canceled) })
					return
				}
				// Server already had an UNRELATED committed message under callerKey,
				// so POST 2 (B2) receives 409 IDEMPOTENCY_KEY_REUSED.
				if r.Header.Get("Idempotency-Key") == callerKey {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(http.StatusConflict)
					_, _ = w.Write([]byte(`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"key belongs to an unrelated message"}}`))
					return
				}
				commitsForThisSend.Add(1)
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> SECRET_F1A", SourceText: "> Alice:\n> SECRET_F1A"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", q1.Text+"\n\nkeep f1a", nil, nil, SendMessageOptions{
			ClientMessageID: callerKey,
			InlineQuotes:    []InlineQuote{q1},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sent, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sent, err: dErr}
		}()
		select {
		case <-post1Entered:
		case res := <-drainCh:
			t.Fatalf("drain exited before POST 1: sent=%d err=%v", res.sent, res.err)
		case <-ctx.Done():
			t.Fatal("timed out waiting for POST 1")
		}

		st.RetractRoomMessage(ctx, "room_general", "msg_1")
		select {
		case <-post1Canceled:
		case <-ctx.Done():
			t.Fatal("POST 1 not canceled")
		}

		res := <-drainCh
		if res.sent != 0 {
			t.Fatalf("F1a regression: caller-supplied key 409 falsely reported sent=%d (want 0)", res.sent)
		}
		if res.err == nil || !errors.Is(res.err, cache.ErrPermanentOutboxFailure) || !strings.Contains(res.err.Error(), "IDEMPOTENCY_KEY_REUSED") {
			t.Fatalf("expected permanent 409 IDEMPOTENCY_KEY_REUSED error, got err=%v", res.err)
		}
		if got := commitsForThisSend.Load(); got != 0 {
			t.Fatalf("unexpected commitsForThisSend=%d", got)
		}
	})

	t.Run("F1b-double-fault-update-and-ack-after-201-never-reposts-on-drain2", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var postCount atomic.Int32
		var faultDB *r6FaultOutboxDB
		var dbMu sync.Mutex

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				postCount.Add(1)
				// Arm BOTH SQLite UPDATE (CommittedOnServer=true) AND DELETE (AckOutbox)
				// to fail immediately after the server accepts the 201 POST!
				dbMu.Lock()
				fdb := faultDB
				dbMu.Unlock()
				if fdb != nil {
					fdb.failUpdateOutbox.Store(true)
					fdb.failDeleteOutbox.Store(true)
				}
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			rawDB, openErr := baseOpener(oCtx, path, busyTimeout)
			if openErr != nil {
				return nil, openErr
			}
			wrapped := &r6FaultOutboxDB{DB: rawDB}
			dbMu.Lock()
			faultDB = wrapped
			dbMu.Unlock()
			return wrapped, nil
		}
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", "double-fault-after-201", nil, nil, SendMessageOptions{}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		sent1, err1 := st.DrainMessageOutbox(ctx)
		if sent1 != 0 || err1 == nil {
			t.Fatalf("expected Drain 1 AckOutbox failure, got sent=%d err=%v", sent1, err1)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("expected 1 POST on Drain 1, got %d", got)
		}
		dbMu.Lock()
		fdb := faultDB
		dbMu.Unlock()
		if fdb.updateFaultHits.Load() < 1 || fdb.deleteFaultHits.Load() < 1 {
			t.Fatalf("expected both UPDATE and DELETE faults hit, got update=%d delete=%d",
				fdb.updateFaultHits.Load(), fdb.deleteFaultHits.Load())
		}
		rows1, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows1) != 1 {
			t.Fatalf("expected 1 row still in SQLite after double fault, got rows=%+v err=%v", rows1, err)
		}
		var pl1 messageOutboxPayload
		if err := json.Unmarshal([]byte(rows1[0].PayloadJSON), &pl1); err != nil {
			t.Fatalf("unmarshal payload: %v", err)
		}
		if pl1.CommittedOnServer {
			t.Fatalf("expected SQLite CommittedOnServer=false because UPDATE faulted, got %+v", pl1)
		}
		itemID := rows1[0].ID
		if !st.hasCommittedOutboxItem(itemID) {
			t.Fatalf("expected in-memory committedOutboxItems to track item %d", itemID)
		}

		// Clear faults and run Drain 2: must send 0 extra POSTs and ACK cleanly!
		fdb.failUpdateOutbox.Store(false)
		fdb.failDeleteOutbox.Store(false)
		sent2, err2 := st.DrainMessageOutbox(ctx)
		if err2 != nil || sent2 != 1 {
			t.Fatalf("expected Drain 2 clean ACK, got sent=%d err=%v", sent2, err2)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("F1b regression: sent extra POST on Drain 2 after double fault (postCount=%d)", got)
		}
		if st.hasCommittedOutboxItem(itemID) {
			t.Fatalf("expected in-memory committedOutboxItems cleared onAck for item %d", itemID)
		}
		if rows2, err := st.Cache().ListOutboxByKind(ctx, "message.create"); err != nil || len(rows2) != 0 {
			t.Fatalf("expected 0 outbox rows after Drain 2, got len=%d err=%v", len(rows2), err)
		}
	})
}

func TestEmbedderR7Step1DeletesStaleVectorWhenStep2Canceled(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	msgStep2Entered := make(chan struct{})
	releaseMsgStep2 := make(chan struct{})
	freeMsgStep2 := sync.OnceFunc(func() { close(releaseMsgStep2) })
	t.Cleanup(freeMsgStep2)

	roomStep2Entered := make(chan struct{})
	releaseRoomStep2 := make(chan struct{})
	freeRoomStep2 := sync.OnceFunc(func() { close(releaseRoomStep2) })
	t.Cleanup(freeRoomStep2)

	var msgOnce, roomOnce sync.Once
	embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"backend": "mlx_swift",
				"data":    []map[string]string{{"id": string(edgemodel.ModelEmbedMultilingual)}},
			})
		case "/v1/embeddings":
			rawBody, _ := io.ReadAll(r.Body)
			bodyStr := string(rawBody)
			vec := []float32{1.0, 0.0, 0.0, 0.0}
			if strings.Contains(bodyStr, "NEW_F4A_MSG") {
				vec = []float32{0.0, 1.0, 0.0, 0.0}
				msgOnce.Do(func() { close(msgStep2Entered) })
				select {
				case <-releaseMsgStep2:
				case <-r.Context().Done():
					return
				}
			} else if strings.Contains(bodyStr, "NEW_F4A_ROOM") {
				vec = []float32{0.0, 1.0, 0.0, 0.0}
				roomOnce.Do(func() { close(roomStep2Entered) })
				select {
				case <-releaseRoomStep2:
				case <-r.Context().Done():
					return
				}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"data": []map[string]any{{"index": 0, "embedding": vec}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(embedSrv.Close)

	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto", BridgeURL: embedSrv.URL, MaxMemoryMB: 2048})
	if probe := em.ProbeBridge(ctx); !probe.BridgeReachable {
		t.Fatalf("embed bridge unreachable: %+v", probe)
	}
	cs := st.Cache()
	st.mu.Lock()
	st.edgeModel = em
	st.mu.Unlock()
	st.attachCacheEmbedder(cs)

	session := st.OutboxSession()
	now := time.Date(2026, 12, 30, 11, 50, 0, 0, time.UTC)
	seq9 := int64(9)

	// 1. Seed OLD message + OLD room with vector [1,0,0,0].
	oldMsg := api.Message{
		ID: "msg_f4a", TenantID: "ten_1", RoomID: "room_general", RoomSeq: &seq9,
		Author: api.ActorRef{ID: "act_human_1", DisplayName: "Alex Rivera"}, RawMessage: "OLD_F4A_MSG", CreatedAt: now,
	}
	oldRoom := api.RoomListItem{
		ID: "room_general", TenantID: "ten_1", Kind: "group", Name: "OLD_F4A_ROOM", CreatedAt: now, UpdatedAt: now,
	}
	if err := st.writeRoomMessagesToCache(ctx, session, cs, "room_general", []api.Message{oldMsg}); err != nil {
		t.Fatalf("seed old message: %v", err)
	}
	st.mu.Lock()
	st.rooms = []api.RoomListItem{oldRoom}
	st.mu.Unlock()
	if err := st.writeRoomsToCache(ctx, session, cs, []api.RoomListItem{oldRoom}); err != nil {
		t.Fatalf("seed old room: %v", err)
	}

	// Sanity check: both old vectors are searchable before Step 1 replacement.
	seedHits, err := cs.VectorSearch(ctx, []float32{1.0, 0.0, 0.0, 0.0}, 20)
	if err != nil {
		t.Fatalf("VectorSearch seed: %v", err)
	}
	var seededMsg, seededRoom bool
	for _, h := range seedHits {
		if h.EntityID == "msg_f4a" && strings.Contains(h.Snippet, "OLD_F4A_MSG") {
			seededMsg = true
		}
		if h.EntityID == "room_general" && h.Title == "OLD_F4A_ROOM" {
			seededRoom = true
		}
	}
	if !seededMsg || !seededRoom {
		t.Fatalf("expected seeded old vectors for msg_f4a and room_general, got %+v", seedHits)
	}

	// 2. Write NEW_F4A_MSG, cancel during Step 2 embedding, release Step 2.
	newMsg := oldMsg
	newMsg.RawMessage = "NEW_F4A_MSG"
	msgCtx, cancelMsg := context.WithCancel(ctx)
	msgDone := make(chan error, 1)
	go func() {
		msgDone <- st.writeRoomMessagesToCache(msgCtx, session, cs, "room_general", []api.Message{newMsg})
	}()
	select {
	case <-msgStep2Entered:
	case wErr := <-msgDone:
		t.Fatalf("message write exited before Step 2 pause: %v", wErr)
	case <-ctx.Done():
		t.Fatal("timed out waiting for message Step 2 pause")
	}
	cancelMsg()
	freeMsgStep2()
	if err := <-msgDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from canceled Step 2 message write, got %v", err)
	}

	// 3. Write NEW_F4A_ROOM, cancel during Step 2 embedding, release Step 2.
	newRoom := oldRoom
	newRoom.Name = "NEW_F4A_ROOM"
	st.mu.Lock()
	st.rooms = []api.RoomListItem{newRoom}
	st.mu.Unlock()
	roomCtx, cancelRoom := context.WithCancel(ctx)
	roomDone := make(chan error, 1)
	go func() {
		roomDone <- st.writeRoomsToCache(roomCtx, session, cs, []api.RoomListItem{newRoom})
	}()
	select {
	case <-roomStep2Entered:
	case wErr := <-roomDone:
		t.Fatalf("room write exited before Step 2 pause: %v", wErr)
	case <-ctx.Done():
		t.Fatal("timed out waiting for room Step 2 pause")
	}
	cancelRoom()
	freeRoomStep2()
	if err := <-roomDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from canceled Step 2 room write, got %v", err)
	}

	// 4. Verify SQLite has NEW body/title, 0 old FTS hits, and 0 stale VectorSearch snippets!
	if ftsHits, err := cs.Search(ctx, "OLD_F4A_MSG", 10); err != nil || len(ftsHits) != 0 {
		t.Fatalf("expected 0 old message FTS hits, got %+v err=%v", ftsHits, err)
	}
	if ftsHits, err := cs.Search(ctx, "OLD_F4A_ROOM", 10); err != nil || len(ftsHits) != 0 {
		t.Fatalf("expected 0 old room FTS hits, got %+v err=%v", ftsHits, err)
	}
	afterHits, err := cs.VectorSearch(ctx, []float32{1.0, 0.0, 0.0, 0.0}, 20)
	if err != nil {
		t.Fatalf("VectorSearch after cancel: %v", err)
	}
	for _, h := range afterHits {
		if h.EntityID == "msg_f4a" || h.EntityID == "room_general" ||
			strings.Contains(h.Snippet, "OLD_F4A_MSG") || strings.Contains(h.Title, "OLD_F4A_ROOM") {
			t.Fatalf("F4a regression: stale vector survived Step 1 update after Step 2 cancel: %+v", h)
		}
	}
}

func TestMixedQuoteR8RecordCommittedOutboxGuardsWorkspaceOwnership(t *testing.T) {
	t.Parallel()
	srvA, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	t.Cleanup(srvA.Close)

	srvB, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	t.Cleanup(srvB.Close)

	var hostBPosts atomic.Int32
	srvB.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			hostBPosts.Add(1)
		}
		return false
	})

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srvA.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect A: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	// Enqueue row ID 1 in Workspace A.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "workspace A row 1", nil, nil, SendMessageOptions{}); err != nil {
		t.Fatalf("offline enqueue A: %v", err)
	}
	rowsA, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsA) != 1 || rowsA[0].ID != 1 {
		t.Fatalf("expected Workspace A row ID 1, got rows=%+v err=%v", rowsA, err)
	}

	// Pause Drain A right after HTTP 201 and right before recordCommittedOutboxItem(sessionA, 1).
	pausedBeforeRecord := make(chan struct{})
	releaseRecord := make(chan struct{})
	freeRecord := sync.OnceFunc(func() { close(releaseRecord) })
	t.Cleanup(freeRecord)
	var pauseOnce sync.Once
	st.mu.Lock()
	st.testBeforeRecordCommittedOutbox = func(itemID int64) {
		if itemID == 1 {
			pauseOnce.Do(func() { close(pausedBeforeRecord) })
			<-releaseRecord
		}
	}
	st.online = true
	st.mu.Unlock()

	drainADone := make(chan error, 1)
	go func() {
		_, dErr := st.DrainMessageOutbox(ctx)
		drainADone <- dErr
	}()
	select {
	case <-pausedBeforeRecord:
	case dErr := <-drainADone:
		t.Fatalf("Drain A exited before recordCommittedOutboxItem barrier: %v", dErr)
	case <-ctx.Done():
		t.Fatal("timed out waiting for Drain A post-201 barrier")
	}

	// Switch to a brand-new Workspace B (different host + cache DB) while Drain A is paused.
	// Note: Drain A currently holds messageDrainMu, so do NOT call WaitBackgroundDrains before
	// releasing Drain A; immediately call SetOnline(false) so Workspace B stays offline while we
	// enqueue row ID 1 and resume stale Drain A.
	st.mu.Lock()
	st.testBeforeRecordCommittedOutbox = nil
	st.mu.Unlock()
	st.Disconnect()
	if _, err := st.LoginDirect(ctx, srvB.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect B: %v", err)
	}
	st.SetOnline(false)

	// Enqueue an unrelated row in Workspace B, which also receives SQLite autoincrement ID 1!
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "workspace B row 1", nil, nil, SendMessageOptions{}); err != nil {
		t.Fatalf("offline enqueue B: %v", err)
	}
	rowsB, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsB) != 1 || rowsB[0].ID != 1 {
		t.Fatalf("expected Workspace B row ID 1, got rows=%+v err=%v", rowsB, err)
	}

	// Resume old Workspace A send -> must NOT poison Workspace B's committedOutboxItems[1]!
	freeRecord()
	<-drainADone

	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains offline: %v", err)
	}
	if st.hasCommittedOutboxItem(1) {
		t.Fatal("R8 Fix 1 regression: stale Workspace A 201 marked Workspace B row ID 1 as committed")
	}
	if got := hostBPosts.Load(); got != 0 {
		t.Fatalf("expected 0 Host B posts while offline, got %d", got)
	}

	// Bring Workspace B online and drain -> row ID 1 MUST be POSTed to Host B (NOT suppressed!).
	st.SetOnline(true)
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains online: %v", err)
	}
	if _, errB := st.DrainMessageOutbox(ctx); errB != nil {
		t.Fatalf("Workspace B drain failed: %v", errB)
	}
	if got := hostBPosts.Load(); got != 1 {
		t.Fatalf("R8 Fix 1 regression: Workspace B row ID 1 was suppressed instead of POSTed (hostBPosts=%d)", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("expected Workspace B outbox drained cleanly, got rows=%+v err=%v", rowsAfter, err)
	}
}

func TestRetractionCommittedOutboxScrubPreservesCommittedFlagAndZeroDuplicatePosts(t *testing.T) {
	t.Parallel()

	t.Run("F2a-retraction-scrubs-committed-outbox-row-plaintext-after-ack-fault", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var postCount atomic.Int32
		var faultDB *r6FaultOutboxDB
		var dbMu sync.Mutex

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_1" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_1", TenantID: "ten_1", RoomID: "room_general", RawMessage: "SECRET_F2A_QUOTED",
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				postCount.Add(1)
				dbMu.Lock()
				fdb := faultDB
				dbMu.Unlock()
				if fdb != nil {
					fdb.failDeleteOutbox.Store(true)
				}
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dir := t.TempDir()
		baseOpener := cache.NewFastTestOpener()
		opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
			rawDB, openErr := baseOpener(oCtx, path, busyTimeout)
			if openErr != nil {
				return nil, openErr
			}
			wrapped := &r6FaultOutboxDB{DB: rawDB}
			dbMu.Lock()
			faultDB = wrapped
			dbMu.Unlock()
			return wrapped, nil
		}
		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		q1 := InlineQuote{MessageID: "msg_1", Text: "> Alice:\n> SECRET_F2A_QUOTED", SourceText: "> Alice:\n> SECRET_F2A_QUOTED"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", q1.Text+"\n\nkeep f2a", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{q1},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		// Drain 1 receives 201 + sets CommittedOnServer=true, then AckOutbox DELETE fails.
		sent1, err1 := st.DrainMessageOutbox(ctx)
		if sent1 != 0 || err1 == nil {
			t.Fatalf("expected AckOutbox fault on Drain 1, got sent=%d err=%v", sent1, err1)
		}

		// Retract msg_1 while CommittedOnServer=true row is still in outbox_queue.
		ev := st.RetractRoomMessage(ctx, "room_general", "msg_1")
		if ev.OutboxUpdatedCount < 1 {
			t.Fatalf("F2a regression: expected CommittedOnServer outbox row scrubbed, got ev=%+v", ev)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 committed-pending-ACK row, got rows=%+v err=%v", rows, err)
		}
		if strings.Contains(rows[0].PayloadJSON, "SECRET_F2A_QUOTED") {
			t.Fatalf("F2a regression: withdrawn plaintext remained in CommittedOnServer outbox row: %s", rows[0].PayloadJSON)
		}
		var pl messageOutboxPayload
		if err := json.Unmarshal([]byte(rows[0].PayloadJSON), &pl); err != nil {
			t.Fatalf("unmarshal scrubbed committed payload: %v", err)
		}
		if !pl.CommittedOnServer || pl.RawMessage != "keep f2a" {
			t.Fatalf("unexpected scrubbed committed payload: %+v", pl)
		}

		// Drain 2 after DELETE recovers: must ACK cleanly with 0 extra POSTs.
		dbMu.Lock()
		faultDB.failDeleteOutbox.Store(false)
		dbMu.Unlock()
		sent2, err2 := st.DrainMessageOutbox(ctx)
		if err2 != nil || sent2 != 1 {
			t.Fatalf("expected Drain 2 clean ACK, got sent=%d err=%v", sent2, err2)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("expected 1 POST total, got %d", got)
		}
	})

}

func setFakeRoomMessagesPage(srv *testutil.FakeServer, roomID string, getPage func() api.MessagePage) {
	path := "/v0/rooms/" + roomID + "/messages"
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == path {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(getPage())
			return true
		}
		return false
	})
}

// [1] P1 F1a Fail-Closed Polarity Inversion:
// Legacy/R6 persisted outbox rows omitting store_generated_client_msg_id (even
// with legacy caller_supplied_client_msg_id: false) MUST fail closed on 409
// IDEMPOTENCY_KEY_REUSED and never falsely report sent=1.
func TestMixedQuoteR9LegacyRowFailClosedPolarity409(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var postCount atomic.Int32
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			postCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"IDEMPOTENCY_KEY_REUSED","message":"idempotency key reused with different payload"}}`))
			return true
		}
		return false
	})

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	legacyPayload := map[string]any{
		"raw_message":                   "sanitized legacy text",
		"segments":                      []map[string]any{{"type": "text", "content": "sanitized legacy text"}},
		"tenant_id":                     st.OutboxSession().TenantID,
		"caller_supplied_client_msg_id": false,
		"attempted_idempotency_key":     "legacy-preexisting-key-1",
		"attempted_payload_sha256":      strings.Repeat("a", 64),
	}
	if err := st.Cache().EnqueueOutbox(ctx, "legacy-preexisting-key-1", "message.create", "room_general", legacyPayload); err != nil {
		t.Fatalf("EnqueueOutbox legacy: %v", err)
	}

	sent, dErr := st.DrainMessageOutbox(ctx)
	if postCount.Load() != 1 {
		t.Fatalf("expected 1 POST attempt, got %d", postCount.Load())
	}
	if sent != 0 {
		t.Fatalf("R9 [1] regression: legacy outbox row missing store_generated_client_msg_id reconciled 409 as sent=%d (want 0)", sent)
	}
	if !errors.Is(dErr, cache.ErrPermanentOutboxFailure) || !strings.Contains(dErr.Error(), "409") || !strings.Contains(dErr.Error(), "IDEMPOTENCY_KEY_REUSED") {
		t.Fatalf("expected permanent 409 IDEMPOTENCY_KEY_REUSED error for legacy row, got err=%v", dErr)
	}
	if st.hasCommittedOutboxItem(1) {
		t.Fatal("R9 [1] regression: legacy 409 marked committedOutboxItems[1]")
	}

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "fresh auto key msg", nil, nil, SendMessageOptions{}); err != nil {
		t.Fatalf("SendMessageWithOptions offline: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 fresh outbox row, got rows=%+v err=%v", rows, err)
	}
	var pl messageOutboxPayload
	if err := json.Unmarshal([]byte(rows[0].PayloadJSON), &pl); err != nil {
		t.Fatalf("unmarshal fresh payload: %v", err)
	}
	if !pl.StoreGeneratedClientMsgID {
		t.Fatal("expected fresh auto-generated outbox payload to set StoreGeneratedClientMsgID=true")
	}
}

type r9FaultSelectMessagesDB struct {
	cache.DB
	failSelectMessages atomic.Bool
	faultHits          atomic.Int32
}

func (d *r9FaultSelectMessagesDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if d.failSelectMessages.Load() && strings.Contains(sql, "SELECT payload_json FROM messages") {
		d.faultHits.Add(1)
		return cache.Rows{}, errors.New("injected SELECT payload_json FROM messages fault")
	}
	return d.DB.Query(ctx, sql, args...)
}

// [4] P1 F2c Reconcile Snapshot().Rooms Preview in flushPendingCacheScrubsUnderCacheMu:
// When Phase 2 fails on SELECT payload_json FROM messages and RetryPendingCacheScrubs
// later succeeds, Snapshot().Rooms preview MUST be reconciled cleanly.
func TestRetractionR9RetryPendingCacheScrubsReconcilesSnapshotRoomsPreview(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var (
		dbMu    sync.Mutex
		faultDB *r9FaultSelectMessagesDB
	)
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		rawDB, openErr := baseOpener(oCtx, path, busyTimeout)
		if openErr != nil {
			return nil, openErr
		}
		wrapped := &r9FaultSelectMessagesDB{DB: rawDB}
		dbMu.Lock()
		faultDB = wrapped
		dbMu.Unlock()
		return wrapped, nil
	}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir(), CacheOpener: opener})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	now := time.Now().UTC()
	seq1, seq2, seq3 := int64(1), int64(2), int64(3)
	tid := st.OutboxSession().TenantID
	prevMsg := api.Message{
		ID: "msg_retry_prev", TenantID: tid, RoomID: "room_general", RoomSeq: &seq1,
		Author: api.ActorRef{ID: "u_bob", DisplayName: "Bob"}, RawMessage: "clean earlier preview", CreatedAt: now,
	}
	srcID := "msg_retry_src"
	srcMsg := api.Message{
		ID: srcID, TenantID: tid, RoomID: "room_general", RoomSeq: &seq2,
		Author: api.ActorRef{ID: "u_alice", DisplayName: "Alice"}, RawMessage: "secret_retry_preview", CreatedAt: now.Add(time.Second),
	}
	replyMsg := api.Message{
		ID: "msg_retry_reply", TenantID: tid, RoomID: "room_general", RoomSeq: &seq3,
		Author:           api.ActorRef{ID: "u_bob", DisplayName: "Bob"},
		RawMessage:       "keep retry reply",
		ReplyToMessageID: &srcID,
		ContextMessages:  []api.MessageContextPreview{{MessageID: srcID, RawMessage: "secret_retry_preview"}},
		CreatedAt:        now.Add(2 * time.Second),
	}
	if err := st.Cache().UpsertMessages(ctx, []api.Message{prevMsg, srcMsg, replyMsg}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	st.mu.Lock()
	st.roomMessages["room_general"] = []api.Message{prevMsg, srcMsg, replyMsg}
	for i := range st.rooms {
		if st.rooms[i].ID == "room_general" {
			st.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID: srcMsg.ID, RoomSeq: seq2, RawMessage: srcMsg.RawMessage, Author: srcMsg.Author, CreatedAt: srcMsg.CreatedAt,
			}
		}
	}
	st.mu.Unlock()

	dbMu.Lock()
	fdb := faultDB
	dbMu.Unlock()
	fdb.failSelectMessages.Store(true)

	st.RetractRoomMessage(ctx, "room_general", srcID)
	if fdb.faultHits.Load() < 1 || st.PendingCacheScrubCount() == 0 {
		t.Fatalf("expected Phase 2 fault and pending scrub > 0, got hits=%d pending=%d", fdb.faultHits.Load(), st.PendingCacheScrubCount())
	}

	// Simulate a stale room preview carrying the withdrawn message before RetryPendingCacheScrubs runs.
	st.mu.Lock()
	for i := range st.rooms {
		if st.rooms[i].ID == "room_general" {
			st.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID: srcMsg.ID, RoomSeq: seq2, RawMessage: srcMsg.RawMessage, Author: srcMsg.Author, CreatedAt: srcMsg.CreatedAt,
			}
		}
	}
	st.mu.Unlock()

	notified := make(chan struct{}, 4)
	st.SetNotifier(func() {
		select {
		case notified <- struct{}{}:
		default:
		}
	})
	t.Cleanup(func() { st.SetNotifier(nil) })

	fdb.failSelectMessages.Store(false)
	if err := st.RetryPendingCacheScrubs(ctx); err != nil {
		t.Fatalf("RetryPendingCacheScrubs: %v", err)
	}
	if got := st.PendingCacheScrubCount(); got != 0 {
		t.Fatalf("expected pending scrub count 0 after retry, got %d", got)
	}
	select {
	case <-notified:
	case <-time.After(2 * time.Second):
		t.Fatal("expected OnNotify after RetryPendingCacheScrubs reconciled Snapshot().Rooms")
	}
	snap := st.Snapshot()
	foundRoom := false
	for _, r := range snap.Rooms {
		if r.ID == "room_general" {
			foundRoom = true
			if r.LatestMessage == nil || r.LatestMessage.ID != replyMsg.ID || r.LatestMessage.RawMessage != "keep retry reply" || strings.Contains(r.LatestMessage.RawMessage, "secret_retry_preview") {
				t.Fatalf("RetryPendingCacheScrubs regression: Snapshot().Rooms preview still exposes withdrawn message: %+v", r.LatestMessage)
			}
		}
	}
	if !foundRoom {
		t.Fatal("expected room_general in Snapshot().Rooms")
	}
	cachedMsgs, err := st.Cache().ListMessages(ctx, "room_general", 10)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	for _, cm := range cachedMsgs {
		if cm.ID == srcID {
			t.Fatalf("expected %s deleted from SQLite after RetryPendingCacheScrubs", srcID)
		}
		if cm.ID == replyMsg.ID && (cm.ReplyToMessageID != nil || len(cm.ContextMessages) != 0) {
			t.Fatalf("expected structured reply/context refs scrubbed from SQLite message, got %+v", cm)
		}
	}
	ftsHits, err := st.Cache().Search(ctx, "secret_retry_preview", 10)
	if err != nil || len(ftsHits) != 0 {
		t.Fatalf("expected 0 FTS hits after retry, got %+v err=%v", ftsHits, err)
	}
}

// [5] P1 F2d RefreshActiveHost Must Never Reuse Withdrawn RAM Tail:
// When RAM holds tail message M and RefreshActiveHost returns latest_message with
// ID == M, MessageKind == "withdrawn", and empty text, BOTH Snapshot().Rooms and
// SQLite rooms.payload_json MUST roll back to the clean earlier message (or nil),
// never reusing raw RAM tail M.
func TestRetractionR9RefreshActiveHostNeverReusesWithdrawnRAMTail(t *testing.T) {
	t.Parallel()

	for _, singleMsg := range []bool{false, true} {
		name := "with-clean-earlier-message"
		if singleMsg {
			name = "single-withdrawn-tail-becomes-nil"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			now := time.Now().UTC()
			seq1, seq2 := int64(1), int64(2)
			initialMsgs := []api.Message{
				{ID: "msg_tail", TenantID: "ten_1", RoomID: "room_general", RoomSeq: &seq2, Author: api.ActorRef{ID: "u_alice", DisplayName: "Alice"}, RawMessage: "secret withdrawn tail", CreatedAt: now.Add(time.Second)},
			}
			if !singleMsg {
				initialMsgs = append([]api.Message{
					{ID: "msg_prev", TenantID: "ten_1", RoomID: "room_general", RoomSeq: &seq1, Author: api.ActorRef{ID: "u_bob", DisplayName: "Bob"}, RawMessage: "clean earlier message", CreatedAt: now},
				}, initialMsgs...)
			}
			setFakeRoomMessagesPage(srv, "room_general", func() api.MessagePage {
				return api.MessagePage{
					Items:           initialMsgs,
					Page:            api.PageMeta{HasMore: false, Limit: 50},
					SnapshotRoomSeq: seq2,
				}
			})

			var (
				returnWithdrawnLatest atomic.Bool
				interceptHits         atomic.Int32
			)
			targetURL, _ := url.Parse(srv.URL)
			rp := httputil.NewSingleHostReverseProxy(targetURL)
			proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if returnWithdrawnLatest.Load() && r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms" {
					rec := httptest.NewRecorder()
					rp.ServeHTTP(rec, r)
					var payload struct {
						Items []api.RoomListItem `json:"items"`
					}
					if json.Unmarshal(rec.Body.Bytes(), &payload) == nil {
						for i := range payload.Items {
							if payload.Items[i].ID == "room_general" {
								payload.Items[i].LatestMessage = &api.LatestMessageSummary{
									ID:          "msg_tail",
									RoomSeq:     seq2,
									RawMessage:  "",
									MessageKind: "withdrawn",
									Author:      api.ActorRef{ID: "u_alice", DisplayName: "Alice"},
									CreatedAt:   now.Add(time.Second),
								}
								interceptHits.Add(1)
							}
						}
						w.Header().Set("Content-Type", "application/json")
						w.WriteHeader(http.StatusOK)
						_ = json.NewEncoder(w).Encode(payload)
						return
					}
				}
				rp.ServeHTTP(w, r)
			}))
			t.Cleanup(proxy.Close)

			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
			t.Cleanup(st.Close)

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st)
			if err := st.LoadRoomMessages(ctx, "room_general", false); err != nil {
				t.Fatalf("LoadRoomMessages: %v", err)
			}

			returnWithdrawnLatest.Store(true)
			if err := st.RefreshActiveHost(ctx); err != nil {
				t.Fatalf("RefreshActiveHost: %v", err)
			}
			if interceptHits.Load() < 1 {
				t.Fatal("test setup error: expected /v0/tenants/ten_1/rooms proxy intercept to fire")
			}

			checkPreview := func(where string, lm *api.LatestMessageSummary) {
				if singleMsg {
					if lm != nil {
						t.Fatalf("R9 [5] regression (%s): expected nil LatestMessage, got %+v", where, lm)
					}
					return
				}
				if lm == nil || lm.ID != "msg_prev" || lm.RawMessage != "clean earlier message" {
					t.Fatalf("R9 [5] regression (%s): expected rollback to clean msg_prev, got %+v", where, lm)
				}
			}

			for _, r := range st.Snapshot().Rooms {
				if r.ID == "room_general" {
					checkPreview("Snapshot().Rooms", r.LatestMessage)
				}
			}
			cachedRooms, err := st.Cache().ListRooms(ctx, st.OutboxSession().TenantID)
			if err != nil {
				t.Fatalf("ListRooms: %v", err)
			}
			for _, r := range cachedRooms {
				if r.ID == "room_general" {
					checkPreview("SQLite rooms", r.LatestMessage)
				}
			}
			ramMsgs, _ := st.RoomMessages("room_general")
			for _, m := range ramMsgs {
				if m.ID == "msg_tail" {
					t.Fatalf("R9 [5] regression: withdrawn msg_tail still present in RAM timeline: %+v", m)
				}
			}
		})
	}
}

func TestRetractionScrubOutboxRowsPausedAcrossWorkspaceSwitchAbortsCleanly(t *testing.T) {
	t.Parallel()

	srvA, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer A: %v", err)
	}
	t.Cleanup(srvA.Close)
	srvB, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer B: %v", err)
	}
	t.Cleanup(srvB.Close)

	now := time.Now().UTC()
	seq1 := int64(1)
	const sharedQuote = "> Alice:\n> shared secret quote text"
	setFakeRoomMessagesPage(srvA, "room_general", func() api.MessagePage {
		return api.MessagePage{
			Items: []api.Message{
				{ID: "msg_a", TenantID: "ten_1", RoomID: "room_general", RoomSeq: &seq1, Author: api.ActorRef{ID: "u_a", DisplayName: "Alice"}, RawMessage: "shared secret quote text", CreatedAt: now},
			},
			Page:            api.PageMeta{HasMore: false, Limit: 50},
			SnapshotRoomSeq: 1,
		}
	})
	setFakeRoomMessagesPage(srvB, "room_general", func() api.MessagePage {
		return api.MessagePage{
			Items: []api.Message{
				{ID: "msg_b_reply", TenantID: "ten_1", RoomID: "room_general", RoomSeq: &seq1, Author: api.ActorRef{ID: "u_b", DisplayName: "Bob"}, RawMessage: sharedQuote + "\n\nworkspace B unrelated reply", CreatedAt: now},
			},
			Page:            api.PageMeta{HasMore: false, Limit: 50},
			SnapshotRoomSeq: 1,
		}
	})

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srvA.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect A: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	for i := 1; i <= 2; i++ {
		body := fmt.Sprintf("%s\n\nreply %d", sharedQuote, i)
		if _, err := st.SendMessageWithOptions(ctx, "room_general", body, nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{{MessageID: "msg_a", Text: sharedQuote, SourceText: "shared secret quote text"}},
		}); err != nil {
			t.Fatalf("offline enqueue %d: %v", i, err)
		}
	}
	rowsA, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsA) != 2 {
		t.Fatalf("expected 2 outbox rows in Workspace A, got rows=%+v err=%v", rowsA, err)
	}
	secondRowID := rowsA[1].ID

	pausedBetween := make(chan struct{})
	releaseBetween := make(chan struct{})
	freeBetween := sync.OnceFunc(func() { close(releaseBetween) })
	t.Cleanup(freeBetween)
	var pauseOnce sync.Once
	st.mu.Lock()
	st.testBetweenScrubOutboxRows = func(roomID string, itemID int64) {
		if roomID == "room_general" && itemID == secondRowID {
			pauseOnce.Do(func() { close(pausedBetween) })
			<-releaseBetween
		}
	}
	st.mu.Unlock()

	retractDone := make(chan struct{})
	go func() {
		st.RetractRoomMessage(ctx, "room_general", "msg_a")
		close(retractDone)
	}()

	select {
	case <-pausedBetween:
	case <-retractDone:
		t.Fatal("RetractRoomMessage exited before testBetweenScrubOutboxRows barrier")
	case <-ctx.Done():
		t.Fatal("timed out waiting for scrubOutboxRowsUnderOutboxMu barrier")
	}

	// Switch to Workspace B while Workspace A's scrubOutboxRowsUnderOutboxMu is paused
	// between row 1 and row 2!
	st.mu.Lock()
	st.testBetweenScrubOutboxRows = nil
	st.mu.Unlock()
	st.Disconnect()
	if _, err := st.LoginDirect(ctx, srvB.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect B: %v", err)
	}
	st.SetOnline(false)

	freeBetween()
	<-retractDone

	st.mu.RLock()
	leakedTombstones := len(st.retractedMessages["room_general"])
	st.mu.RUnlock()
	if leakedTombstones != 0 {
		t.Fatalf("workspace switch regression: %d tombstones leaked from Workspace A into Workspace B", leakedTombstones)
	}

	st.SetOnline(true)
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains B: %v", err)
	}
	if err := st.LoadRoomMessages(ctx, "room_general", false); err != nil {
		t.Fatalf("LoadRoomMessages B: %v", err)
	}
	msgsB, _ := st.RoomMessages("room_general")
	if len(msgsB) != 1 || !strings.Contains(msgsB[0].RawMessage, sharedQuote) || !strings.Contains(msgsB[0].RawMessage, "workspace B unrelated reply") {
		t.Fatalf("R9 [2] regression: Workspace B unrelated reply was corrupted after workspace switch: %+v", msgsB)
	}
}

func TestV2R2F2DiskOnlyDraftClearedOnOfflineEnqueueAfterCanceledDraftClear(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	const draftText = "disk only draft text f2"
	st.SetDraftFor(ctx, "room_general", draftText)
	draftsBefore, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || !strings.Contains(draftsBefore["room_general"], draftText) {
		t.Fatalf("expected SQLite draft seeded before clear, got drafts=%+v err=%v", draftsBefore, err)
	}
	seqBefore := st.DraftSeq("room_general")

	// Hold cacheWriteMu, clear RAM draft with a context canceled before SQLite sync runs.
	st.cacheWriteMu.Lock()
	clearCtx, cancelClear := context.WithCancel(ctx)
	clearDone := make(chan struct{})
	go func() {
		defer close(clearDone)
		st.SetDraftFor(clearCtx, "room_general", "")
	}()
	deadline := time.Now().Add(5 * time.Second)
	for st.DraftSeq("room_general") == seqBefore {
		if time.Now().After(deadline) {
			cancelClear()
			st.cacheWriteMu.Unlock()
			<-clearDone
			t.Fatal("timed out waiting for SetDraftFor RAM clear")
		}
		time.Sleep(time.Millisecond)
	}
	cancelClear()
	st.cacheWriteMu.Unlock()
	<-clearDone

	// Precondition: RAM draft & meta are empty, while SQLite still holds the old draft.
	if got := st.GetDraft("room_general"); got != "" {
		t.Fatalf("expected empty RAM draft, got %q", got)
	}
	draftsMid, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || !strings.Contains(draftsMid["room_general"], draftText) {
		t.Fatalf("expected stale disk-only draft remaining after canceled SetDraftFor, got %+v err=%v", draftsMid, err)
	}

	// Send the same text offline with the current draft sequence; SQLite must reconcile & clear.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_general", draftText, nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}
	draftsAfter, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || draftsAfter["room_general"] != "" {
		t.Fatalf("F2 regression: disk-only draft survived successful offline enqueue: %+v err=%v", draftsAfter, err)
	}

	// Also verify ClearDraftIfSeq reconciles a disk-only draft unconditionally.
	st.SetDraftFor(ctx, "room_general", "disk only clear seq f2")
	seqBefore2 := st.DraftSeq("room_general")
	st.cacheWriteMu.Lock()
	clearCtx2, cancelClear2 := context.WithCancel(ctx)
	clearDone2 := make(chan struct{})
	go func() {
		defer close(clearDone2)
		st.SetDraftFor(clearCtx2, "room_general", "")
	}()
	deadline = time.Now().Add(5 * time.Second)
	for st.DraftSeq("room_general") == seqBefore2 {
		if time.Now().After(deadline) {
			cancelClear2()
			st.cacheWriteMu.Unlock()
			<-clearDone2
			t.Fatal("timed out waiting for second SetDraftFor RAM clear")
		}
		time.Sleep(time.Millisecond)
	}
	cancelClear2()
	st.cacheWriteMu.Unlock()
	<-clearDone2

	st.ClearDraftIfSeq("room_general", st.DraftSeq("room_general"))
	draftsAfterClear, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || draftsAfterClear["room_general"] != "" {
		t.Fatalf("F2 regression: disk-only draft survived ClearDraftIfSeq: %+v err=%v", draftsAfterClear, err)
	}
}

func TestV2R2F3OlderRoomBodyResponseNeverRollsBackNewerCleanRoomPreview(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	now := time.Now().UTC()
	seq9 := int64(9)
	setFakeRoomMessagesPage(srv, "room_general", func() api.MessagePage {
		return api.MessagePage{
			Items: []api.Message{
				{
					ID:         "msg_9",
					TenantID:   "ten_1",
					RoomID:     "room_general",
					RoomSeq:    &seq9,
					Author:     api.ActorRef{ID: "u_bob", DisplayName: "Bob"},
					RawMessage: "older seq 9 tail",
					CreatedAt:  now,
				},
			},
			Page:            api.PageMeta{HasMore: false, Limit: 50},
			SnapshotRoomSeq: 9,
		}
	})

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	// Seed clean room-list preview at seq 10 while body applied watermark is < 9.
	st.mu.Lock()
	if st.roomBodies.applied == nil {
		st.roomBodies.applied = map[string]int64{}
	}
	st.roomBodies.applied["room_general"] = 0
	for i := range st.rooms {
		if st.rooms[i].ID == "room_general" {
			st.rooms[i].LatestRoomSeq = 10
			st.rooms[i].LatestMessage = &api.LatestMessageSummary{
				ID:         "msg_10",
				RoomSeq:    10,
				RawMessage: "newest seq 10 clean preview",
				Author:     api.ActorRef{ID: "u_alice", DisplayName: "Alice"},
				CreatedAt:  now.Add(time.Second),
			}
		}
	}
	st.mu.Unlock()

	if err := st.LoadRoomMessages(ctx, "room_general", false); err != nil {
		t.Fatalf("LoadRoomMessages: %v", err)
	}

	snap := st.Snapshot()
	var gotRoom *api.RoomListItem
	for i := range snap.Rooms {
		if snap.Rooms[i].ID == "room_general" {
			gotRoom = &snap.Rooms[i]
			break
		}
	}
	if gotRoom == nil || gotRoom.LatestMessage == nil {
		t.Fatalf("expected room_general with LatestMessage, got %+v", gotRoom)
	}
	if gotRoom.LatestRoomSeq != 10 || gotRoom.LatestMessage.ID != "msg_10" || gotRoom.LatestMessage.RoomSeq != 10 || gotRoom.LatestMessage.RawMessage != "newest seq 10 clean preview" {
		t.Fatalf("F3 regression: older body snapshot rolled back newer clean room preview: LatestRoomSeq=%d LatestMessage=%+v", gotRoom.LatestRoomSeq, gotRoom.LatestMessage)
	}

	// If msg_10 IS retracted, LoadRoomMessages/retraction must cleanly fall back to seq 9.
	st.RetractRoomMessage(ctx, "room_general", "msg_10")
	snapAfter := st.Snapshot()
	for i := range snapAfter.Rooms {
		if snapAfter.Rooms[i].ID == "room_general" {
			lm := snapAfter.Rooms[i].LatestMessage
			if lm == nil || lm.ID != "msg_9" || lm.RoomSeq != 9 {
				t.Fatalf("expected fallback to clean seq 9 after retracting seq 10, got %+v", lm)
			}
		}
	}
}

func TestV2R2F4InterruptedQuotePreflightValidatesRemainingWithdrawnQuoteBeforePost(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	getAEntered := make(chan struct{})
	releaseGetA := make(chan struct{})
	freeGetA := sync.OnceFunc(func() { close(releaseGetA) })
	t.Cleanup(freeGetA)
	var (
		getAOnce  sync.Once
		getBCount atomic.Int32
		postMu    sync.Mutex
		posted    []api.CreateMessageRequest
	)

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a":
			getAOnce.Do(func() { close(getAEntered) })
			select {
			case <-releaseGetA:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a", TenantID: "ten_1", RoomID: "room_general", RawMessage: "SECRET_A_F4",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b":
			getBCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_b", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn", RawMessage: "",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			rawBody, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(rawBody))
			var req api.CreateMessageRequest
			if json.Unmarshal(rawBody, &req) == nil {
				postMu.Lock()
				posted = append(posted, req)
				postMu.Unlock()
			}
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a", Text: "> Alice:\n> SECRET_A_F4", SourceText: "> Alice:\n> SECRET_A_F4"}
	qB := InlineQuote{MessageID: "msg_b", Text: "> Bob:\n> SECRET_B_F4", SourceText: "> Bob:\n> SECRET_B_F4"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep f4", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	type drainRes struct {
		sent int
		err  error
	}
	drainCh := make(chan drainRes, 1)
	go func() {
		sCount, dErr := st.DrainMessageOutbox(ctx)
		drainCh <- drainRes{sent: sCount, err: dErr}
	}()

	select {
	case <-getAEntered:
	case res := <-drainCh:
		t.Fatalf("DrainMessageOutbox finished before GET msg_a barrier: %+v", res)
	case <-ctx.Done():
		t.Fatal("timed out waiting for GET msg_a")
	}

	// Retract A locally while GET A is blocked, then release GET A.
	st.RetractRoomMessage(ctx, "room_general", "msg_a")
	freeGetA()

	res := <-drainCh
	if res.err != nil || res.sent != 1 {
		t.Fatalf("expected DrainMessageOutbox to send surviving text cleanly, got sent=%d err=%v", res.sent, res.err)
	}
	if got := getBCount.Load(); got < 1 {
		t.Fatalf("F4 regression: GET msg_b was never called after interrupted GET msg_a (count=%d)", got)
	}
	postMu.Lock()
	reqs := append([]api.CreateMessageRequest(nil), posted...)
	postMu.Unlock()
	if len(reqs) != 1 {
		t.Fatalf("expected 1 POST, got %d (%+v)", len(reqs), reqs)
	}
	if reqs[0].RawMessage != "keep f4" || strings.Contains(reqs[0].RawMessage, "SECRET_A_F4") || strings.Contains(reqs[0].RawMessage, "SECRET_B_F4") || len(reqs[0].ContextMessageIDs) != 0 {
		t.Fatalf("F4 regression: POST leaked withdrawn quote after preflight interruption: %+v", reqs[0])
	}
	if !slices.Contains(st.RetractedMessageIDs("room_general"), "msg_b") {
		t.Fatalf("expected msg_b recorded as retracted, got %v", st.RetractedMessageIDs("room_general"))
	}
}

func TestV2R2F5RefreshActiveHostWithdrawnTailCleanupSurvivesEmbedderCancel(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	now := time.Now().UTC()
	var returnWithdrawn atomic.Bool
	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms" && returnWithdrawn.Load() {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []api.RoomListItem{
					{
						ID:            "room_general",
						TenantID:      "ten_1",
						Name:          "General",
						Kind:          "group",
						LatestRoomSeq: 2,
						UpdatedAt:     now.Add(2 * time.Second),
						LatestMessage: &api.LatestMessageSummary{
							ID:          "msg_tail_f5",
							RoomSeq:     2,
							MessageKind: "withdrawn",
							RawMessage:  "",
							Author:      api.ActorRef{ID: "u_alice", DisplayName: "Alice"},
							CreatedAt:   now.Add(time.Second),
						},
					},
				},
				"page": api.PageMeta{HasMore: false},
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	seq1, seq2 := int64(1), int64(2)
	tid := st.OutboxSession().TenantID
	prevMsg := api.Message{
		ID: "msg_prev_f5", TenantID: tid, RoomID: "room_general", RoomSeq: &seq1,
		Author: api.ActorRef{ID: "u_bob", DisplayName: "Bob"}, RawMessage: "clean earlier f5", CreatedAt: now,
	}
	tailMsg := api.Message{
		ID: "msg_tail_f5", TenantID: tid, RoomID: "room_general", RoomSeq: &seq2,
		Author: api.ActorRef{ID: "u_alice", DisplayName: "Alice"}, RawMessage: "SECRET_TAIL_F5", CreatedAt: now.Add(time.Second),
	}
	if err := st.Cache().UpsertMessages(ctx, []api.Message{prevMsg, tailMsg}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	st.mu.Lock()
	st.roomMessages["room_general"] = []api.Message{prevMsg, tailMsg}
	st.mu.Unlock()

	qTail := InlineQuote{MessageID: "msg_tail_f5", Text: "> Alice:\n> SECRET_TAIL_F5", SourceText: "> Alice:\n> SECRET_TAIL_F5"}
	st.SetDraftWithMetaFor(ctx, "room_general", qTail.Text+"\n\nkeep draft f5", "msg_tail_f5", []InlineQuote{qTail})

	refreshCtx, cancelRefresh := context.WithCancel(ctx)
	var canceledInEmbedder atomic.Bool
	st.Cache().SetEmbedder("f5-cancel-embed", func(text string) []float32 {
		if strings.Contains(text, "General") {
			canceledInEmbedder.Store(true)
			cancelRefresh()
		}
		return []float32{1, 0, 0, 0}
	})

	returnWithdrawn.Store(true)
	_ = st.RefreshActiveHost(refreshCtx)
	if !canceledInEmbedder.Load() {
		t.Fatal("expected room embedder to run and cancel RefreshActiveHost caller context")
	}

	if !slices.Contains(st.RetractedMessageIDs("room_general"), "msg_tail_f5") {
		t.Fatalf("expected msg_tail_f5 tombstoned, got %v", st.RetractedMessageIDs("room_general"))
	}
	ramMsgs, _ := st.RoomMessages("room_general")
	for _, m := range ramMsgs {
		if m.ID == "msg_tail_f5" || strings.Contains(m.RawMessage, "SECRET_TAIL_F5") {
			t.Fatalf("F5 regression: RAM RoomMessages retained withdrawn tail after embedder cancel: %+v", ramMsgs)
		}
	}
	sqlMsgs, err := st.Cache().ListMessages(ctx, "room_general", 10)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	for _, m := range sqlMsgs {
		if m.ID == "msg_tail_f5" || strings.Contains(m.RawMessage, "SECRET_TAIL_F5") {
			t.Fatalf("F5 regression: SQLite messages retained withdrawn tail after embedder cancel: %+v", sqlMsgs)
		}
	}
	if got := st.GetDraft("room_general"); got != "keep draft f5" || strings.Contains(got, "SECRET_TAIL_F5") {
		t.Fatalf("F5 regression: RAM draft retained withdrawn quote: %q", got)
	}
	if meta := st.GetDraftMeta("room_general"); meta.ReplyToID != "" || len(meta.InlineQuotes) != 0 {
		t.Fatalf("F5 regression: RAM draft meta retained withdrawn quote: %+v", meta)
	}
	drafts, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta: %v", err)
	}
	if strings.Contains(drafts["room_general"], "SECRET_TAIL_F5") || strings.Contains(drafts["room_general"], "msg_tail_f5") || !strings.Contains(drafts["room_general"], "keep draft f5") {
		t.Fatalf("F5 regression: SQLite room_draft_meta retained withdrawn quote: %+v", drafts)
	}
	ftsHits, err := st.Cache().Search(ctx, "SECRET_TAIL_F5", 10)
	if err != nil || len(ftsHits) != 0 {
		t.Fatalf("F5 regression: FTS retained withdrawn tail: %+v err=%v", ftsHits, err)
	}
}

func TestV2R2F6StaleQueueSnapshotNeverOverwritesNewerDurableOutboxScrub(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	row1Entered := make(chan struct{})
	releaseRow1 := make(chan struct{})
	freeRow1 := sync.OnceFunc(func() { close(releaseRow1) })
	t.Cleanup(freeRow1)
	var (
		row1Once sync.Once
		postMu   sync.Mutex
		posted   []api.CreateMessageRequest
	)

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
			rawBody, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(rawBody))
			var req api.CreateMessageRequest
			if json.Unmarshal(rawBody, &req) == nil {
				postMu.Lock()
				posted = append(posted, req)
				postMu.Unlock()
				if req.RawMessage == "row1 trigger f6" {
					row1Once.Do(func() { close(row1Entered) })
					select {
					case <-releaseRow1:
					case <-r.Context().Done():
						return
					}
				}
			}
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_f6", Text: "> Alice:\n> SECRET_A_F6", SourceText: "> Alice:\n> SECRET_A_F6"}
	replyB := "msg_b_f6"
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_general", "row1 trigger f6", nil, nil); err != nil {
		t.Fatalf("offline enqueue row1: %v", err)
	}
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep f6", &replyB, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA},
	}); err != nil {
		t.Fatalf("offline enqueue row2: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	type drainRes struct {
		sent int
		err  error
	}
	drainCh := make(chan drainRes, 1)
	go func() {
		sCount, dErr := st.DrainMessageOutbox(ctx)
		drainCh <- drainRes{sent: sCount, err: dErr}
	}()

	select {
	case <-row1Entered:
	case res := <-drainCh:
		t.Fatalf("drain finished before row1 POST barrier: %+v", res)
	case <-ctx.Done():
		t.Fatal("timed out waiting for row1 POST")
	}

	// While row1 POST is blocked: retract B, evict B from the 512-entry FIFO, then retract A.
	st.RetractRoomMessage(ctx, "room_general", replyB)
	evictIDs := make([]string, 0, maxRetractedPerRoom)
	for i := 1; i <= maxRetractedPerRoom; i++ {
		evictIDs = append(evictIDs, fmt.Sprintf("msg_evict_f6_%03d", i))
	}
	st.RetractRoomMessages(ctx, "room_general", evictIDs)
	if slices.Contains(st.RetractedMessageIDs("room_general"), replyB) {
		freeRow1()
		<-drainCh
		t.Fatalf("expected %s evicted from 512-entry tombstone FIFO", replyB)
	}
	st.RetractRoomMessage(ctx, "room_general", qA.MessageID)

	freeRow1()
	res := <-drainCh
	if res.err != nil || res.sent != 2 {
		t.Fatalf("expected both rows sent cleanly, got sent=%d err=%v", res.sent, res.err)
	}

	postMu.Lock()
	reqs := append([]api.CreateMessageRequest(nil), posted...)
	postMu.Unlock()
	if len(reqs) != 2 {
		t.Fatalf("expected 2 POSTs, got %d (%+v)", len(reqs), reqs)
	}
	row2Req := reqs[1]
	if row2Req.RawMessage != "keep f6" || len(row2Req.ContextMessageIDs) != 0 || strings.Contains(row2Req.RawMessage, "SECRET_A_F6") {
		t.Fatalf("F6 regression: stale queue snapshot resurrected scrubbed quote/reply in row2 POST: %+v", row2Req)
	}
}

func TestV2R2F7BatchRetractionExceedingFIFOCapScrubsEarlierBatchIDs(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	now := time.Now().UTC()
	seq1 := int64(1)
	tid := st.OutboxSession().TenantID
	msgA := api.Message{
		ID: "msg_a_f7", TenantID: tid, RoomID: "room_general", RoomSeq: &seq1,
		Author: api.ActorRef{ID: "u_alice", DisplayName: "Alice"}, RawMessage: "SECRET_A_F7", CreatedAt: now,
	}
	if err := st.Cache().UpsertMessages(ctx, []api.Message{msgA}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	st.mu.Lock()
	st.roomMessages["room_general"] = []api.Message{msgA}
	st.mu.Unlock()

	qA := InlineQuote{MessageID: "msg_a_f7", Text: "> Alice:\n> SECRET_A_F7", SourceText: "> Alice:\n> SECRET_A_F7"}
	st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft f7", "msg_a_f7", []InlineQuote{qA})

	replyA := "msg_a_f7"
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep outbox f7", &replyA, nil, SendMessageOptions{
		PreserveDraft: true,
		InlineQuotes:  []InlineQuote{qA},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}

	var (
		emittedMu sync.Mutex
		emitted   []RetractedMessageEvent
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		emittedMu.Lock()
		emitted = append(emitted, ev)
		emittedMu.Unlock()
	})

	batch := make([]string, 0, maxRetractedPerRoom+1)
	batch = append(batch, "msg_a_f7")
	for i := 2; i <= maxRetractedPerRoom+1; i++ {
		batch = append(batch, fmt.Sprintf("msg_fill_f7_%03d", i))
	}
	ev := st.RetractRoomMessages(ctx, "room_general", batch)
	if ev.DraftText != "keep draft f7" || ev.DraftReplyToID != "" || strings.Contains(ev.DraftText, "SECRET_A_F7") {
		t.Fatalf("F7 regression: returned event retained evicted batch ID A in draft: %+v", ev)
	}
	emittedMu.Lock()
	gotEmitted := append([]RetractedMessageEvent(nil), emitted...)
	emittedMu.Unlock()
	if len(gotEmitted) != 1 || gotEmitted[0].DraftText != "keep draft f7" || gotEmitted[0].DraftReplyToID != "" {
		t.Fatalf("F7 regression: emitted event retained evicted batch ID A: %+v", gotEmitted)
	}
	if got := st.GetDraft("room_general"); got != "keep draft f7" {
		t.Fatalf("F7 regression: RAM draft retained evicted batch ID A: %q", got)
	}
	if meta := st.GetDraftMeta("room_general"); meta.ReplyToID != "" || len(meta.InlineQuotes) != 0 {
		t.Fatalf("F7 regression: RAM draft meta retained evicted batch ID A: %+v", meta)
	}
	drafts, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || strings.Contains(drafts["room_general"], "SECRET_A_F7") || strings.Contains(drafts["room_general"], "msg_a_f7") {
		t.Fatalf("F7 regression: SQLite draft retained evicted batch ID A: %+v err=%v", drafts, err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 || strings.Contains(rows[0].PayloadJSON, "SECRET_A_F7") || strings.Contains(rows[0].PayloadJSON, "msg_a_f7") || !strings.Contains(rows[0].PayloadJSON, "keep outbox f7") {
		t.Fatalf("F7 regression: SQLite outbox retained evicted batch ID A: rows=%+v err=%v", rows, err)
	}
	ramMsgs, _ := st.RoomMessages("room_general")
	if len(ramMsgs) != 0 {
		t.Fatalf("F7 regression: RAM roomMessages retained msg_a_f7: %+v", ramMsgs)
	}
	sqlMsgs, err := st.Cache().ListMessages(ctx, "room_general", 10)
	if err != nil || len(sqlMsgs) != 0 {
		t.Fatalf("F7 regression: SQLite messages retained msg_a_f7: %+v err=%v", sqlMsgs, err)
	}
}

func TestV2R2F8DrainReleasesMessageDrainMuAroundOnRetractedAndEmbedder(t *testing.T) {
	t.Parallel()

	t.Run("trylock-succeeds-in-onRetracted-and-embedder-and-revalidate-does-not-stall", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_f8" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_f8", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		qA := InlineQuote{MessageID: "msg_a_f8", Text: "> Alice:\n> SECRET_A_F8", SourceText: "> Alice:\n> SECRET_A_F8"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep f8a", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var (
			onRetractedSeen atomic.Bool
			onRetractedFree atomic.Bool
			embedSeen       atomic.Bool
			embedFree       atomic.Bool
			embedOnce       sync.Once
		)
		embedEntered := make(chan struct{})
		releaseEmbed := make(chan struct{})
		freeEmbed := sync.OnceFunc(func() { close(releaseEmbed) })
		t.Cleanup(freeEmbed)

		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			onRetractedSeen.Store(true)
			if st.messageDrainMu.TryLock() {
				onRetractedFree.Store(true)
				st.messageDrainMu.Unlock()
			}
		})
		st.Cache().SetEmbedder("f8-trylock-embed", func(text string) []float32 {
			if strings.Contains(text, "keep f8a") {
				embedSeen.Store(true)
				if st.messageDrainMu.TryLock() {
					embedFree.Store(true)
					st.messageDrainMu.Unlock()
				}
				embedOnce.Do(func() { close(embedEntered) })
				<-releaseEmbed
			}
			return []float32{1, 0, 0, 0}
		})

		type drainRes struct {
			sent int
			err  error
		}
		drainCh := make(chan drainRes, 1)
		go func() {
			sCount, dErr := st.DrainMessageOutbox(ctx)
			drainCh <- drainRes{sent: sCount, err: dErr}
		}()

		select {
		case <-embedEntered:
		case res := <-drainCh:
			t.Fatalf("DrainMessageOutbox exited before embedder barrier: %+v", res)
		case <-ctx.Done():
			t.Fatal("timed out waiting for embedder barrier")
		}

		// RevalidatePausedTargetOutboxForComputer must complete immediately while
		// Step-2 embedding is blocked (proving messageDrainMu is NOT held!).
		revalDone := make(chan error, 1)
		go func() {
			_, rErr := st.RevalidatePausedTargetOutboxForComputer(ctx, "room_general", "", nil)
			revalDone <- rErr
		}()
		select {
		case rErr := <-revalDone:
			if rErr != nil {
				freeEmbed()
				<-drainCh
				t.Fatalf("RevalidatePausedTargetOutboxForComputer failed: %v", rErr)
			}
		case <-time.After(2 * time.Second):
			freeEmbed()
			<-drainCh
			t.Fatal("F8 regression: RevalidatePausedTargetOutboxForComputer stalled behind blocked Step-2 embedder")
		}

		freeEmbed()
		res := <-drainCh
		if res.err != nil || res.sent != 1 {
			t.Fatalf("expected sent=1 err=nil, got sent=%d err=%v", res.sent, res.err)
		}
		if !onRetractedSeen.Load() || !onRetractedFree.Load() {
			t.Fatalf("F8 regression: messageDrainMu held inside onRetracted (seen=%v free=%v)", onRetractedSeen.Load(), onRetractedFree.Load())
		}
		if !embedSeen.Load() || !embedFree.Load() {
			t.Fatalf("F8 regression: messageDrainMu held inside Step-2 embedder (seen=%v free=%v)", embedSeen.Load(), embedFree.Load())
		}
	})

	t.Run("synchronous-drain-reentry-from-onRetracted-completes-with-zero-duplicate-posts", func(t *testing.T) {
		t.Parallel()
		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var postCount atomic.Int32
		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_f8b" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_f8b", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			}
			if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
				postCount.Add(1)
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		qA := InlineQuote{MessageID: "msg_a_f8b", Text: "> Alice:\n> SECRET_A_F8B", SourceText: "> Alice:\n> SECRET_A_F8B"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep f8b", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var (
			reenterOnce sync.Once
			reSent      int
			reErr       error
			reentered   atomic.Bool
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			reenterOnce.Do(func() {
				reentered.Store(true)
				reSent, reErr = st.DrainMessageOutbox(ctx)
			})
		})

		type drainRes struct {
			sent int
			err  error
		}
		done := make(chan drainRes, 1)
		go func() {
			sCount, dErr := st.DrainMessageOutbox(ctx)
			done <- drainRes{sent: sCount, err: dErr}
		}()

		select {
		case res := <-done:
			if res.err != nil {
				t.Fatalf("outer DrainMessageOutbox failed: %v", res.err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("F8 regression: synchronous DrainMessageOutbox reentry from onRetracted deadlocked")
		}
		if !reentered.Load() {
			t.Fatal("expected onRetracted to synchronously re-enter DrainMessageOutbox")
		}
		if reErr != nil || reSent != 1 {
			t.Fatalf("expected reentrant drain sent=1 err=nil, got sent=%d err=%v", reSent, reErr)
		}
		if got := postCount.Load(); got != 1 {
			t.Fatalf("F8 regression: expected exactly 1 POST total across reentrant drain, got %d", got)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 0 {
			t.Fatalf("expected empty outbox after reentrant drain, got rows=%+v err=%v", rows, err)
		}
	})
}

func TestV2R3F1StaleRefreshRoomsSliceNeverResurrectsRetractedPreviewAfterFIFOEviction(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	now := time.Now().UTC()
	var serveRefreshRooms atomic.Bool
	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms" && serveRefreshRooms.Load() {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []api.RoomListItem{
					{
						ID:            "room_r_r3f1",
						TenantID:      "ten_1",
						Name:          "Room R",
						Kind:          "group",
						LatestRoomSeq: 1,
						UpdatedAt:     now.Add(2 * time.Second),
						LatestMessage: &api.LatestMessageSummary{
							ID:         "msg_x_r3f1",
							RoomSeq:    1,
							RawMessage: "SECRET_X_R3F1",
							Author:     api.ActorRef{ID: "u_alice", DisplayName: "Alice"},
							CreatedAt:  now,
						},
					},
					{
						ID:            "room_s_r3f1",
						TenantID:      "ten_1",
						Name:          "Room S",
						Kind:          "group",
						LatestRoomSeq: 2,
						UpdatedAt:     now.Add(2 * time.Second),
						LatestMessage: &api.LatestMessageSummary{
							ID:          "msg_w_r3f1",
							RoomSeq:     2,
							MessageKind: "withdrawn",
							RawMessage:  "",
							Author:      api.ActorRef{ID: "u_bob", DisplayName: "Bob"},
							CreatedAt:   now.Add(time.Second),
						},
					},
				},
				"page": api.PageMeta{HasMore: false},
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	var (
		retractOnce sync.Once
		cbRan       atomic.Bool
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		if ev.RoomID == "room_s_r3f1" {
			retractOnce.Do(func() {
				cbRan.Store(true)
				batch := make([]string, 0, maxRetractedPerRoom+1)
				batch = append(batch, "msg_x_r3f1")
				for i := 2; i <= maxRetractedPerRoom+1; i++ {
					batch = append(batch, fmt.Sprintf("msg_fill_r3f1_%03d", i))
				}
				st.RetractRoomMessages(ctx, "room_r_r3f1", batch)
			})
		}
	})

	serveRefreshRooms.Store(true)
	if err := st.RefreshActiveHost(ctx); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}
	if !cbRan.Load() {
		t.Fatal("expected onRetracted callback for room_s_r3f1 to execute")
	}
	if slices.Contains(st.RetractedMessageIDs("room_r_r3f1"), "msg_x_r3f1") {
		t.Fatal("expected msg_x_r3f1 evicted from 512-entry FIFO before writeRoomsToCache")
	}

	snap := st.Snapshot()
	for _, rm := range snap.Rooms {
		if rm.ID == "room_r_r3f1" && rm.LatestMessage != nil && strings.Contains(rm.LatestMessage.RawMessage, "SECRET_X_R3F1") {
			t.Fatalf("R3 F1 regression: RAM room_r_r3f1 retained retracted preview: %+v", rm.LatestMessage)
		}
	}
	sqlRooms, err := st.Cache().ListRooms(ctx, st.OutboxSession().TenantID)
	if err != nil {
		t.Fatalf("ListRooms: %v", err)
	}
	foundR := false
	for _, rm := range sqlRooms {
		if rm.ID == "room_r_r3f1" {
			foundR = true
			if rm.LatestMessage != nil && (rm.LatestMessage.ID == "msg_x_r3f1" || strings.Contains(rm.LatestMessage.RawMessage, "SECRET_X_R3F1")) {
				t.Fatalf("R3 F1 regression: stale refresh slice resurrected retracted preview X in SQLite: %+v", rm.LatestMessage)
			}
		}
	}
	if !foundR {
		t.Fatalf("expected room_r_r3f1 persisted in SQLite rooms, got %+v", sqlRooms)
	}
}

func TestV2R3F2ConfirmedWithdrawnQuoteCommittedBeforeLaterQuote503Error(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var postCount atomic.Int32
	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r3f2":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r3f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r3f2":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"temporary 503"}}`))
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r3f2", Text: "> Alice:\n> SECRET_A_R3F2", SourceText: "> Alice:\n> SECRET_A_R3F2"}
	qB := InlineQuote{MessageID: "msg_b_r3f2", Text: "> Bob:\n> KEEP_B_R3F2", SourceText: "> Bob:\n> KEEP_B_R3F2"}
	st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r3f2", "msg_a_r3f2", []InlineQuote{qA})

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r3f2", nil, nil, SendMessageOptions{
		PreserveDraft: true,
		InlineQuotes:  []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 || drainErr == nil {
		t.Fatalf("expected transient 503 error with sent=0, got sent=%d err=%v", sent, drainErr)
	}
	if got := postCount.Load(); got != 0 {
		t.Fatalf("expected 0 POSTs on GET B 503, got %d", got)
	}
	if !slices.Contains(st.RetractedMessageIDs("room_general"), "msg_a_r3f2") {
		t.Fatalf("R3 F2 regression: confirmed withdrawal msg_a_r3f2 was discarded on GET B 503, tombstones=%v", st.RetractedMessageIDs("room_general"))
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 outbox row remaining for retry, got rows=%+v err=%v", rows, err)
	}
	if strings.Contains(rows[0].PayloadJSON, "SECRET_A_R3F2") || strings.Contains(rows[0].PayloadJSON, "msg_a_r3f2") || !strings.Contains(rows[0].PayloadJSON, "keep outbox r3f2") {
		t.Fatalf("R3 F2 regression: durable outbox row still retained confirmed withdrawn quote A: %s", rows[0].PayloadJSON)
	}
	if got := st.GetDraft("room_general"); got != "keep draft r3f2" || strings.Contains(got, "SECRET_A_R3F2") {
		t.Fatalf("R3 F2 regression: RAM draft still retained confirmed withdrawn quote A: %q", got)
	}
	if meta := st.GetDraftMeta("room_general"); meta.ReplyToID != "" || len(meta.InlineQuotes) != 0 {
		t.Fatalf("R3 F2 regression: RAM draft meta retained withdrawn quote A: %+v", meta)
	}
	drafts, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || strings.Contains(drafts["room_general"], "SECRET_A_R3F2") || strings.Contains(drafts["room_general"], "msg_a_r3f2") {
		t.Fatalf("R3 F2 regression: SQLite room_draft_meta retained withdrawn quote A: %+v err=%v", drafts, err)
	}
}

func TestV2R3F3QuoteGet401NotifierSeesFreeMessageDrainMuAndReentersWithoutDeadlock(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r3f3" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token expired"}}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r3f3", Text: "> Alice:\n> quote 401", SourceText: "> Alice:\n> quote 401"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep r3f3", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		armed          atomic.Bool
		notifierCalled atomic.Bool
		tryLockOK      atomic.Bool
		reenterDone    atomic.Bool
		reenterOnce    sync.Once
	)
	st.SetNotifier(func() {
		if !armed.Load() {
			return
		}
		notifierCalled.Store(true)
		if st.messageDrainMu.TryLock() {
			tryLockOK.Store(true)
			st.messageDrainMu.Unlock()
		}
		reenterOnce.Do(func() {
			_, _ = st.DrainMessageOutbox(ctx)
			reenterDone.Store(true)
		})
	})
	t.Cleanup(func() { st.SetNotifier(nil) })

	armed.Store(true)
	done := make(chan error, 1)
	go func() {
		_, dErr := st.DrainMessageOutbox(ctx)
		done <- dErr
	}()

	select {
	case dErr := <-done:
		if dErr != nil {
			t.Fatalf("expected clean stop on 401 expiry, got err=%v", dErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("R3 F3 regression: SetNotifier deadlocked on messageDrainMu during 401 quote GET")
	}
	if !notifierCalled.Load() || !tryLockOK.Load() || !reenterDone.Load() {
		t.Fatalf("R3 F3 regression: expected notifier called with free messageDrainMu and clean reentry, got called=%v tryLockOK=%v reenterDone=%v",
			notifierCalled.Load(), tryLockOK.Load(), reenterDone.Load())
	}
	if snap := st.Snapshot(); snap.Phase != PhaseExpired {
		t.Fatalf("expected PhaseExpired after 401, got %v", snap.Phase)
	}
}

func TestV2R3F4ReentryDrainAttemptsNeverSkipExhaustionAtMaxAttempts(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var postCount atomic.Int32
	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r3f4":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r3f4", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503"}}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r3f4", Text: "> Alice:\n> SECRET_A_R3F4", SourceText: "> Alice:\n> SECRET_A_R3F4"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\nkeep r3f4", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
	}
	// Seed 3 prior attempts (out of MaxOutboxAttempts == 5).
	for i := 0; i < 3; i++ {
		if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
			t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
		}
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		reenterOnce sync.Once
		innerRan    atomic.Bool
		innerErr    error
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		reenterOnce.Do(func() {
			innerRan.Store(true)
			_, innerErr = st.DrainMessageOutbox(ctx)
		})
	})

	sent, outerErr := st.DrainMessageOutbox(ctx)
	if !innerRan.Load() || innerErr == nil {
		t.Fatalf("expected inner reentry drain to fail with 503, got ran=%v err=%v", innerRan.Load(), innerErr)
	}
	if sent != 0 || outerErr == nil {
		t.Fatalf("expected outer drain to fail & exhaust row at 5/5, got sent=%d err=%v", sent, outerErr)
	}
	if got := postCount.Load(); got != 2 {
		t.Fatalf("expected 2 POST attempts (4th inner + 5th outer), got %d", got)
	}
	rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rowsAfter) != 0 {
		t.Fatalf("R3 F4 regression: row was not exhausted/dropped at 5/5 after reentrant drain: rows=%+v err=%v", rowsAfter, err)
	}
	// Subsequent drain must NOT execute attempt 6.
	sentNext, errNext := st.DrainMessageOutbox(ctx)
	if sentNext != 0 || errNext != nil || postCount.Load() != 2 {
		t.Fatalf("R3 F4 regression: attempt 6 ran on subsequent drain: sent=%d err=%v posts=%d", sentNext, errNext, postCount.Load())
	}
}

func TestV2R3F5PostCommitCallerCancelStillClearsSQLiteRoomDraftMeta(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	const draftText = "post commit caller cancel draft r3f5"
	st.SetDraftFor(ctx, "room_general", draftText)
	draftsBefore, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || !strings.Contains(draftsBefore["room_general"], draftText) {
		t.Fatalf("expected seeded SQLite draft, got %+v err=%v", draftsBefore, err)
	}
	seqBefore := st.DraftSeq("room_general")

	st.mu.Lock()
	st.online = false
	st.mu.Unlock()

	// Hold cacheWriteMu while offline SendMessage commits outbox row + clears RAM draft.
	st.cacheWriteMu.Lock()
	sendCtx, cancelSend := context.WithCancel(ctx)
	sendErrCh := make(chan error, 1)
	go func() {
		_, sErr := st.SendMessage(sendCtx, "room_general", draftText, nil, nil)
		sendErrCh <- sErr
	}()

	deadline := time.Now().Add(5 * time.Second)
	for {
		rows, _ := st.Cache().ListOutboxByKind(ctx, "message.create")
		if len(rows) == 1 && st.DraftSeq("room_general") > seqBefore && st.GetDraft("room_general") == "" {
			break
		}
		if time.Now().After(deadline) {
			cancelSend()
			st.cacheWriteMu.Unlock()
			<-sendErrCh
			t.Fatal("timed out waiting for outbox commit + RAM draft clear")
		}
		time.Sleep(time.Millisecond)
	}

	// Cancel caller ctx AFTER commit, then release cacheWriteMu.
	cancelSend()
	st.cacheWriteMu.Unlock()

	if sErr := <-sendErrCh; sErr != nil {
		t.Fatalf("expected committed SendMessage to return nil, got %v", sErr)
	}
	if got := st.GetDraft("room_general"); got != "" {
		t.Fatalf("expected empty RAM draft, got %q", got)
	}
	draftsAfter, err := st.Cache().ListRoomDraftMeta(ctx)
	if err != nil || draftsAfter["room_general"] != "" {
		t.Fatalf("R3 F5 regression: post-commit caller cancel left stale SQLite room_draft_meta: %+v err=%v", draftsAfter, err)
	}
}

func TestV2R3F6PanicInsideRetractionCallbackDrainsRemainingQueuedCallbacksAndResetsActive(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var (
		mu        sync.Mutex
		delivered []string
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, ev.MessageIDs...)
		mu.Unlock()
		if len(ev.MessageIDs) == 1 && ev.MessageIDs[0] == "msg_a_r3f6" {
			st.RetractRoomMessage(ctx, "room_general", "msg_b_r3f6")
			panic("boom-callback-a-r3f6")
		}
	})

	var recovered any
	func() {
		defer func() {
			recovered = recover()
		}()
		st.RetractRoomMessage(ctx, "room_general", "msg_a_r3f6")
	}()

	if recovered != "boom-callback-a-r3f6" {
		t.Fatalf("R3 F6 regression: expected original panic value preserved, got %v", recovered)
	}
	mu.Lock()
	got := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(got, []string{"msg_a_r3f6", "msg_b_r3f6"}) {
		t.Fatalf("R3 F6 regression: queued callback B was stranded after callback A panicked, delivered=%v", got)
	}
	st.retractedEmitMu.Lock()
	qLen := len(st.retractedEmitQueue)
	active := st.retractedEmitActive
	st.retractedEmitMu.Unlock()
	if qLen != 0 || active {
		t.Fatalf("R3 F6 regression: emit queue not clean after panic unwind: len=%d active=%v", qLen, active)
	}

	// Verify subsequent retractions still deliver normally.
	st.RetractRoomMessage(ctx, "room_general", "msg_c_r3f6")
	mu.Lock()
	gotAfter := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(gotAfter, []string{"msg_a_r3f6", "msg_b_r3f6", "msg_c_r3f6"}) {
		t.Fatalf("expected subsequent retraction C delivered cleanly, got %v", gotAfter)
	}
}

func TestV2R3F7NotifierSynchronousRetractionPreservesStrictABEventOrder(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var (
		mu        sync.Mutex
		delivered []string
		armNotify atomic.Bool
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, ev.MessageIDs...)
		mu.Unlock()
	})
	st.SetNotifier(func() {
		if armNotify.CompareAndSwap(true, false) {
			st.RetractRoomMessage(ctx, "room_general", "msg_b_r3f7")
		}
	})
	t.Cleanup(func() { st.SetNotifier(nil) })

	armNotify.Store(true)
	st.RetractRoomMessage(ctx, "room_general", "msg_a_r3f7")

	mu.Lock()
	got := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(got, []string{"msg_a_r3f7", "msg_b_r3f7"}) {
		t.Fatalf("R3 F7 regression: notifier synchronous retraction delivered out of order: got %v want [msg_a_r3f7 msg_b_r3f7]", got)
	}
}

func TestV2R3F8QueuedRetractedEventMessageIDsDoesNotAliasReturnedEvent(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var (
		mu        sync.Mutex
		delivered [][]string
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, append([]string(nil), ev.MessageIDs...))
		mu.Unlock()
		if len(ev.MessageIDs) == 1 && ev.MessageIDs[0] == "msg_a_r3f8" {
			evB := st.RetractRoomMessage(ctx, "room_general", "msg_b_r3f8")
			if len(evB.MessageIDs) != 1 || evB.MessageIDs[0] != "msg_b_r3f8" {
				t.Errorf("unexpected returned evB.MessageIDs: %v", evB.MessageIDs)
				return
			}
			// Mutate returned slice in place; queued callback B must not observe it.
			evB.MessageIDs[0] = "MUTATED_ALIAS_CORRUPTION"
		}
	})

	st.RetractRoomMessage(ctx, "room_general", "msg_a_r3f8")

	mu.Lock()
	got := append([][]string(nil), delivered...)
	mu.Unlock()
	if len(got) != 2 || !slices.Equal(got[0], []string{"msg_a_r3f8"}) || !slices.Equal(got[1], []string{"msg_b_r3f8"}) {
		t.Fatalf("R3 F8 regression: queued callback B aliased mutated returned MessageIDs slice: got %+v", got)
	}
}

type hookedPrefsBackend struct {
	inner    config.PreferencesBackend
	mu       sync.Mutex
	onSet    func(key string)
	onDelete func(key string)
}

func (b *hookedPrefsBackend) Get(key string, v any) bool {
	return b.inner.Get(key, v)
}

func (b *hookedPrefsBackend) Set(key string, v any) error {
	b.mu.Lock()
	fn := b.onSet
	b.mu.Unlock()
	if fn != nil {
		fn(key)
	}
	return b.inner.Set(key, v)
}

func (b *hookedPrefsBackend) Delete(key string) error {
	b.mu.Lock()
	fn := b.onDelete
	b.mu.Unlock()
	if fn != nil {
		fn(key)
	}
	return b.inner.Delete(key)
}

func TestV2R4F1QuoteGetAWithdrawnThenB401PersistsWithdrawalAcrossReopen(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var (
		getACount atomic.Int32
		getBCount atomic.Int32
		postCount atomic.Int32
	)
	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r4f1":
			getACount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r4f1", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r4f1":
			getBCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token revoked"}}`))
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	dataDir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
	closed := false
	t.Cleanup(func() {
		if !closed {
			st.Close()
		}
	})

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	scope := st.OutboxSession().Scope
	if scope == "" {
		t.Fatal("expected non-empty workspace scope")
	}

	// Seed cached message A, a draft quoting A, and an offline outbox row quoting A + B + keep.
	if err := st.Cache().UpsertMessages(ctx, []api.Message{{
		ID: "msg_a_r4f1", TenantID: "ten_1", RoomID: "room_general",
		RawMessage: "SECRET_A_R4F1", MessageKind: "text",
	}}); err != nil {
		t.Fatalf("UpsertMessages: %v", err)
	}
	qA := InlineQuote{MessageID: "msg_a_r4f1", Text: "> Alice:\n> SECRET_A_R4F1", SourceText: "> Alice:\n> SECRET_A_R4F1"}
	qB := InlineQuote{MessageID: "msg_b_r4f1", Text: "> Bob:\n> KEEP_B_R4F1", SourceText: "> Bob:\n> KEEP_B_R4F1"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r4f1", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r4f1", "msg_a_r4f1", []InlineQuote{qA})
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		evMu        sync.Mutex
		events      []RetractedMessageEvent
		phaseInCB   ConnectionPhase
		reenterOnce sync.Once
		reenterDone atomic.Bool
		reenterSent int
		reenterErr  error
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		evMu.Lock()
		events = append(events, ev)
		phaseInCB = st.Snapshot().Phase
		evMu.Unlock()
		reenterOnce.Do(func() {
			reenterSent, reenterErr = st.DrainMessageOutbox(ctx)
			reenterDone.Store(true)
		})
	})

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 || drainErr != nil {
		t.Fatalf("expected clean stop on 401 expiry, got sent=%d err=%v", sent, drainErr)
	}
	if getACount.Load() != 1 || getBCount.Load() != 1 || postCount.Load() != 0 {
		t.Fatalf("unexpected HTTP counts: getA=%d getB=%d post=%d", getACount.Load(), getBCount.Load(), postCount.Load())
	}
	if st.Snapshot().Phase != PhaseExpired {
		t.Fatalf("expected PhaseExpired, got %v", st.Snapshot().Phase)
	}
	evMu.Lock()
	gotEvents := append([]RetractedMessageEvent(nil), events...)
	gotPhaseInCB := phaseInCB
	evMu.Unlock()
	if len(gotEvents) != 1 || !slices.Equal(gotEvents[0].MessageIDs, []string{"msg_a_r4f1"}) {
		t.Fatalf("R4 F1 regression: expected onRetracted([msg_a_r4f1]) after GET A withdrawn + GET B 401, got %+v", gotEvents)
	}
	if !gotEvents[0].DraftCleared || !gotEvents[0].DraftReplyCleared || gotEvents[0].DraftText != "keep draft r4f1" || gotEvents[0].DraftReplyToID != "" {
		t.Fatalf("R4 F1 regression: expected scrubbed draft in retracted event, got %+v", gotEvents[0])
	}
	if gotPhaseInCB != PhaseExpired {
		t.Fatalf("expected PhaseExpired already active when onRetracted ran, got %v", gotPhaseInCB)
	}
	if !reenterDone.Load() || reenterSent != 0 || reenterErr != nil {
		t.Fatalf("expected reentrant DrainMessageOutbox from onRetracted to no-op cleanly, got done=%v sent=%d err=%v",
			reenterDone.Load(), reenterSent, reenterErr)
	}

	// Verify in-memory preserved workspace draft was already scrubbed before expiration.
	st.mu.RLock()
	savedDraft := st.workspaceDrafts[scope]["room_general"]
	savedMeta := st.workspaceDraftMeta[scope]["room_general"]
	st.mu.RUnlock()
	if savedDraft != "keep draft r4f1" || savedMeta.ReplyToID != "" || len(savedMeta.InlineQuotes) != 0 {
		t.Fatalf("R4 F1 regression: workspaceDrafts retained withdrawn A: draft=%q meta=%+v", savedDraft, savedMeta)
	}

	// Close store and reopen the workspace SQLite DB to verify durable persistence across restart.
	st.Close()
	closed = true

	dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
	reopened, err := cache.Open(ctx, dbPath)
	if err != nil {
		t.Fatalf("cache.Open(%s): %v", dbPath, err)
	}
	defer reopened.Close()

	rows, err := reopened.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(rows) != 1 {
		t.Fatalf("expected 1 surviving outbox row across reopen, got rows=%+v err=%v", rows, err)
	}
	if strings.Contains(rows[0].PayloadJSON, "msg_a_r4f1") || strings.Contains(rows[0].PayloadJSON, "SECRET_A_R4F1") {
		t.Fatalf("R4 F1 regression: withdrawn A survived in SQLite outbox across reopen: %s", rows[0].PayloadJSON)
	}
	if !strings.Contains(rows[0].PayloadJSON, "msg_b_r4f1") || !strings.Contains(rows[0].PayloadJSON, "keep outbox r4f1") {
		t.Fatalf("expected surviving B + keep text in SQLite outbox, got: %s", rows[0].PayloadJSON)
	}

	drafts, err := reopened.ListRoomDraftMeta(ctx)
	if err != nil {
		t.Fatalf("ListRoomDraftMeta: %v", err)
	}
	if strings.Contains(drafts["room_general"], "msg_a_r4f1") || strings.Contains(drafts["room_general"], "SECRET_A_R4F1") || !strings.Contains(drafts["room_general"], "keep draft r4f1") {
		t.Fatalf("R4 F1 regression: withdrawn A survived in SQLite room_draft_meta across reopen: %q", drafts["room_general"])
	}

	msgs, err := reopened.ListMessages(ctx, "room_general", 50)
	if err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	for _, m := range msgs {
		if m.ID == "msg_a_r4f1" {
			t.Fatalf("R4 F1 regression: withdrawn message A survived in SQLite messages across reopen: %+v", m)
		}
	}
}

func TestV2R4F2Attempts4WithdrawnAThenB503ExhaustsBeforeOnRetractedReentry(t *testing.T) {
	t.Parallel()

	t.Run("attempts_4_exhausts_before_reentry", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var (
			getBCount atomic.Int32
			postCount atomic.Int32
		)
		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r4f2":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r4f2", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r4f2":
				n := getBCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if n == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on B"}}`))
					return
				}
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_b_r4f2", TenantID: "ten_1", RoomID: "room_general", RawMessage: "KEEP_B_R4F2", MessageKind: "text",
				})
				return
			case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
				postCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_sent_r4f2", TenantID: "ten_1", RoomID: "room_general", RawMessage: "keep r4f2", MessageKind: "text",
				})
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		qA := InlineQuote{MessageID: "msg_a_r4f2", Text: "> Alice:\n> SECRET_A_R4F2", SourceText: "> Alice:\n> SECRET_A_R4F2"}
		qB := InlineQuote{MessageID: "msg_b_r4f2", Text: "> Bob:\n> KEEP_B_R4F2", SourceText: "> Bob:\n> KEEP_B_R4F2"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r4f2", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
		}
		for i := 0; i < cache.MaxOutboxAttempts-1; i++ {
			if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var (
			reenterOnce sync.Once
			innerRan    atomic.Bool
			innerSent   int
			innerErr    error
			gotIDs      []string
			mu          sync.Mutex
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			mu.Lock()
			gotIDs = append(gotIDs, ev.MessageIDs...)
			mu.Unlock()
			reenterOnce.Do(func() {
				innerRan.Store(true)
				innerSent, innerErr = st.DrainMessageOutbox(ctx)
			})
		})

		sent, outerErr := st.DrainMessageOutbox(ctx)
		if !innerRan.Load() {
			t.Fatal("expected onRetracted reentry to run")
		}
		if innerSent != 0 || innerErr != nil {
			t.Fatalf("R4 F2 regression: reentrant drain should see already-exhausted row, got sent=%d err=%v", innerSent, innerErr)
		}
		if sent != 0 || outerErr == nil {
			t.Fatalf("expected outer drain to return 503 exhaustion error, got sent=%d err=%v", sent, outerErr)
		}
		if getBCount.Load() != 1 || postCount.Load() != 0 {
			t.Fatalf("R4 F2 regression: 6th attempt executed on reentry: getB=%d post=%d (want getB=1 post=0)", getBCount.Load(), postCount.Load())
		}
		rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected exhausted row deleted from SQLite outbox, got rows=%+v err=%v", rowsAfter, err)
		}
		mu.Lock()
		idsCopy := append([]string(nil), gotIDs...)
		mu.Unlock()
		if !slices.Equal(idsCopy, []string{"msg_a_r4f2"}) {
			t.Fatalf("expected onRetracted([msg_a_r4f2]), got %v", idsCopy)
		}
	})

	t.Run("attempts_3_charges_4th_before_reentry_then_reentry_exhausts_5th", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var getBCount atomic.Int32
		upstreamURL, err := url.Parse(srv.URL)
		if err != nil {
			t.Fatalf("parse upstream URL: %v", err)
		}
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r4f2b":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r4f2b", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r4f2b":
				getBCount.Add(1)
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"simulated 503 on B"}}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		qA := InlineQuote{MessageID: "msg_a_r4f2b", Text: "> Alice:\n> SECRET_A_R4F2B", SourceText: "> Alice:\n> SECRET_A_R4F2B"}
		qB := InlineQuote{MessageID: "msg_b_r4f2b", Text: "> Bob:\n> KEEP_B_R4F2B", SourceText: "> Bob:\n> KEEP_B_R4F2B"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r4f2b", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		rows, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rows) != 1 {
			t.Fatalf("expected 1 queued row, got rows=%+v err=%v", rows, err)
		}
		for i := 0; i < cache.MaxOutboxAttempts-2; i++ {
			if err := st.Cache().MarkOutboxAttempt(ctx, rows[0].ID, "prior 503"); err != nil {
				t.Fatalf("MarkOutboxAttempt %d: %v", i, err)
			}
		}
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var (
			reenterOnce sync.Once
			innerErr    error
		)
		st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
			reenterOnce.Do(func() {
				_, innerErr = st.DrainMessageOutbox(ctx)
			})
		})

		sent, outerErr := st.DrainMessageOutbox(ctx)
		if sent != 0 || outerErr == nil || innerErr == nil {
			t.Fatalf("expected both 4th outer and 5th inner drains to observe 503, got sent=%d outerErr=%v innerErr=%v", sent, outerErr, innerErr)
		}
		if getBCount.Load() != 2 {
			t.Fatalf("expected exactly 2 GET B calls (4th + 5th), got %d", getBCount.Load())
		}
		rowsAfter, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(rowsAfter) != 0 {
			t.Fatalf("expected row exhausted after 5th attempt, got rows=%+v err=%v", rowsAfter, err)
		}
		sentNext, errNext := st.DrainMessageOutbox(ctx)
		if sentNext != 0 || errNext != nil || getBCount.Load() != 2 {
			t.Fatalf("unexpected 6th attempt after exhaustion: sent=%d err=%v getB=%d", sentNext, errNext, getBCount.Load())
		}
	})
}

func TestV2R4F3SecondaryPanicInBDuringUnwindOfAPreservesOriginalPanicAndDrainsC(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var (
		mu        sync.Mutex
		delivered []string
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, ev.MessageIDs...)
		mu.Unlock()
		if len(ev.MessageIDs) != 1 {
			return
		}
		switch ev.MessageIDs[0] {
		case "msg_a_r4f3":
			st.RetractRoomMessage(ctx, "room_general", "msg_b_r4f3")
			st.RetractRoomMessage(ctx, "room_general", "msg_c_r4f3")
			panic("originalA-r4f3")
		case "msg_b_r4f3":
			panic("secondaryB-r4f3")
		}
	})

	var recovered any
	func() {
		defer func() {
			recovered = recover()
		}()
		st.RetractRoomMessage(ctx, "room_general", "msg_a_r4f3")
	}()

	if recovered != "originalA-r4f3" {
		t.Fatalf("R4 F3 regression: secondary panic in B replaced original panic A: got %v, want originalA-r4f3", recovered)
	}
	mu.Lock()
	got := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(got, []string{"msg_a_r4f3", "msg_b_r4f3", "msg_c_r4f3"}) {
		t.Fatalf("R4 F3 regression: C was stranded after secondary panic in B, delivered=%v", got)
	}
	st.retractedEmitMu.Lock()
	qLen := len(st.retractedEmitQueue)
	active := st.retractedEmitActive
	st.retractedEmitMu.Unlock()
	if qLen != 0 || active {
		t.Fatalf("R4 F3 regression: emit queue not clean after unwind: len=%d active=%v", qLen, active)
	}

	st.RetractRoomMessage(ctx, "room_general", "msg_d_r4f3")
	mu.Lock()
	gotAfter := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(gotAfter, []string{"msg_a_r4f3", "msg_b_r4f3", "msg_c_r4f3", "msg_d_r4f3"}) {
		t.Fatalf("expected subsequent event D delivered normally, got %v", gotAfter)
	}
}

func TestV2R4F4SetNotifierPanicDuringAStillDrainsQueuedEventAndPreservesPanic(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, ctx, st)

	var (
		mu        sync.Mutex
		delivered []string
		armPanic  atomic.Bool
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		mu.Lock()
		delivered = append(delivered, ev.MessageIDs...)
		mu.Unlock()
	})
	st.SetNotifier(func() {
		if armPanic.CompareAndSwap(true, false) {
			panic("notifier-boom-r4f4")
		}
	})
	t.Cleanup(func() { st.SetNotifier(nil) })

	armPanic.Store(true)
	var recovered any
	func() {
		defer func() {
			recovered = recover()
		}()
		st.RetractRoomMessage(ctx, "room_general", "msg_a_r4f4")
	}()

	if recovered != "notifier-boom-r4f4" {
		t.Fatalf("R4 F4 regression: expected notifier panic preserved, got %v", recovered)
	}
	mu.Lock()
	got := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(got, []string{"msg_a_r4f4"}) {
		t.Fatalf("R4 F4 regression: queued event A was stranded when SetNotifier panicked, delivered=%v", got)
	}
	st.retractedEmitMu.Lock()
	qLen := len(st.retractedEmitQueue)
	active := st.retractedEmitActive
	st.retractedEmitMu.Unlock()
	if qLen != 0 || active {
		t.Fatalf("R4 F4 regression: emit queue not clean after SetNotifier panic: len=%d active=%v", qLen, active)
	}

	st.RetractRoomMessage(ctx, "room_general", "msg_b_r4f4")
	mu.Lock()
	gotAfter := append([]string(nil), delivered...)
	mu.Unlock()
	if !slices.Equal(gotAfter, []string{"msg_a_r4f4", "msg_b_r4f4"}) {
		t.Fatalf("expected subsequent event B delivered cleanly, got %v", gotAfter)
	}
}

func TestV2R4F5QuoteGet401HostPrefsDeleteRunsWithoutMessageDrainMuOrStoreMu(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	upstreamURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse upstream URL: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_q_r4f5" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"token revoked"}}`))
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	prefs := &hookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	cfgStore := config.NewStore(prefs, config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	activeHost, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("expected active host")
	}
	st.mu.RLock()
	origBinding := st.workspaceKey
	st.mu.RUnlock()
	if !cfgStore.CanResumeWorkspace(activeHost, origBinding) {
		t.Fatal("expected workspace proof before 401")
	}

	q := InlineQuote{MessageID: "msg_q_r4f5", Text: "> Alice:\n> Q_R4F5", SourceText: "> Alice:\n> Q_R4F5"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", q.Text+"\n\nkeep r4f5", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{q},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	var (
		armed            atomic.Bool
		deleteCalled     atomic.Bool
		setHostsCalled   atomic.Bool
		drainLockFreeDel atomic.Bool
		storeLockFreeDel atomic.Bool
		drainLockFreeSet atomic.Bool
		storeLockFreeSet atomic.Bool
		reenterOnce      sync.Once
		reenterCompleted atomic.Bool
	)
	checkLockFree := func(drainFlag, storeFlag *atomic.Bool) {
		if st.messageDrainMu.TryLock() {
			drainFlag.Store(true)
			st.messageDrainMu.Unlock()
		}
		if st.mu.TryLock() {
			storeFlag.Store(true)
			st.mu.Unlock()
		}
		// Must not deadlock on config.Store.mu either.
		_, _ = cfgStore.ActiveHost()
		_ = st.ReplaySession(ctx)
		reenterOnce.Do(func() {
			_, _ = st.DrainMessageOutbox(ctx)
			reenterCompleted.Store(true)
		})
	}
	prefs.mu.Lock()
	prefs.onDelete = func(key string) {
		if armed.Load() && strings.HasPrefix(key, "linger.workspace.v1.") {
			deleteCalled.Store(true)
			checkLockFree(&drainLockFreeDel, &storeLockFreeDel)
		}
	}
	prefs.onSet = func(key string) {
		if armed.Load() && key == "linger.hosts.v1" {
			setHostsCalled.Store(true)
			checkLockFree(&drainLockFreeSet, &storeLockFreeSet)
		}
	}
	prefs.mu.Unlock()
	t.Cleanup(func() {
		prefs.mu.Lock()
		prefs.onDelete = nil
		prefs.onSet = nil
		prefs.mu.Unlock()
	})

	armed.Store(true)
	done := make(chan error, 1)
	go func() {
		_, dErr := st.DrainMessageOutbox(ctx)
		done <- dErr
	}()
	select {
	case dErr := <-done:
		if dErr != nil {
			t.Fatalf("expected clean stop on 401 expiry, got %v", dErr)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("R4 F5 regression: host prefs.delete/prefs.set deadlocked under locks on quote 401")
	}

	if !deleteCalled.Load() || !setHostsCalled.Load() {
		t.Fatalf("expected both prefs.delete and prefs.set hooks to fire, got delete=%v set=%v", deleteCalled.Load(), setHostsCalled.Load())
	}
	if !drainLockFreeDel.Load() || !storeLockFreeDel.Load() || !drainLockFreeSet.Load() || !storeLockFreeSet.Load() {
		t.Fatalf("R4 F5 regression: prefs I/O ran while holding locks: del(drain=%v store=%v) set(drain=%v store=%v)",
			drainLockFreeDel.Load(), storeLockFreeDel.Load(), drainLockFreeSet.Load(), storeLockFreeSet.Load())
	}
	if !reenterCompleted.Load() {
		t.Fatal("expected synchronous reentry DrainMessageOutbox from prefs hook to complete")
	}
	if st.Snapshot().Phase != PhaseExpired {
		t.Fatalf("expected PhaseExpired after 401, got %v", st.Snapshot().Phase)
	}
	if cfgStore.CanResumeWorkspace(activeHost, origBinding) {
		t.Fatal("expected revoked workspace proof to be cleared")
	}

	// Ownership guard: a stale deferred clear for oldBinding must NOT revoke a
	// newer login's workspace proof on the same hostID.
	armed.Store(false)
	newBinding := config.BindCredentials("fresh-token-r4f5", nil)
	if err := cfgStore.RememberWorkspace(activeHost, newBinding); err != nil {
		t.Fatalf("RememberWorkspace(newBinding): %v", err)
	}
	oldProof, _ := cfgStore.WorkspaceProofFor(activeHost.ID, activeHost.AddedAt, origBinding)
	if len(oldProof) > 0 {
		t.Fatalf("expected WorkspaceProofFor to refuse mismatched oldBinding when newer proof is stored, got len=%d", len(oldProof))
	}
	// Even with a previously captured stale proof byte slice, ForgetWorkspaceProofIfMatches must keep newBinding intact.
	staleProof := []byte("stale-proof-bytes-from-prior-session")
	if err := cfgStore.ForgetWorkspaceProofIfMatches(activeHost.ID, staleProof); err != nil {
		t.Fatalf("ForgetWorkspaceProofIfMatches(stale): %v", err)
	}
	if !cfgStore.CanResumeWorkspace(activeHost, newBinding) {
		t.Fatal("R4 F5 regression: stale ForgetWorkspaceProofIfMatches wiped a newer login's proof")
	}
}
