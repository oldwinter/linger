package state

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func newTargetComputerTestStore(t *testing.T, srv *testutil.FakeServer) (*AppStore, *config.Store, string, string) {
	t.Helper()
	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
	})
	t.Cleanup(st.Close)
	ctx := context.Background()
	prof, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
	if err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := st.WaitBackgroundDrains(hydrateCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}
	return st, cfgStore, dir, prof.ID
}

func countEndpointHits(srv *testutil.FakeServer, endpoint string) int {
	n := 0
	for _, ep := range srv.SnapshotRequestedEndpoints() {
		if ep == endpoint {
			n++
		}
	}
	return n
}

func TestTargetComputerDraftPersistenceAndRetractionPreservation(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	onlineID, offlineID := srv.UseDuplicateNamedComputers()
	st, cfgStore, dir, hostID := newTargetComputerTestStore(t, srv)
	ctx := context.Background()

	quote := InlineQuote{MessageID: "msg_retract", Text: "> Alice:\n> Ephemeral note"}
	target := offlineID
	st.SetDraftWithFullMetaFor(ctx, "room_general", quote.Text+"\n\nKeep my local prompt", "msg_retract", []InlineQuote{quote}, &target)

	// Retracting the quoted message must scrub the quote while preserving target_computer_id.
	ev := st.RetractRoomMessage(ctx, "room_general", "msg_retract")
	if !ev.DraftCleared || !ev.DraftReplyCleared {
		t.Fatalf("expected quote stripped on retraction, got %+v", ev)
	}
	if got := st.GetDraft("room_general"); got != "Keep my local prompt" {
		t.Fatalf("draft=%q, want Keep my local prompt", got)
	}
	meta := st.GetDraftMeta("room_general")
	if meta.TargetComputerID != offlineID || meta.ReplyToID != "" {
		t.Fatalf("expected target_computer_id=%q preserved after retraction, got %+v", offlineID, meta)
	}

	// Updating text via SetDraftFor must keep pinned target_computer_id intact until explicitly changed.
	st.SetDraftFor(ctx, "room_general", "Updated prompt for relaunch")
	if st.GetDraftMeta("room_general").TargetComputerID != offlineID {
		t.Fatalf("SetDraftFor dropped target_computer_id: %+v", st.GetDraftMeta("room_general"))
	}

	// Simulate app relaunch from SQLite cache: persisted target_computer_id + draft text must restore.
	st.Close()
	st2 := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
	})
	t.Cleanup(st2.Close)
	if err := st2.ConnectHost(ctx, hostID); err != nil {
		t.Fatalf("relaunch ConnectHost: %v", err)
	}
	hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_ = st2.WaitBackgroundDrains(hydrateCtx)

	if got := st2.GetDraft("room_general"); got != "Updated prompt for relaunch" {
		t.Fatalf("relaunch draft=%q, want Updated prompt for relaunch", got)
	}
	if got := st2.GetDraftMeta("room_general").TargetComputerID; got != offlineID {
		t.Fatalf("relaunch target_computer_id=%q, want %q", got, offlineID)
	}

	// Switching target computer updates persisted meta without losing text.
	st2.SetDraftTargetComputerFor(ctx, "room_general", onlineID)
	if st2.GetDraft("room_general") != "Updated prompt for relaunch" || st2.GetDraftMeta("room_general").TargetComputerID != onlineID {
		t.Fatalf("SetDraftTargetComputerFor lost text or target: text=%q meta=%+v", st2.GetDraft("room_general"), st2.GetDraftMeta("room_general"))
	}
}

func TestTargetComputerFailClosedOnlineAndNoSilentFallback(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	onlineID, offlineID := srv.UseDuplicateNamedComputers()
	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx := context.Background()

	// 1. Cached offline computer fails closed BEFORE hitting network and retains draft + target_computer_id.
	st.SetDraftFor(ctx, "room_general", "Run tests on offline Mac")
	st.SetDraftTargetComputerFor(ctx, "room_general", offlineID)
	beforeCount := len(srv.MessagesByRoom["room_general"])

	_, err = st.SendMessageWithOptions(ctx, "room_general", "Run tests on offline Mac", nil, nil, SendMessageOptions{
		TargetComputerID: offlineID,
	})
	code, ok := api.ClassifyTargetComputerError(err)
	if !ok || code != api.ErrCodeTargetComputerOffline {
		t.Fatalf("expected TARGET_COMPUTER_OFFLINE, got err=%v (code=%q ok=%v)", err, code, ok)
	}
	if len(srv.MessagesByRoom["room_general"]) != beforeCount {
		t.Fatalf("expected 0 messages created on offline preflight failure")
	}
	if st.GetDraft("room_general") != "Run tests on offline Mac" || st.GetDraftMeta("room_general").TargetComputerID != offlineID {
		t.Fatalf("draft or target lost after offline rejection: draft=%q meta=%+v", st.GetDraft("room_general"), st.GetDraftMeta("room_general"))
	}

	// 2. Server-side mismatch (409 TARGET_COMPUTER_MISMATCH) retains draft + target_computer_id.
	srv.SetTargetComputerMismatchRoom("room_general", true)
	st.SetDraftTargetComputerFor(ctx, "room_general", onlineID)
	_, err = st.SendMessageWithOptions(ctx, "room_general", "Run tests on wrong Mac", nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
	})
	code, ok = api.ClassifyTargetComputerError(err)
	if !ok || code != api.ErrCodeTargetComputerMismatch {
		t.Fatalf("expected TARGET_COMPUTER_MISMATCH, got err=%v (code=%q ok=%v)", err, code, ok)
	}
	if st.GetDraft("room_general") != "Run tests on offline Mac" || st.GetDraftMeta("room_general").TargetComputerID != onlineID {
		t.Fatalf("draft must stay intact on mismatch: draft=%q meta=%+v", st.GetDraft("room_general"), st.GetDraftMeta("room_general"))
	}

	// 3. Server-side revoked/removed computer when cache is stale returns TARGET_COMPUTER_UNAVAILABLE and retains draft.
	srv.SetTargetComputerMismatchRoom("room_general", false)
	srv.RemoveComputer(onlineID)
	_, err = st.SendMessageWithOptions(ctx, "room_general", "Run tests on revoked Mac", nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
	})
	code, ok = api.ClassifyTargetComputerError(err)
	if !ok || code != api.ErrCodeTargetComputerUnavailable {
		t.Fatalf("expected TARGET_COMPUTER_UNAVAILABLE, got err=%v (code=%q ok=%v)", err, code, ok)
	}
	if st.GetDraftMeta("room_general").TargetComputerID != onlineID {
		t.Fatalf("target_computer_id must stay retained after server unavailable rejection")
	}

	// 4. Online computer succeeds with exact target_computer_id stamped and clears draft.
	onlineID2, _ := srv.UseDuplicateNamedComputers()
	if _, err := st.RefreshLocalComputers(ctx); err != nil {
		t.Fatalf("RefreshLocalComputers: %v", err)
	}
	st.SetDraftFor(ctx, "room_general", "Deploy from online Mac")
	st.SetDraftTargetComputerFor(ctx, "room_general", onlineID2)
	msg, err := st.SendMessageWithOptions(ctx, "room_general", "Deploy from online Mac", nil, nil, SendMessageOptions{
		TargetComputerID: onlineID2,
	})
	if err != nil {
		t.Fatalf("online targeted send failed: %v", err)
	}
	if msg.TargetComputerID != onlineID2 || srv.LastCreateMessageTargetID != onlineID2 {
		t.Fatalf("expected target_computer_id=%q on server message, got msg=%q last=%q", onlineID2, msg.TargetComputerID, srv.LastCreateMessageTargetID)
	}
	if st.GetDraft("room_general") != "" || st.GetDraftMeta("room_general").TargetComputerID != "" {
		t.Fatalf("expected draft & target cleared after successful send: draft=%q meta=%+v", st.GetDraft("room_general"), st.GetDraftMeta("room_general"))
	}
}

func TestTargetComputerOutboxPreservesTargetPausesWhenOfflineAndNeverSilentlySubstitutes(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	onlineID, _ := srv.UseDuplicateNamedComputers()

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx := context.Background()
	const postEndpoint = "POST /v0/rooms/room_general/messages"
	initialPosts := countEndpointHits(srv, postEndpoint)

	// Phone goes offline while comp_macbook_alpha001 was last known online -> enqueues into outbox WITH target_computer_id.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()

	st.SetDraftFor(ctx, "room_general", "Queued targeted work")
	st.SetDraftTargetComputerFor(ctx, "room_general", onlineID)
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "Queued targeted work", nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
	}); err != nil {
		t.Fatalf("offline targeted enqueue failed: %v", err)
	}
	// Also enqueue an unrelated untargeted message to prove paused targeted item never head-of-line blocks it.
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "Unpinned follow-up", nil, nil, SendMessageOptions{
		ClearTargetComputer: true,
	}); err != nil {
		t.Fatalf("offline untargeted enqueue failed: %v", err)
	}

	// Verify target_computer_id is preserved inside SQLite outbox payload_json.
	items, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 2 {
		t.Fatalf("expected 2 outbox items, got len=%d err=%v", len(items), err)
	}
	var firstPl messageOutboxPayload
	if err := json.Unmarshal([]byte(items[0].PayloadJSON), &firstPl); err != nil {
		t.Fatalf("unmarshal outbox payload: %v", err)
	}
	if firstPl.TargetComputerID != onlineID {
		t.Fatalf("outbox lost target_computer_id: got %q, want %q", firstPl.TargetComputerID, onlineID)
	}

	// Target computer goes offline BEFORE phone reconnects and drains outbox.
	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 1 {
		t.Fatalf("expected unrelated unpinned item to send (sent=1), got sent=%d err=%v", sent, drainErr)
	}
	code, ok := api.ClassifyTargetComputerError(drainErr)
	if !ok || code != api.ErrCodeTargetComputerOffline {
		t.Fatalf("expected TARGET_COMPUTER_OFFLINE from drain, got err=%v", drainErr)
	}
	if got := countEndpointHits(srv, postEndpoint) - initialPosts; got != 1 {
		t.Fatalf("expected only the unpinned message POSTed (1), got %d POSTs", got)
	}

	// Draft + target_computer_id must be restored in composer and outbox item must be paused (not deleted, not stripped).
	if st.GetDraft("room_general") != "Queued targeted work" || st.GetDraftMeta("room_general").TargetComputerID != onlineID {
		t.Fatalf("expected paused outbox draft restored with target_computer_id=%q, got draft=%q meta=%+v", onlineID, st.GetDraft("room_general"), st.GetDraftMeta("room_general"))
	}
	remaining, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(remaining) != 1 {
		t.Fatalf("expected 1 paused outbox item retained, got len=%d err=%v", len(remaining), err)
	}
	var pausedPl messageOutboxPayload
	_ = json.Unmarshal([]byte(remaining[0].PayloadJSON), &pausedPl)
	if pausedPl.TargetComputerID != onlineID || pausedPl.TargetRevalidationCode != api.ErrCodeTargetComputerOffline {
		t.Fatalf("expected paused payload preserving target_computer_id, got %+v", pausedPl)
	}
	if remaining[0].Attempts != 0 {
		t.Fatalf("paused item must not burn retry attempts, got attempts=%d", remaining[0].Attempts)
	}

	// A second DrainMessageOutbox while paused must NOT issue any POST or blind retry.
	sent2, drainErr2 := st.DrainMessageOutbox(ctx)
	if sent2 != 0 || !api.IsTargetComputerError(drainErr2) {
		t.Fatalf("second drain on paused item: sent=%d err=%v", sent2, drainErr2)
	}
	if got := countEndpointHits(srv, postEndpoint) - initialPosts; got != 1 {
		t.Fatalf("paused item must make 0 additional POSTs, got total=%d", got)
	}

	// User explicitly revalidates after computer comes back online -> drains cleanly with target_computer_id intact!
	srv.SetComputerStatus(onlineID, "online", false)
	if _, err := st.RefreshLocalComputers(ctx); err != nil {
		t.Fatalf("RefreshLocalComputers: %v", err)
	}
	revalidated, err := st.RevalidatePausedTargetOutbox(ctx, "room_general", onlineID)
	if err != nil || revalidated != 1 {
		t.Fatalf("RevalidatePausedTargetOutbox: count=%d err=%v", revalidated, err)
	}
	sent3, drainErr3 := st.DrainMessageOutbox(ctx)
	if drainErr3 != nil || sent3 != 1 {
		t.Fatalf("revalidated drain failed: sent=%d err=%v", sent3, drainErr3)
	}
	if srv.LastCreateMessageTargetID != onlineID {
		t.Fatalf("expected revalidated send to preserve target_computer_id=%q, got %q", onlineID, srv.LastCreateMessageTargetID)
	}
	finalItems, _ := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if len(finalItems) != 0 {
		t.Fatalf("expected outbox empty after revalidated drain, got %d", len(finalItems))
	}
	if errors.Is(drainErr3, cache.ErrPermanentOutboxFailure) {
		t.Fatalf("unexpected permanent error on revalidated drain")
	}
}

func TestOutboxPauseUpdateFailureSurfacesErrorAndPreventsHotRetryLoop(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	onlineID, _ := srv.UseDuplicateNamedComputers()
	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx := context.Background()
	listEndpoint := "GET /v0/tenants/ten_1/local-computers"
	postEndpoint := "POST /v0/rooms/room_general/messages"

	// Queue an offline message pinned to onlineID.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "Paused despite disk error", nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}

	// Inject a SQLite persistence failure on UpdateOutboxPayload.
	injectedErr := errors.New("sqlite disk full")
	st.SetTestUpdateOutboxPayloadHook(func(ctx context.Context, cs *cache.Store, id int64, payload any) error {
		return injectedErr
	})

	// Computer goes offline before reconnect; drain pauses row and MUST surface injectedErr.
	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	postsBefore := countEndpointHits(srv, postEndpoint)
	sent, drainErr := st.DrainMessageOutbox(ctx)
	if sent != 0 {
		t.Fatalf("expected sent=0 when target offline, got %d", sent)
	}
	var tcErr *TargetComputerError
	if !errors.As(drainErr, &tcErr) || tcErr.Code != api.ErrCodeTargetComputerOffline {
		t.Fatalf("expected TargetComputerError(OFFLINE), got %v", drainErr)
	}
	if !errors.Is(drainErr, injectedErr) || !errors.Is(tcErr.PersistErr, injectedErr) {
		t.Fatalf("expected UpdateOutboxPayload failure surfaced via PersistErr/errors.Is, got err=%v persistErr=%v", drainErr, tcErr.PersistErr)
	}

	// Subsequent automatic drains MUST skip the paused item via in-memory marker
	// with ZERO repeated roster refreshes and ZERO message POSTs.
	listHitsAfterPause := countEndpointHits(srv, listEndpoint)
	for i := 0; i < 3; i++ {
		sN, errN := st.DrainMessageOutbox(ctx)
		if sN != 0 || !api.IsTargetComputerError(errN) {
			t.Fatalf("drain #%d: expected paused skip, got sent=%d err=%v", i+1, sN, errN)
		}
	}
	if got := countEndpointHits(srv, listEndpoint) - listHitsAfterPause; got != 0 {
		t.Fatalf("hot-retry loop detected: expected 0 roster refreshes while paused, got %d", got)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 0 {
		t.Fatalf("expected 0 POSTs while paused, got %d", got)
	}

	// Once SQLite recovers, the next automatic drain lazily persists the pause code
	// (still with 0 roster refreshes!).
	st.SetTestUpdateOutboxPayloadHook(nil)
	if sN, errN := st.DrainMessageOutbox(ctx); sN != 0 || !api.IsTargetComputerError(errN) {
		t.Fatalf("lazy persist drain: sent=%d err=%v", sN, errN)
	}
	if got := countEndpointHits(srv, listEndpoint) - listHitsAfterPause; got != 0 {
		t.Fatalf("expected 0 roster refreshes during lazy persist, got %d", got)
	}
	remaining, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(remaining) != 1 {
		t.Fatalf("expected 1 outbox row, got len=%d err=%v", len(remaining), err)
	}
	var pl messageOutboxPayload
	_ = json.Unmarshal([]byte(remaining[0].PayloadJSON), &pl)
	if pl.TargetRevalidationCode != api.ErrCodeTargetComputerOffline || pl.TargetComputerID != onlineID {
		t.Fatalf("expected lazily persisted pause code with intact target_computer_id, got %+v", pl)
	}

	// Explicit user revalidation for the same computer after recovery drains cleanly.
	srv.SetComputerStatus(onlineID, "online", false)
	if _, err := st.RefreshLocalComputers(ctx); err != nil {
		t.Fatalf("RefreshLocalComputers: %v", err)
	}
	revalidated, err := st.RevalidatePausedTargetOutboxForComputer(ctx, "room_general", onlineID, nil)
	if err != nil || revalidated != 1 {
		t.Fatalf("RevalidatePausedTargetOutboxForComputer: count=%d err=%v", revalidated, err)
	}
	sentAfter, errAfter := st.DrainMessageOutbox(ctx)
	if errAfter != nil || sentAfter != 1 {
		t.Fatalf("expected clean drain after revalidation: sent=%d err=%v", sentAfter, errAfter)
	}
	if srv.LastCreateMessageTargetID != onlineID {
		t.Fatalf("expected target_computer_id=%q preserved, got %q", onlineID, srv.LastCreateMessageTargetID)
	}
}

func TestRetractionDropAckOutboxClearsPausedTargetOutboxMarker(t *testing.T) {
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
				RawMessage: "Let us verify the build pipeline.",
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
	ctx := context.Background()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := st.WaitBackgroundDrains(hydrateCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}

	// Enqueue a quote-only targeted message while offline referencing live msg_1.
	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> Let us verify the build pipeline.",
		SourceText: "> Alice:\n> Let us verify the build pipeline.",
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

	// Pause the outbox row because the target computer went offline.
	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	if sent, drainErr := st.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
		t.Fatalf("expected paused outbox error, got sent=%d err=%v", sent, drainErr)
	}

	items, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 paused outbox row, got len=%d err=%v", len(items), err)
	}
	pausedID := items[0].ID
	if !st.HasPausedTargetOutboxItem(pausedID) || st.PausedTargetOutboxCount() != 1 {
		t.Fatalf("expected pausedTargetOutbox to track item %d (count=%d)", pausedID, st.PausedTargetOutboxCount())
	}

	// Retract the quoted message so scrubOutboxRowsUnderCacheMu drops and AckOutboxes the row.
	ev := st.applyRetractionsForSession(ctx, st.OutboxSession(), "room_general", []string{quote.MessageID}, false)
	if ev.OutboxDroppedCount != 1 {
		t.Fatalf("expected OutboxDroppedCount=1, got %+v", ev)
	}

	afterItems, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(afterItems) != 0 {
		t.Fatalf("expected SQLite outbox row deleted after retraction drop, got len=%d err=%v", len(afterItems), err)
	}
	if st.HasPausedTargetOutboxItem(pausedID) || st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("expected pausedTargetOutbox marker cleared after AckOutbox drop (has=%v count=%d)", st.HasPausedTargetOutboxItem(pausedID), st.PausedTargetOutboxCount())
	}
}

type failAckStateDB struct {
	cache.DB
	failMode atomic.Int32
	ackErr   error
}

func (f *failAckStateDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "DELETE FROM outbox_queue") {
		switch f.failMode.Load() {
		case 1:
			return f.ackErr
		case 2:
			return context.Canceled
		}
	}
	return f.DB.Execute(ctx, sql, args...)
}

func TestDrainMessageOutboxClearsPausedMarkerOnlyAfterAckOutboxSucceeds(t *testing.T) {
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
				RawMessage: "Let us verify the build pipeline.",
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	injectedAckErr := errors.New("sqlite ack write failed")
	var wrappedDB atomic.Pointer[failAckStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &failAckStateDB{DB: db, ackErr: injectedAckErr}
		wrappedDB.Store(w)
		return w, nil
	}

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     dir,
		CacheOpener: opener,
	})
	t.Cleanup(st.Close)
	ctx := context.Background()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := st.WaitBackgroundDrains(hydrateCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains: %v", err)
	}

	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> Let us verify the build pipeline.",
		SourceText: "> Alice:\n> Let us verify the build pipeline.",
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

	items, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 paused outbox item, got len=%d err=%v", len(items), err)
	}
	pausedID := items[0].ID
	if !st.HasPausedTargetOutboxItem(pausedID) {
		t.Fatalf("expected pausedTargetOutbox marker present for id=%d", pausedID)
	}

	st.mu.Lock()
	st.recordRetractedIDLocked("room_general", quote.MessageID)
	st.mu.Unlock()

	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected CacheOpener to wrap cache DB")
	}

	dbWrapper.failMode.Store(1)
	_, failErr := st.DrainMessageOutbox(ctx)
	if !errors.Is(failErr, injectedAckErr) {
		t.Fatalf("expected injectedAckErr from failed AckOutbox, got %v", failErr)
	}
	if _, exists, gErr := st.cacheStore.GetOutboxItem(ctx, pausedID); gErr != nil || !exists {
		t.Fatalf("expected SQLite outbox row preserved on AckOutbox failure (exists=%v err=%v)", exists, gErr)
	}
	if !st.HasPausedTargetOutboxItem(pausedID) {
		t.Fatalf("pausedTargetOutbox marker must remain intact when AckOutbox fails")
	}

	dbWrapper.failMode.Store(2)
	_, cancelErr := st.DrainMessageOutbox(ctx)
	if !errors.Is(cancelErr, context.Canceled) {
		t.Fatalf("expected context.Canceled from canceled AckOutbox, got %v", cancelErr)
	}
	if _, exists, gErr := st.cacheStore.GetOutboxItem(ctx, pausedID); gErr != nil || !exists {
		t.Fatalf("expected SQLite outbox row preserved on canceled AckOutbox (exists=%v err=%v)", exists, gErr)
	}
	if !st.HasPausedTargetOutboxItem(pausedID) {
		t.Fatalf("pausedTargetOutbox marker must remain intact when AckOutbox is canceled")
	}

	dbWrapper.failMode.Store(0)
	_, okErr := st.DrainMessageOutbox(ctx)
	if !errors.Is(okErr, cache.ErrPermanentOutboxFailure) || !strings.Contains(okErr.Error(), ErrQuotedMessageWithdrawn.Error()) {
		t.Fatalf("expected permanent ErrQuotedMessageWithdrawn after successful AckOutbox, got %v", okErr)
	}
	if _, exists, gErr := st.cacheStore.GetOutboxItem(ctx, pausedID); gErr != nil || exists {
		t.Fatalf("expected SQLite outbox row removed after AckOutbox (exists=%v err=%v)", exists, gErr)
	}
	if st.HasPausedTargetOutboxItem(pausedID) || st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("expected pausedTargetOutbox cleared after AckOutbox succeeded (has=%v count=%d)", st.HasPausedTargetOutboxItem(pausedID), st.PausedTargetOutboxCount())
	}
}

func TestApplyRealtimeStateInitialConnectedDoesNotSpawnRedundantOutboxDrain(t *testing.T) {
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

	const postEndpoint = "POST /v0/rooms/room_general/messages"
	postsBefore := countEndpointHits(srv, postEndpoint)

	// Queue one offline message while preserving the active verified connection.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessage(ctx, "room_general", "Should not drain on initial StateConnected", nil, nil); err != nil {
		t.Fatalf("offline SendMessage: %v", err)
	}

	// Simulate the delayed initial StateConnected transition after connectHost
	// already set PhaseConnected and ran its own tracked initial outbox drain.
	st.mu.Lock()
	st.online = true
	st.phase = PhaseConnected
	st.recheckIdentity = false
	st.streamSeen = false
	st.sseState = realtime.StateConnecting
	gen := st.connGen
	st.mu.Unlock()

	if !st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil) {
		t.Fatal("expected initial StateConnected transition to report changed=true")
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after initial StateConnected: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 0 {
		t.Fatalf("initial StateConnected spawned redundant outbox drain: got %d POSTs, want 0", got)
	}
	items, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected queued item untouched after initial StateConnected, got len=%d err=%v", len(items), err)
	}

	// Duplicate StateConnected must also not spawn any background outbox drain.
	if st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil) {
		t.Fatal("expected duplicate StateConnected to report changed=false")
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after duplicate StateConnected: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 0 {
		t.Fatalf("duplicate StateConnected spawned redundant outbox drain: got %d POSTs, want 0", got)
	}

	// Real reconnect after a stream drop MUST still trigger refresh and drain.
	if !st.applyRealtimeState(ctx, gen, realtime.StateReconnecting, errors.New("stream drop")) {
		t.Fatal("expected StateReconnecting transition to report changed=true")
	}
	if !st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil) {
		t.Fatal("expected reconnect StateConnected transition to report changed=true")
	}
	if err := st.WaitBackgroundDrains(ctx); err != nil {
		t.Fatalf("WaitBackgroundDrains after reconnect: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - postsBefore; got != 1 {
		t.Fatalf("expected real SSE reconnect to drain queued message once, got %d POSTs", got)
	}
	afterItems, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(afterItems) != 0 {
		t.Fatalf("expected outbox empty after reconnect drain, got len=%d err=%v", len(afterItems), err)
	}
}

type scrubBarrierStateDB struct {
	cache.DB
	armScrub                 atomic.Bool
	inScrub                  atomic.Bool
	outboxReadDuringScrub    atomic.Bool
	outboxDeletedDuringScrub atomic.Bool
	scrubEntered             chan struct{}
	releaseScrub             chan struct{}
	scrubOnce                sync.Once
}

func (b *scrubBarrierStateDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue ORDER BY id ASC") && b.armScrub.CompareAndSwap(true, false) {
		b.inScrub.Store(true)
		defer b.inScrub.Store(false)
		b.scrubOnce.Do(func() { close(b.scrubEntered) })
		select {
		case <-b.releaseScrub:
		case <-ctx.Done():
			return cache.Rows{}, ctx.Err()
		}
	}
	if strings.Contains(sql, "FROM outbox_queue WHERE kind = ?") && b.inScrub.Load() {
		b.outboxReadDuringScrub.Store(true)
	}
	return b.DB.Query(ctx, sql, args...)
}

func (b *scrubBarrierStateDB) Execute(ctx context.Context, sql string, args ...any) error {
	if strings.Contains(sql, "DELETE FROM outbox_queue") && b.inScrub.Load() {
		b.outboxDeletedDuringScrub.Store(true)
	}
	return b.DB.Execute(ctx, sql, args...)
}

func TestRetractionScrubSerializesWithConcurrentOutboxDrainDrop(t *testing.T) {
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
				RawMessage: "Let us verify the build pipeline.",
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	scrubEntered := make(chan struct{})
	releaseScrub := make(chan struct{})
	freeScrub := sync.OnceFunc(func() { close(releaseScrub) })
	t.Cleanup(freeScrub)

	var wrappedDB atomic.Pointer[scrubBarrierStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &scrubBarrierStateDB{
			DB:           db,
			scrubEntered: scrubEntered,
			releaseScrub: releaseScrub,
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
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> Let us verify the build pipeline.",
		SourceText: "> Alice:\n> Let us verify the build pipeline.",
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

	// Start applyRetractionsForSession and pause inside Phase 1's outboxMu.Lock()
	// scrub (ListOutbox) after tombstones are recorded and before AckOutbox runs.
	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected wrapped DB")
	}
	drainAtOutboxMu := make(chan struct{})
	var drainAtOnce sync.Once
	st.mu.Lock()
	st.testBeforeDrainOutboxMuLock = func() {
		drainAtOnce.Do(func() { close(drainAtOutboxMu) })
	}
	st.mu.Unlock()
	t.Cleanup(func() {
		st.mu.Lock()
		st.testBeforeDrainOutboxMuLock = nil
		st.mu.Unlock()
	})

	dbWrapper.armScrub.Store(true)
	evCh := make(chan RetractedMessageEvent, 1)
	go func() {
		evCh <- st.applyRetractionsForSession(ctx, st.OutboxSession(), "room_general", []string{quote.MessageID}, false)
	}()
	select {
	case <-scrubEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for retraction outbox scrub barrier")
	}

	// Launch a concurrent DrainMessageOutbox while applyRetractionsForSession holds outboxMu.Lock().
	// Wait on the explicit rendezvous channel and then positively observe the
	// drain goroutine parked inside sync.(*RWMutex).RLock from drainMessageOutboxItems
	// before releasing the retraction scrub (zero timing guesses).
	drainErrCh := make(chan error, 1)
	go func() {
		_, err := st.DrainMessageOutbox(ctx)
		drainErrCh <- err
	}()
	select {
	case <-drainAtOutboxMu:
	case dErr := <-drainErrCh:
		freeScrub()
		<-evCh
		t.Fatalf("DrainMessageOutbox finished before reaching outboxMu barrier (err=%v)", dErr)
	case <-ctx.Done():
		freeScrub()
		<-evCh
		t.Fatal("timed out waiting for DrainMessageOutbox to reach outboxMu boundary")
	}
	waitGoroutineBlockedIn(t, ctx, "drainMessageOutboxItems", "RWMutex).RLock", drainErrCh, func() {
		freeScrub()
		<-evCh
	})
	if dbWrapper.outboxReadDuringScrub.Load() || dbWrapper.outboxDeletedDuringScrub.Load() {
		freeScrub()
		<-evCh
		<-drainErrCh
		t.Fatalf("DrainMessageOutbox accessed outbox_queue before scrub release (read=%v delete=%v)",
			dbWrapper.outboxReadDuringScrub.Load(), dbWrapper.outboxDeletedDuringScrub.Load())
	}

	freeScrub()
	ev := <-evCh
	drainErr := <-drainErrCh

	if dbWrapper.outboxReadDuringScrub.Load() || dbWrapper.outboxDeletedDuringScrub.Load() {
		t.Fatalf("DrainMessageOutbox accessed outbox_queue while retraction held outboxMu (read=%v delete=%v)",
			dbWrapper.outboxReadDuringScrub.Load(), dbWrapper.outboxDeletedDuringScrub.Load())
	}
	if ev.OutboxDroppedCount != 1 {
		t.Fatalf("expected OutboxDroppedCount=1, got %+v", ev)
	}
	if drainErr != nil {
		t.Fatalf("expected concurrent drain after retraction scrub to see empty outbox (nil), got %v", drainErr)
	}
	afterItems, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(afterItems) != 0 {
		t.Fatalf("expected 0 SQLite outbox rows, got len=%d err=%v", len(afterItems), err)
	}
	if st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("expected 0 pausedTargetOutbox markers, got %d", st.PausedTargetOutboxCount())
	}
}

// waitGoroutineBlockedIn positively proves a goroutine reached and parked on a
// contended lock frame (e.g. RWMutex.RLock called by drainMessageOutboxItems)
// without any sleep or wall-clock assumption.
func waitGoroutineBlockedIn(
	t *testing.T,
	ctx context.Context,
	callerSubstr, lockSubstr string,
	earlyDone <-chan error,
	onAbort func(),
) {
	t.Helper()
	buf := make([]byte, 256*1024)
	for {
		select {
		case err := <-earlyDone:
			if onAbort != nil {
				onAbort()
			}
			t.Fatalf("goroutine bypassed expected lock %q in %q and exited early (err=%v)", lockSubstr, callerSubstr, err)
		case <-ctx.Done():
			if onAbort != nil {
				onAbort()
			}
			t.Fatalf("timed out waiting for goroutine to block in %q on %q", callerSubstr, lockSubstr)
		default:
		}
		n := runtime.Stack(buf, true)
		if n == len(buf) {
			buf = make([]byte, len(buf)*2)
			continue
		}
		for _, block := range strings.Split(string(buf[:n]), "\n\n") {
			header, _, _ := strings.Cut(block, "\n")
			if (strings.Contains(header, "[sync.") || strings.Contains(header, "[semacquire")) &&
				strings.Contains(block, callerSubstr) && strings.Contains(block, lockSubstr) {
				return
			}
		}
		runtime.Gosched()
	}
}

func TestPauseTargetComputerOutboxDoesNotLeakMarkerOrResurrectDraftAfterConcurrentRetraction(t *testing.T) {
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
				RawMessage: "SECRET_TARGET_QUOTE",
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
		Text:       "> Alice:\n> SECRET_TARGET_QUOTE",
		SourceText: "> Alice:\n> SECRET_TARGET_QUOTE",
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

	// Server marks computer offline while local cached roster is still online, so
	// DrainMessageOutbox proceeds to ListLocalComputers before pausing.
	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	gateRoster.Store(true)

	drainErrCh := make(chan error, 1)
	go func() {
		_, err := st.DrainMessageOutbox(ctx)
		drainErrCh <- err
	}()
	select {
	case <-rosterEntered:
	case <-ctx.Done():
		t.Fatal("timed out waiting for ListLocalComputers preflight")
	}

	// Retract msg_1 while ListLocalComputers is in flight; outbox row is dropped.
	ev := st.RetractRoomMessage(ctx, "room_general", quote.MessageID)
	if ev.OutboxDroppedCount != 1 {
		t.Fatalf("expected OutboxDroppedCount=1, got %+v", ev)
	}

	// Release ListLocalComputers -> offline computer triggers pauseTargetComputerOutboxItem.
	freeRoster()
	drainErr := <-drainErrCh
	if !errors.Is(drainErr, cache.ErrPermanentOutboxFailure) || !strings.Contains(drainErr.Error(), ErrQuotedMessageWithdrawn.Error()) {
		t.Fatalf("expected permanent ErrQuotedMessageWithdrawn instead of pausing deleted row, got %v", drainErr)
	}
	if st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("leaked phantom pausedTargetOutbox marker for deleted row: count=%d", st.PausedTargetOutboxCount())
	}
	if got := st.GetDraft("room_general"); got != "" {
		t.Fatalf("resurrected withdrawn quote into room draft: %q", got)
	}
	if meta := st.GetDraftMeta("room_general"); meta.TargetComputerID != "" || meta.ReplyToID != "" || len(meta.InlineQuotes) != 0 {
		t.Fatalf("resurrected withdrawn draft meta: %+v", meta)
	}
	if rows, err := st.cacheStore.ListOutboxByKind(ctx, "message.create"); err != nil || len(rows) != 0 {
		t.Fatalf("expected 0 SQLite outbox rows, got len=%d err=%v", len(rows), err)
	}
	if drafts, err := st.cacheStore.ListRoomDraftMeta(ctx); err != nil || drafts["room_general"] != "" {
		t.Fatalf("resurrected withdrawn draft in SQLite room_draft_meta: %+v err=%v", drafts, err)
	}
}
