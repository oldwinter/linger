package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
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
	waitInitialConnectSettled(t, hydrateCtx, st)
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
	waitInitialConnectSettled(t, hydrateCtx, st2)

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
	waitInitialConnectSettled(t, hydrateCtx, st)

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
	waitInitialConnectSettled(t, hydrateCtx, st)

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

func TestApplyRealtimeStateSkipsRedundantDrainOnInitialConnectAndDuplicateConnected(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	st, _, _, _ := newTargetComputerTestStore(t, srv)
	ctx := context.Background()

	// Seed message, Quick Ask, and emergency handoff while offline so any spurious
	// background drainOutboxes triggered by applyRealtimeState would immediately POST them.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "hold for explicit drain", nil, nil, SendMessageOptions{}); err != nil {
		t.Fatalf("offline enqueue message: %v", err)
	}
	if _, err := st.QueueQuickAsk(ctx, "hold quick ask for recovery", api.QuickAskSourceMobile); err != nil {
		t.Fatalf("offline enqueue quick ask: %v", err)
	}
	if relayed, err := st.QueueEmergencyHandoff(ctx, "hold handoff question", "hold handoff markdown"); err != nil || relayed {
		t.Fatalf("offline enqueue handoff: relayed=%v err=%v", relayed, err)
	}
	st.mu.Lock()
	st.online = true
	gen := st.connGen
	st.streamSeen = false
	st.sseRecoveryDrainGen = 0
	st.sseState = realtime.StateConnecting
	st.phase = PhaseConnected
	st.recheckIdentity = false
	st.mu.Unlock()

	const postEndpoint = "POST /v0/rooms/room_general/messages"
	beforePosts := countEndpointHits(srv, postEndpoint)
	beforeQuickAsks := len(srv.SnapshotQuickAskRequests())

	// 1. Clean initial Connecting -> Connected after ConnectHost already set PhaseConnected and drained:
	//    must NOT spawn a redundant background drainOutboxes.
	st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil)
	waitCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := st.WaitBackgroundDrains(waitCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains initial StateConnected: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - beforePosts; got != 0 {
		t.Fatalf("initial StateConnected spawned redundant message drain: got %d POSTs, want 0", got)
	}
	if got := len(srv.SnapshotQuickAskRequests()) - beforeQuickAsks; got != 0 {
		t.Fatalf("initial StateConnected spawned redundant quick-ask drain: got %d, want 0", got)
	}
	if got := st.Snapshot().PendingHandoffs; got != 1 {
		t.Fatalf("initial StateConnected drained emergency handoff unexpectedly: pending=%d, want 1", got)
	}

	// 2. Duplicate Connected -> Connected: must NOT spawn a redundant drain.
	st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil)
	if err := st.WaitBackgroundDrains(waitCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains duplicate StateConnected: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - beforePosts; got != 0 {
		t.Fatalf("duplicate StateConnected spawned redundant drain: got %d POSTs, want 0", got)
	}
	if got := len(srv.SnapshotQuickAskRequests()) - beforeQuickAsks; got != 0 {
		t.Fatalf("duplicate StateConnected spawned redundant quick-ask drain: got %d, want 0", got)
	}
	if got := st.Snapshot().PendingHandoffs; got != 1 {
		t.Fatalf("duplicate StateConnected drained emergency handoff unexpectedly: pending=%d, want 1", got)
	}

	// 3. Realistic pre-connect Paused -> Connecting -> Connected (matching realtime.StreamManager):
	//    intermediate StateConnecting must NOT lose the recovery edge; message, Quick Ask,
	//    and emergency handoff MUST all auto-drain.
	st.mu.Lock()
	st.streamSeen = false
	st.sseRecoveryDrainGen = 0
	st.sseState = realtime.StateConnecting
	st.phase = PhaseConnected
	st.recheckIdentity = false
	st.mu.Unlock()
	st.applyRealtimeState(ctx, gen, realtime.StatePaused, nil)
	st.applyRealtimeState(ctx, gen, realtime.StateConnecting, nil)
	st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil)
	if err := st.WaitBackgroundDrains(waitCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains paused->connecting->connected recovery: %v", err)
	}
	if got := countEndpointHits(srv, postEndpoint) - beforePosts; got < 1 {
		t.Fatalf("paused->connecting->connected did not drain message outbox: got %d POSTs", got)
	}
	if msgs, mErr := st.cacheStore.ListOutboxByKind(ctx, "message.create"); mErr != nil || len(msgs) != 0 {
		t.Fatalf("expected 0 remaining message outbox rows after paused recovery, got len=%d err=%v", len(msgs), mErr)
	}
	if got := len(srv.SnapshotQuickAskRequests()) - beforeQuickAsks; got != 1 {
		t.Fatalf("paused->connecting->connected did not drain Quick Ask: got %d, want 1", got)
	}
	if got := st.Snapshot().PendingHandoffs; got != 0 {
		t.Fatalf("paused->connecting->connected did not drain emergency handoff: pending=%d, want 0", got)
	}

	// 4. Temporary 503 pre-connect Reconnecting -> Connecting -> Connected MUST also drain all 3 outboxes.
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", "hold for 503 recovery", nil, nil, SendMessageOptions{}); err != nil {
		t.Fatalf("offline enqueue 503 message: %v", err)
	}
	if _, err := st.QueueQuickAsk(ctx, "hold quick ask for 503 recovery", api.QuickAskSourceMobile); err != nil {
		t.Fatalf("offline enqueue 503 quick ask: %v", err)
	}
	if relayed, err := st.QueueEmergencyHandoff(ctx, "hold 503 handoff q", "hold 503 handoff md"); err != nil || relayed {
		t.Fatalf("offline enqueue 503 handoff: relayed=%v err=%v", relayed, err)
	}
	st.mu.Lock()
	st.online = true
	st.streamSeen = false
	st.sseRecoveryDrainGen = 0
	st.sseState = realtime.StateConnecting
	st.phase = PhaseConnected
	st.recheckIdentity = false
	st.mu.Unlock()

	st.applyRealtimeState(ctx, gen, realtime.StateReconnecting, &api.APIError{StatusCode: http.StatusServiceUnavailable, Message: "temporary 503"})
	st.applyRealtimeState(ctx, gen, realtime.StateConnecting, nil)
	st.applyRealtimeState(ctx, gen, realtime.StateConnected, nil)
	if err := st.WaitBackgroundDrains(waitCtx); err != nil {
		t.Fatalf("WaitBackgroundDrains 503 recovery: %v", err)
	}
	if msgs, mErr := st.cacheStore.ListOutboxByKind(ctx, "message.create"); mErr != nil || len(msgs) != 0 {
		t.Fatalf("expected 0 remaining message outbox rows after 503 recovery, got len=%d err=%v", len(msgs), mErr)
	}
	if got := len(srv.SnapshotQuickAskRequests()) - beforeQuickAsks; got != 2 {
		t.Fatalf("503 recovery did not drain Quick Ask: got %d, want 2", got)
	}
	if got := st.Snapshot().PendingHandoffs; got != 0 {
		t.Fatalf("503 recovery did not drain emergency handoff: pending=%d, want 0", got)
	}
}

func TestPauseTargetComputerOutboxNeverResurrectsMarkerOrQuoteAfterConcurrentRetraction(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name              string
		body              string
		wantOutboxCount   int
		wantPausedMarkers int
		wantDraft         string
		wantDropEvent     int
		wantUpdateEvent   int
	}{
		{
			name:              "quote-only-dropped-before-pause",
			body:              "> Alice:\n> Secret build token",
			wantOutboxCount:   0,
			wantPausedMarkers: 0,
			wantDraft:         "",
			wantDropEvent:     1,
			wantUpdateEvent:   0,
		},
		{
			name:              "mixed-quote-scrubbed-before-pause",
			body:              "> Alice:\n> Secret build token\n\nKeep surviving prompt",
			wantOutboxCount:   1,
			wantPausedMarkers: 1,
			wantDraft:         "Keep surviving prompt",
			wantDropEvent:     0,
			wantUpdateEvent:   1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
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
						RawMessage: "Secret build token",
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
			waitInitialConnectSettled(t, hydrateCtx, st)

			quote := InlineQuote{
				MessageID:  "msg_1",
				Text:       "> Alice:\n> Secret build token",
				SourceText: "> Alice:\n> Secret build token",
			}
			st.mu.Lock()
			st.online = false
			st.mu.Unlock()
			if _, err := st.SendMessageWithOptions(ctx, "room_general", tc.body, nil, nil, SendMessageOptions{
				TargetComputerID: onlineID,
				InlineQuotes:     []InlineQuote{quote},
			}); err != nil {
				t.Fatalf("offline enqueue: %v", err)
			}

			// Mark computer offline on server, then fire concurrent retraction right inside
			// GET /local-computers (immediately before pauseTargetComputerOutboxItem runs).
			srv.SetComputerStatus(onlineID, "offline", false)
			var fired atomic.Bool
			var retractEv RetractedMessageEvent
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") && fired.CompareAndSwap(false, true) {
					retractEv = st.applyRetractionsForSession(ctx, st.OutboxSession(), "room_general", []string{quote.MessageID}, false)
				}
				return false
			})

			st.mu.Lock()
			st.online = true
			st.mu.Unlock()
			_, _ = st.DrainMessageOutbox(ctx)

			if !fired.Load() {
				t.Fatal("expected local-computers preflight hook to fire")
			}
			if retractEv.OutboxDroppedCount != tc.wantDropEvent || retractEv.OutboxUpdatedCount != tc.wantUpdateEvent {
				t.Fatalf("unexpected retraction event counts: got drop=%d upd=%d, want drop=%d upd=%d",
					retractEv.OutboxDroppedCount, retractEv.OutboxUpdatedCount, tc.wantDropEvent, tc.wantUpdateEvent)
			}

			remaining, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
			if err != nil {
				t.Fatalf("ListOutboxByKind: %v", err)
			}
			if len(remaining) != tc.wantOutboxCount {
				t.Fatalf("remaining outbox count = %d, want %d", len(remaining), tc.wantOutboxCount)
			}
			if got := st.PausedTargetOutboxCount(); got != tc.wantPausedMarkers {
				t.Fatalf("PausedTargetOutboxCount = %d, want %d", got, tc.wantPausedMarkers)
			}
			if got := st.GetDraft("room_general"); got != tc.wantDraft {
				t.Fatalf("draft = %q, want %q", got, tc.wantDraft)
			}
			for _, item := range remaining {
				if strings.Contains(item.PayloadJSON, "Secret build token") || strings.Contains(item.PayloadJSON, "msg_1") {
					t.Fatalf("paused SQLite outbox payload leaked retracted quote: %s", item.PayloadJSON)
				}
			}
		})
	}
}

type failGetOutboxStateDB struct {
	cache.DB
	failAll         atomic.Bool
	failOnCall      atomic.Int32
	calls           atomic.Int32
	getErr          error
	onFail          func()
	overridePayload atomic.Pointer[string]
}

func (f *failGetOutboxStateDB) Query(ctx context.Context, sql string, args ...any) (cache.Rows, error) {
	if strings.Contains(sql, "FROM outbox_queue WHERE id = ?") {
		n := f.calls.Add(1)
		target := f.failOnCall.Load()
		if f.failAll.Load() || (target > 0 && n == target) {
			if f.onFail != nil {
				f.onFail()
			}
			return cache.Rows{}, f.getErr
		}
		if ov := f.overridePayload.Load(); ov != nil {
			rows, err := f.DB.Query(ctx, sql, args...)
			if err != nil || len(rows.Values) == 0 || len(rows.Values[0]) < 5 {
				return rows, err
			}
			cloned := append([][]any(nil), rows.Values...)
			row0 := append([]any(nil), cloned[0]...)
			row0[4] = *ov
			cloned[0] = row0
			rows.Values = cloned
			return rows, nil
		}
	}
	return f.DB.Query(ctx, sql, args...)
}

func TestTargetComputerPreflightAlreadyPausedOutboxFailsClosedOnGetOutboxItemErrorAfterRetraction(t *testing.T) {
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
				RawMessage: "Already paused quoted text",
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	var wrappedDB atomic.Pointer[failGetOutboxStateDB]
	baseOpener := cache.NewFastTestOpener()
	opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		db, err := baseOpener(oCtx, path, busyTimeout)
		if err != nil {
			return nil, err
		}
		w := &failGetOutboxStateDB{DB: db, getErr: context.Canceled}
		wrappedDB.Store(w)
		return w, nil
	}

	dir := t.TempDir()
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
	t.Cleanup(st.Close)
	ctx := context.Background()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, hydrateCtx, st)

	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> Already paused quoted text",
		SourceText: "> Alice:\n> Already paused quoted text",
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

	// Pause the outbox row so TargetRevalidationCode is persisted in SQLite.
	srv.SetComputerStatus(onlineID, "offline", false)
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	if sent, drainErr := st.DrainMessageOutbox(ctx); sent != 0 || !api.IsTargetComputerError(drainErr) {
		t.Fatalf("expected initial target pause, got sent=%d err=%v", sent, drainErr)
	}
	pausedItems, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(pausedItems) != 1 {
		t.Fatalf("expected 1 paused outbox item, got len=%d err=%v", len(pausedItems), err)
	}
	pausedItem := pausedItems[0]
	var pausedPl messageOutboxPayload
	if err := json.Unmarshal([]byte(pausedItem.PayloadJSON), &pausedPl); err != nil {
		t.Fatalf("unmarshal paused payload: %v", err)
	}

	// Retract msg_1 so scrubOutboxRowsUnderCacheMu deletes the SQLite row and clears pausedTargetOutbox.
	ev := st.applyRetractionsForSession(ctx, st.OutboxSession(), "room_general", []string{quote.MessageID}, false)
	if ev.OutboxDroppedCount != 1 {
		t.Fatalf("expected OutboxDroppedCount=1, got %+v", ev)
	}
	if st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("expected 0 paused markers after retraction scrub, got %d", st.PausedTargetOutboxCount())
	}

	// Now simulate the concurrent DrainMessageOutbox preflight seeing the stale already-paused
	// payload while GetOutboxItem fails (e.g., canceled context): must NOT republish any marker.
	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected CacheOpener to wrap cache DB")
	}
	dbWrapper.failAll.Store(true)
	var firstTargetErr error
	skipErr := st.preflightOutboxTargetComputer(ctx, st.OutboxSession(), pausedItem, "room_general", &pausedPl, &firstTargetErr)
	if !errors.Is(skipErr, cache.ErrStopOutboxDrain) || !errors.Is(firstTargetErr, context.Canceled) {
		t.Fatalf("expected ErrStopOutboxDrain + context.Canceled on GetOutboxItem error, got skipErr=%v firstTargetErr=%v", skipErr, firstTargetErr)
	}
	if st.HasPausedTargetOutboxItem(pausedItem.ID) || st.PausedTargetOutboxCount() != 0 {
		t.Fatalf("republished stale pausedTargetOutbox marker on failed GetOutboxItem (has=%v count=%d)",
			st.HasPausedTargetOutboxItem(pausedItem.ID), st.PausedTargetOutboxCount())
	}
	dbWrapper.failAll.Store(false)
	afterItems, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(afterItems) != 0 {
		t.Fatalf("expected 0 live SQLite outbox rows, got len=%d err=%v", len(afterItems), err)
	}
}

func TestPauseTargetComputerOutboxFailsClosedOnGetOutboxItemErrorAfter512Tombstones(t *testing.T) {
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
				RawMessage: "Secret build token",
			})
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	injectedReadErr := errors.New("sqlite get outbox read failed")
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
	ctx := context.Background()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	waitInitialConnectSettled(t, hydrateCtx, st)

	quote := InlineQuote{
		MessageID:  "msg_1",
		Text:       "> Alice:\n> Secret build token",
		SourceText: "> Alice:\n> Secret build token",
	}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", quote.Text+"\n\nKeep surviving prompt", nil, nil, SendMessageOptions{
		TargetComputerID: onlineID,
		InlineQuotes:     []InlineQuote{quote},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}

	dbWrapper := wrappedDB.Load()
	if dbWrapper == nil {
		t.Fatal("expected CacheOpener to wrap cache DB")
	}

	// Mark computer offline, then right before pauseTargetComputerOutboxItem runs:
	// 1. Retract msg_1 (scrubs SQLite outbox row to "Keep surviving prompt"),
	// 2. Evict msg_1 from the 512-entry bounded in-memory tombstone map,
	// 3. Inject a GetOutboxItem read error so persistPausedOutboxUnderCacheMu must fail closed.
	srv.SetComputerStatus(onlineID, "offline", false)
	var fired atomic.Bool
	var retractEv RetractedMessageEvent
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") && fired.CompareAndSwap(false, true) {
			retractEv = st.applyRetractionsForSession(ctx, st.OutboxSession(), "room_general", []string{quote.MessageID}, false)
			st.mu.Lock()
			for i := 0; i < maxRetractedPerRoom; i++ {
				st.recordRetractedIDLocked("room_general", fmt.Sprintf("msg_evict_%d", i))
			}
			st.mu.Unlock()
			dbWrapper.failAll.Store(true)
		}
		return false
	})

	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	sent, drainErr := st.DrainMessageOutbox(ctx)
	if !fired.Load() {
		t.Fatal("expected local-computers preflight hook to fire")
	}
	if retractEv.OutboxUpdatedCount != 1 {
		t.Fatalf("expected retraction to scrub mixed outbox row (OutboxUpdatedCount=1), got %+v", retractEv)
	}
	if sent != 0 || !errors.Is(drainErr, injectedReadErr) {
		t.Fatalf("expected sent=0 and injectedReadErr from fail-closed pause reread, got sent=%d err=%v", sent, drainErr)
	}
	if got := st.PausedTargetOutboxCount(); got != 0 {
		t.Fatalf("failed GetOutboxItem reread must not record pausedTargetOutbox marker, got count=%d", got)
	}
	if got := st.GetDraft("room_general"); got != "" {
		t.Fatalf("failed GetOutboxItem reread must not restore unverified draft text, got %q", got)
	}

	dbWrapper.failAll.Store(false)
	remaining, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
	if err != nil || len(remaining) != 1 {
		t.Fatalf("expected 1 scrubbed outbox row preserved, got len=%d err=%v", len(remaining), err)
	}
	if strings.Contains(remaining[0].PayloadJSON, "Secret build token") || strings.Contains(remaining[0].PayloadJSON, "msg_1") {
		t.Fatalf("failed GetOutboxItem reread overwrote scrubbed SQLite payload with withdrawn quote: %s", remaining[0].PayloadJSON)
	}
	if !strings.Contains(remaining[0].PayloadJSON, "Keep surviving prompt") {
		t.Fatalf("expected surviving prompt preserved in SQLite outbox row, got: %s", remaining[0].PayloadJSON)
	}
}

func TestTargetComputerPreflightAndPauseFailClosedOnEmptyPayloadJSON(t *testing.T) {
	t.Parallel()
	for _, emptyPayload := range []string{"", "   "} {
		label := "empty"
		if emptyPayload != "" {
			label = "whitespace"
		}
		t.Run(label, func(t *testing.T) {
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
						RawMessage: "Secret build token",
					})
					return
				}
				rp.ServeHTTP(w, r)
			}))
			t.Cleanup(proxy.Close)

			var wrappedDB atomic.Pointer[failGetOutboxStateDB]
			baseOpener := cache.NewFastTestOpener()
			opener := func(oCtx context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
				db, err := baseOpener(oCtx, path, busyTimeout)
				if err != nil {
					return nil, err
				}
				w := &failGetOutboxStateDB{DB: db}
				wrappedDB.Store(w)
				return w, nil
			}

			dir := t.TempDir()
			cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dir, CacheOpener: opener})
			t.Cleanup(st.Close)
			ctx := context.Background()
			if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			hydrateCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			defer cancel()
			waitInitialConnectSettled(t, hydrateCtx, st)

			quote := InlineQuote{
				MessageID:  "msg_1",
				Text:       "> Alice:\n> Secret build token",
				SourceText: "> Alice:\n> Secret build token",
			}
			st.mu.Lock()
			st.online = false
			st.mu.Unlock()
			if _, err := st.SendMessageWithOptions(ctx, "room_general", quote.Text+"\n\nKeep surviving prompt", nil, nil, SendMessageOptions{
				TargetComputerID: onlineID,
				InlineQuotes:     []InlineQuote{quote},
			}); err != nil {
				t.Fatalf("offline enqueue: %v", err)
			}

			items, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
			if err != nil || len(items) != 1 {
				t.Fatalf("expected 1 outbox item, got len=%d err=%v", len(items), err)
			}
			rowItem := items[0]
			var preflightPl messageOutboxPayload
			if err := json.Unmarshal([]byte(rowItem.PayloadJSON), &preflightPl); err != nil {
				t.Fatalf("unmarshal payload: %v", err)
			}
			preflightPl.TargetRevalidationCode = api.ErrCodeTargetComputerOffline

			dbWrapper := wrappedDB.Load()
			if dbWrapper == nil {
				t.Fatal("expected CacheOpener to wrap cache DB")
			}
			ov := emptyPayload

			// 1. Already-paused preflight branch: empty/whitespace live PayloadJSON must fail closed
			//    with 0 republished pausedTargetOutbox markers.
			dbWrapper.overridePayload.Store(&ov)
			var preflightErr error
			skipErr := st.preflightOutboxTargetComputer(ctx, st.OutboxSession(), rowItem, "room_general", &preflightPl, &preflightErr)
			if !errors.Is(skipErr, cache.ErrStopOutboxDrain) || preflightErr == nil {
				t.Fatalf("preflight empty payload: expected ErrStopOutboxDrain + JSON error, got skipErr=%v preflightErr=%v", skipErr, preflightErr)
			}
			if st.HasPausedTargetOutboxItem(rowItem.ID) || st.PausedTargetOutboxCount() != 0 {
				t.Fatalf("preflight empty payload republished pausedTargetOutbox marker (has=%v count=%d)",
					st.HasPausedTargetOutboxItem(rowItem.ID), st.PausedTargetOutboxCount())
			}
			dbWrapper.overridePayload.Store(nil)

			// 2. persistPausedOutboxUnderCacheMu via DrainMessageOutbox after retraction + 512 tombstones:
			//    empty/whitespace live PayloadJSON must fail closed with 0 SQLite overwrite and 0 draft restore.
			srv.SetComputerStatus(onlineID, "offline", false)
			var fired atomic.Bool
			srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
				if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/local-computers") && fired.CompareAndSwap(false, true) {
					_ = st.applyRetractionsForSession(ctx, st.OutboxSession(), "room_general", []string{quote.MessageID}, false)
					st.mu.Lock()
					for i := 0; i < maxRetractedPerRoom; i++ {
						st.recordRetractedIDLocked("room_general", fmt.Sprintf("msg_evict_%d", i))
					}
					st.mu.Unlock()
					dbWrapper.overridePayload.Store(&ov)
				}
				return false
			})

			st.mu.Lock()
			st.online = true
			st.mu.Unlock()
			sent, drainErr := st.DrainMessageOutbox(ctx)
			dbWrapper.overridePayload.Store(nil)
			if !fired.Load() {
				t.Fatal("expected local-computers preflight hook to fire")
			}
			if sent != 0 || drainErr == nil {
				t.Fatalf("pause empty payload: expected sent=0 and JSON decode error, got sent=%d err=%v", sent, drainErr)
			}
			if got := st.PausedTargetOutboxCount(); got != 0 {
				t.Fatalf("pause empty payload recorded pausedTargetOutbox marker: count=%d", got)
			}
			if got := st.GetDraft("room_general"); got != "" {
				t.Fatalf("pause empty payload restored unverified draft: %q", got)
			}
			remaining, err := st.cacheStore.ListOutboxByKind(ctx, "message.create")
			if err != nil || len(remaining) != 1 {
				t.Fatalf("expected 1 scrubbed SQLite outbox row preserved, got len=%d err=%v", len(remaining), err)
			}
			if strings.Contains(remaining[0].PayloadJSON, "Secret build token") || strings.Contains(remaining[0].PayloadJSON, "msg_1") {
				t.Fatalf("pause empty payload overwrote scrubbed SQLite row with withdrawn quote: %s", remaining[0].PayloadJSON)
			}
			if !strings.Contains(remaining[0].PayloadJSON, "Keep surviving prompt") {
				t.Fatalf("expected surviving prompt preserved in SQLite outbox row, got: %s", remaining[0].PayloadJSON)
			}
		})
	}
}

func TestApplyRealtimeState503Then401ExpiryClearsRecoveryDrainGen(t *testing.T) {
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

	var eventAttempt atomic.Int32
	saw503 := make(chan struct{})
	allow401 := make(chan struct{})
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/v0/events" {
			switch eventAttempt.Add(1) {
			case 1:
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"temporary_unavailable"}`))
				close(saw503)
				return
			default:
				select {
				case <-allow401:
				case <-r.Context().Done():
					return
				}
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"session_expired"}`))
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

	ctx := context.Background()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}

	select {
	case <-saw503:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial /v0/events 503")
	}

	// Wait for stream.go to process the 503 and latch sseRecoveryDrainGen == connGen+1.
	latchDeadline := time.Now().Add(5 * time.Second)
	latched := false
	for time.Now().Before(latchDeadline) {
		st.mu.RLock()
		latched = st.sseRecoveryDrainGen == st.connGen+1
		st.mu.RUnlock()
		if latched {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	if !latched {
		st.mu.RLock()
		gotGen, connGen := st.sseRecoveryDrainGen, st.connGen
		st.mu.RUnlock()
		t.Fatalf("expected 503 to latch sseRecoveryDrainGen=%d, got %d", connGen+1, gotGen)
	}

	// Release the subsequent 401 so real OnSessionExpired expires the workspace and clears sseRecoveryDrainGen.
	close(allow401)
	expireDeadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(expireDeadline) {
		snap := st.Snapshot()
		if snap.Phase == PhaseExpired && snap.SSEState == realtime.StateExpired {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	snap := st.Snapshot()
	if snap.Phase != PhaseExpired || snap.SSEState != realtime.StateExpired {
		t.Fatalf("expected expired state after 503->401, got phase=%s sse=%s", snap.Phase, snap.SSEState)
	}
	st.mu.RLock()
	gotDrainGen := st.sseRecoveryDrainGen
	st.mu.RUnlock()
	if gotDrainGen != 0 {
		t.Fatalf("expected sseRecoveryDrainGen=0 after 503->401 expiry, got %d", gotDrainGen)
	}
}
