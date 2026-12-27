package state

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"pgregory.net/rapid"
)

// Covers commits: 90caac2ec, 9415dfff2, 1676f4588, fd6f95525, 9651eb630, 968ac40ea, b43871516
// Bug classes:
// - mobile-quickask-outbox-http-classification-and-mem-cap (90caac2ec)
// - mobile-edge-handoff-mem-outbox-bound (90caac2ec)
// - store-realtime-state-notify-deduplication (9415dfff2)
// - needs-you-inbox-partition-and-routine-dedup (1676f4588)
// - pairing-pin-normalization-and-validation (fd6f95525)
// - room-draft-seq-monotonicity-and-non-clobber (9651eb630)
// - store-session-preference-override-isolation (968ac40ea)
// - store-connect-generation-and-coalesced-refresh (b43871516)

func newTestStore(onNotify func()) (*AppStore, *config.Store) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	s := NewAppStore(Options{
		ConfigStore: cfg,
		OnNotify:    onNotify,
	})
	return s, cfg
}

// --- 90caac2ec: Quick-Ask outbox HTTP classification & in-memory cap + drain ---

func TestProperty_QuickAskOutboxHTTPClassificationAndMemCap_90caac2ec(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		// 1. classifyOutboxSendError HTTP status classification.
		if classifyOutboxSendError(nil) != nil {
			t.Fatalf("classifyOutboxSendError(nil) != nil")
		}
		code := rapid.IntRange(100, 599).Draw(t, "status_code")
		apiErr := &api.APIError{StatusCode: code, Code: "ERR", Message: "msg"}
		wrapped := classifyOutboxSendError(apiErr)
		wantPermanent := code >= 400 && code < 500 && code != http.StatusRequestTimeout && code != http.StatusTooManyRequests
		gotPermanent := errors.Is(wrapped, cache.ErrPermanentOutboxFailure)
		if gotPermanent != wantPermanent {
			t.Fatalf("status=%d: permanent=%v, want %v", code, gotPermanent, wantPermanent)
		}
		nonAPI := errors.New("network reset")
		if errors.Is(classifyOutboxSendError(nonAPI), cache.ErrPermanentOutboxFailure) {
			t.Fatalf("non-APIError must remain retryable")
		}

		// 2. Unbounded QueueQuickAsk calls without SQLite cache stay capped at maxMemOutboxItems,
		// retaining the newest entries.
		store, _ := newTestStore(nil)
		defer store.Close()
		store.mu.Lock()
		store.tenantID = "ten_1"
		store.online = false
		store.mu.Unlock()

		enqueueN := rapid.IntRange(1, maxMemOutboxItems+25).Draw(t, "enqueue_n")
		for i := 0; i < enqueueN; i++ {
			_, err := store.QueueQuickAsk(context.Background(), fmt.Sprintf("ask_%d", i), "manual")
			if err != nil {
				t.Fatalf("QueueQuickAsk(%d): %v", i, err)
			}
			store.mu.RLock()
			curLen := len(store.memQuickAsks)
			store.mu.RUnlock()
			if curLen > maxMemOutboxItems {
				t.Fatalf("memQuickAsks length %d exceeded %d", curLen, maxMemOutboxItems)
			}
		}
		store.mu.RLock()
		retained := append([]quickAskMemJob(nil), store.memQuickAsks...)
		store.mu.RUnlock()
		wantLen := enqueueN
		if wantLen > maxMemOutboxItems {
			wantLen = maxMemOutboxItems
		}
		if len(retained) != wantLen {
			t.Fatalf("retained len=%d, want %d", len(retained), wantLen)
		}
		startIdx := enqueueN - wantLen
		for idx, job := range retained {
			wantUtt := fmt.Sprintf("ask_%d", startIdx+idx)
			if job.Payload.Utterance != wantUtt {
				t.Fatalf("retained[%d].Utterance = %q, want %q", idx, job.Payload.Utterance, wantUtt)
			}
		}

		// 3. DrainQuickAskOutbox evicts permanent 4xx and MaxOutboxAttempts poison pills while delivering valid items.
		nItems := rapid.IntRange(2, 8).Draw(t, "drain_items")
		// Modes: 0=ok, 1=permanent 400, 2=transient 503
		modes := rapid.SliceOfN(rapid.IntRange(0, 2), nItems, nItems).Draw(t, "item_modes")

		var deliveredMu sync.Mutex
		delivered := map[string]bool{}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req api.TenantQuickAskRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			var mode int
			if _, err := fmt.Sscanf(req.Utterance, "m%d_", &mode); err != nil {
				mode = 0
			}
			w.Header().Set("Content-Type", "application/json")
			switch mode {
			case 1:
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"code":"BAD_REQUEST","message":"invalid"}}`))
			case 2:
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAVAILABLE","message":"retry"}}`))
			default:
				deliveredMu.Lock()
				delivered[req.Utterance] = true
				deliveredMu.Unlock()
				_ = json.NewEncoder(w).Encode(api.TenantQuickAskResponse{RunID: "run_1"})
			}
		}))
		defer srv.Close()

		cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = cl.Close() }()

		dStore, _ := newTestStore(nil)
		defer dStore.Close()
		dStore.mu.Lock()
		dStore.tenantID = "ten_1"
		dStore.online = true
		dStore.client = cl
		for i, m := range modes {
			dStore.memQuickAsks = append(dStore.memQuickAsks, quickAskMemJob{
				IdempotencyKey: fmt.Sprintf("qk_%d", i),
				Payload: quickAskOutboxPayload{
					TenantID:  "ten_1",
					Utterance: fmt.Sprintf("m%d_item_%d", m, i),
					Source:    "manual",
				},
			})
		}
		dStore.mu.Unlock()

		// Enough drain passes for every transient poison pill to hit MaxOutboxAttempts and be evicted.
		for pass := 0; pass < nItems*cache.MaxOutboxAttempts+1; pass++ {
			_, _ = dStore.DrainQuickAskOutbox(context.Background())
			dStore.mu.RLock()
			rem := len(dStore.memQuickAsks)
			dStore.mu.RUnlock()
			if rem == 0 {
				break
			}
		}

		dStore.mu.RLock()
		rem := len(dStore.memQuickAsks)
		dStore.mu.RUnlock()
		if rem != 0 {
			t.Fatalf("expected memQuickAsks fully drained/evicted, %d left", rem)
		}
		deliveredMu.Lock()
		for i, m := range modes {
			utt := fmt.Sprintf("m%d_item_%d", m, i)
			if m == 0 && !delivered[utt] {
				deliveredMu.Unlock()
				t.Fatalf("valid quick-ask item %q was blocked and not delivered", utt)
			}
		}
		deliveredMu.Unlock()
	})
}

// --- 90caac2ec: Emergency handoff in-memory outbox bound & poison-pill eviction ---

func TestProperty_EdgeHandoffMemOutboxBoundAndDrain_90caac2ec(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		store, _ := newTestStore(nil)
		defer store.Close()
		store.mu.Lock()
		store.tenantID = "ten_1"
		store.online = false
		store.mu.Unlock()

		enqueueN := rapid.IntRange(1, maxMemOutboxItems+25).Draw(t, "enqueue_n")
		for i := 0; i < enqueueN; i++ {
			_, err := store.QueueEmergencyHandoff(context.Background(), fmt.Sprintf("q_%d", i), fmt.Sprintf("md_%d", i))
			if err != nil {
				t.Fatalf("QueueEmergencyHandoff(%d): %v", i, err)
			}
			store.mu.RLock()
			curLen := len(store.memHandoffs)
			store.mu.RUnlock()
			if curLen > maxMemOutboxItems {
				t.Fatalf("memHandoffs length %d exceeded %d", curLen, maxMemOutboxItems)
			}
		}
		store.mu.RLock()
		retained := append([]edgeHandoffJob(nil), store.memHandoffs...)
		store.mu.RUnlock()
		wantLen := enqueueN
		if wantLen > maxMemOutboxItems {
			wantLen = maxMemOutboxItems
		}
		if len(retained) != wantLen {
			t.Fatalf("retained len=%d, want %d", len(retained), wantLen)
		}
		startIdx := enqueueN - wantLen
		for idx, job := range retained {
			wantMD := fmt.Sprintf("md_%d", startIdx+idx)
			if job.Payload.Markdown != wantMD {
				t.Fatalf("retained[%d].Markdown = %q, want %q", idx, job.Payload.Markdown, wantMD)
			}
		}

		// Poison-pill eviction during DrainEdgeHandoffOutbox.
		nItems := rapid.IntRange(2, 7).Draw(t, "drain_items")
		modes := rapid.SliceOfN(rapid.IntRange(0, 2), nItems, nItems).Draw(t, "item_modes")

		var deliveredMu sync.Mutex
		delivered := map[string]bool{}
		roomID := "room_am_1"
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if strings.Contains(r.URL.Path, "/another-me") {
				_ = json.NewEncoder(w).Encode(api.AnotherMeSummary{RoomID: &roomID})
				return
			}
			var req api.CreateMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			var mode int
			if _, err := fmt.Sscanf(req.RawMessage, "m%d_", &mode); err != nil {
				mode = 0
			}
			switch mode {
			case 1:
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"error":{"code":"INVALID","message":"bad payload"}}`))
			case 2:
				w.WriteHeader(http.StatusBadGateway)
				_, _ = w.Write([]byte(`{"error":{"code":"BAD_GATEWAY","message":"retry"}}`))
			default:
				deliveredMu.Lock()
				delivered[req.RawMessage] = true
				deliveredMu.Unlock()
				_ = json.NewEncoder(w).Encode(api.Message{ID: "msg_" + req.RawMessage, RoomID: roomID, RawMessage: req.RawMessage})
			}
		}))
		defer srv.Close()

		cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = cl.Close() }()

		dStore, _ := newTestStore(nil)
		defer dStore.Close()
		dStore.mu.Lock()
		dStore.tenantID = "ten_1"
		dStore.online = true
		dStore.client = cl
		for i, m := range modes {
			dStore.memHandoffs = append(dStore.memHandoffs, edgeHandoffJob{
				IdempotencyKey: fmt.Sprintf("eh_%d", i),
				Payload: edgeHandoffPayload{
					TenantID: "ten_1",
					Question: "q",
					Markdown: fmt.Sprintf("m%d_md_%d", m, i),
				},
			})
		}
		dStore.mu.Unlock()

		for pass := 0; pass < nItems*cache.MaxOutboxAttempts+1; pass++ {
			_, _ = dStore.DrainEdgeHandoffOutbox(context.Background())
			dStore.mu.RLock()
			rem := len(dStore.memHandoffs)
			dStore.mu.RUnlock()
			if rem == 0 {
				break
			}
		}

		dStore.mu.RLock()
		rem := len(dStore.memHandoffs)
		dStore.mu.RUnlock()
		if rem != 0 {
			t.Fatalf("expected memHandoffs fully drained/evicted, %d left", rem)
		}
		deliveredMu.Lock()
		for i, m := range modes {
			md := fmt.Sprintf("m%d_md_%d", m, i)
			if m == 0 && !delivered[md] {
				deliveredMu.Unlock()
				t.Fatalf("valid edge handoff %q was blocked and not delivered", md)
			}
		}
		deliveredMu.Unlock()
	})
}

// --- 9415dfff2: applyRealtimeState notify deduplication ---

func TestProperty_StoreRealtimeStateNotifyDeduplication_9415dfff2(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		var notifyCount atomic.Int32
		store, _ := newTestStore(func() {
			notifyCount.Add(1)
		})
		defer store.Close()

		// Set an active connGen and dummy identity so StateConnected doesn't trigger
		// background RefreshActiveHost notifications from outside applyRealtimeState.
		const activeGen uint64 = 7
		store.mu.Lock()
		store.connGen = activeGen
		store.identity = &api.CurrentIdentity{Account: api.Account{ID: "acct_1"}}
		store.mu.Unlock()

		states := []realtime.StreamState{
			realtime.StateDisconnected,
			realtime.StateConnecting,
			realtime.StateConnected,
			realtime.StateReconnecting,
			realtime.StateExpired,
		}
		errs := []error{
			nil,
			errors.New("eof"),
			errors.New("timeout"),
		}

		steps := rapid.IntRange(5, 60).Draw(t, "steps")
		for i := 0; i < steps; i++ {
			stale := rapid.Bool().Draw(t, fmt.Sprintf("stale_%d", i))
			st := rapid.SampledFrom(states).Draw(t, fmt.Sprintf("state_%d", i))
			errChoice := rapid.SampledFrom(errs).Draw(t, fmt.Sprintf("err_%d", i))

			gen := activeGen
			if stale {
				gen = activeGen - 1
			}

			store.mu.RLock()
			beforeSSE := store.sseState
			beforePhase := store.phase
			beforeOffline := store.offlineViewingCache
			beforeErr := store.transientError
			store.mu.RUnlock()

			beforeNotify := notifyCount.Load()
			changed := store.applyRealtimeState(context.Background(), gen, st, errChoice)
			afterNotify := notifyCount.Load()

			store.mu.RLock()
			afterSSE := store.sseState
			afterPhase := store.phase
			afterOffline := store.offlineViewingCache
			afterErr := store.transientError
			store.mu.RUnlock()

			if stale {
				if changed {
					t.Fatalf("stale gen=%d returned changed=true", gen)
				}
				if afterNotify != beforeNotify {
					t.Fatalf("stale gen=%d emitted %d notifications", gen, afterNotify-beforeNotify)
				}
				continue
			}

			actuallyChanged := afterSSE != beforeSSE ||
				afterPhase != beforePhase ||
				afterOffline != beforeOffline ||
				afterErr != beforeErr
			if changed != actuallyChanged {
				t.Fatalf("step %d: applyRealtimeState returned %v, state diff=%v", i, changed, actuallyChanged)
			}
			wantDelta := int32(0)
			if actuallyChanged {
				wantDelta = 1
			}
			if gotDelta := afterNotify - beforeNotify; gotDelta != wantDelta {
				t.Fatalf("step %d: notify delta=%d, want %d (changed=%v)", i, gotDelta, wantDelta, actuallyChanged)
			}
		}
	})
}

// --- 1676f4588: Needs You inbox partitioning & cross-room routine deduplication ---

func TestProperty_NeedsYouInboxPartitionAndRoutineDedup_1676f4588(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		// 1. Decision partitioning: active & snoozed disjoint, only valid pending cards kept.
		nDec := rapid.IntRange(0, 20).Draw(t, "n_dec")
		decItems := make([]api.NeedsYouInboxDecisionItem, nDec)
		wantActiveDec := 0
		wantSnoozedDec := 0
		for i := 0; i < nDec; i++ {
			decID := fmt.Sprintf("dec_%d", i)
			snoozed := rapid.Bool().Draw(t, fmt.Sprintf("dec_snz_%d", i))
			kind := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("dec_kind_%d", i))
			var rawCard json.RawMessage
			switch kind {
			case 0: // valid pending card
				b, _ := json.Marshal(api.DecisionRequestedMessageCard{DecisionID: decID, Status: "pending"})
				rawCard = b
				if snoozed {
					wantSnoozedDec++
				} else {
					wantActiveDec++
				}
			case 1: // card without DecisionID falls back to item.DecisionID
				b, _ := json.Marshal(api.DecisionRequestedMessageCard{Status: "waiting"})
				rawCard = b
				if snoozed {
					wantSnoozedDec++
				} else {
					wantActiveDec++
				}
			case 2: // resolved card -> dropped
				b, _ := json.Marshal(api.DecisionRequestedMessageCard{DecisionID: decID, Status: "approved"})
				rawCard = b
			case 3: // invalid JSON -> dropped
				rawCard = json.RawMessage(`{invalid`)
			case 4: // empty card -> dropped
				rawCard = nil
			}
			decItems[i] = api.NeedsYouInboxDecisionItem{
				DecisionID: decID,
				MessageID:  fmt.Sprintf("msg_%d", i),
				RoomID:     fmt.Sprintf("room_%d", i%3),
				CreatedAt:  time.Now().Add(-time.Duration(i) * time.Minute),
				Snoozed:    snoozed,
				Card:       rawCard,
			}
		}
		actDec, snzDec := partitionNeedsYouDecisions(decItems)
		if len(actDec) != wantActiveDec || len(snzDec) != wantSnoozedDec {
			t.Fatalf("decisions partition got active=%d snoozed=%d, want active=%d snoozed=%d",
				len(actDec), len(snzDec), wantActiveDec, wantSnoozedDec)
		}
		actDecIDs := map[string]bool{}
		for _, a := range actDec {
			if a.Snoozed || !IsDecisionPending(a.Card.Status) {
				t.Fatalf("invalid active decision item: %+v", a)
			}
			actDecIDs[a.Card.DecisionID] = true
		}
		for _, s := range snzDec {
			if !s.Snoozed || actDecIDs[s.Card.DecisionID] {
				t.Fatalf("snoozed decision overlapped active or had Snoozed=false: %+v", s)
			}
		}

		// 2. Work items and terminals partitioning: strictly disjoint and lossless.
		nWI := rapid.IntRange(0, 15).Draw(t, "n_wi")
		wiItems := make([]api.NeedsYouInboxWorkItemEntry, nWI)
		for i := 0; i < nWI; i++ {
			wiItems[i] = api.NeedsYouInboxWorkItemEntry{
				WorkItem: api.WorkItem{ID: fmt.Sprintf("wi_%d", i)},
				Snoozed:  rapid.Bool().Draw(t, fmt.Sprintf("wi_snz_%d", i)),
			}
		}
		actWI, snzWI := partitionNeedsYouWorkItems(wiItems)
		if len(actWI)+len(snzWI) != len(wiItems) {
			t.Fatalf("work item partition lost items: %d + %d != %d", len(actWI), len(snzWI), len(wiItems))
		}
		for _, w := range actWI {
			if w.Snoozed {
				t.Fatalf("snoozed work item in active partition")
			}
		}
		for _, w := range snzWI {
			if !w.Snoozed {
				t.Fatalf("active work item in snoozed partition")
			}
		}

		nTerm := rapid.IntRange(0, 15).Draw(t, "n_term")
		termItems := make([]api.NeedsYouInboxHerdrTerminalItem, nTerm)
		for i := 0; i < nTerm; i++ {
			termItems[i] = api.NeedsYouInboxHerdrTerminalItem{
				ID:      fmt.Sprintf("term_%d", i),
				Snoozed: rapid.Bool().Draw(t, fmt.Sprintf("term_snz_%d", i)),
			}
		}
		actTerm, snzTerm := partitionNeedsYouTerminals(termItems)
		if len(actTerm)+len(snzTerm) != len(termItems) {
			t.Fatalf("terminal partition lost items: %d + %d != %d", len(actTerm), len(snzTerm), len(termItems))
		}
		for _, tm := range actTerm {
			if tm.Snoozed {
				t.Fatalf("snoozed terminal in active partition")
			}
		}
		for _, tm := range snzTerm {
			if !tm.Snoozed {
				t.Fatalf("active terminal in snoozed partition")
			}
		}

		// 3. rebuildPendingDecisionsLocked: snoozed and resolved IDs never leak into pendingDecisions,
		// and duplicate IDs across roomMessages and needsYouDecisions appear at most once.
		store, _ := newTestStore(nil)
		defer store.Close()
		store.mu.Lock()
		store.needsYouAvailable = true
		store.needsYouDecisions = actDec
		store.snoozedDecisions = snzDec
		// Inject overlapping room messages (including resolved versions of some active IDs and copies of snoozed IDs).
		resolvedIDs := map[string]bool{}
		var msgs []api.Message
		for i, item := range actDec {
			if i%2 == 0 {
				// Resolved in room messages -> must suppress needsYouDecisions entry.
				c := item.Card
				c.Status = "approved"
				resolvedIDs[c.DecisionID] = true
				msgs = append(msgs, api.Message{ID: "rm_res_" + c.DecisionID, Card: &c, CreatedAt: item.CreatedAt})
			} else {
				// Duplicate pending card in room messages -> must appear once.
				c := item.Card
				msgs = append(msgs, api.Message{ID: "rm_dup_" + c.DecisionID, Card: &c, CreatedAt: item.CreatedAt})
			}
		}
		for _, item := range snzDec {
			// Snoozed decision also present in roomMessages -> must NOT leak into pendingDecisions.
			c := item.Card
			msgs = append(msgs, api.Message{ID: "rm_snz_" + c.DecisionID, Card: &c, CreatedAt: item.CreatedAt})
		}
		store.roomMessages["room_0"] = msgs
		store.rebuildPendingDecisionsLocked()
		pending := append([]PendingDecisionItem(nil), store.pendingDecisions...)
		store.mu.Unlock()

		snoozedSet := map[string]bool{}
		for _, s := range snzDec {
			snoozedSet[s.Card.DecisionID] = true
		}
		seenPending := map[string]bool{}
		for _, p := range pending {
			id := p.Card.DecisionID
			if seenPending[id] {
				t.Fatalf("duplicate decision %q in pendingDecisions", id)
			}
			seenPending[id] = true
			if snoozedSet[id] {
				t.Fatalf("snoozed decision %q leaked into pendingDecisions", id)
			}
			if resolvedIDs[id] {
				t.Fatalf("resolved decision %q leaked into pendingDecisions", id)
			}
		}

		// 4. fetchAllRoomRoutines deduplicates across rooms and sorts by UpdatedAt desc, ID asc.
		nRooms := rapid.IntRange(1, 5).Draw(t, "n_rooms")
		baseTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
		roomRoutines := make(map[string][]api.Routine, nRooms)
		rooms := make([]api.RoomListItem, nRooms)
		expectedIDs := map[string]bool{}
		for r := 0; r < nRooms; r++ {
			rid := fmt.Sprintf("room_%d", r)
			rooms[r] = api.RoomListItem{ID: rid, Name: rid}
			count := rapid.IntRange(0, 5).Draw(t, fmt.Sprintf("rt_cnt_%d", r))
			for j := 0; j < count; j++ {
				rtNum := rapid.IntRange(0, 6).Draw(t, fmt.Sprintf("rt_id_%d_%d", r, j))
				rtID := fmt.Sprintf("rt_%d", rtNum)
				tsOffset := rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("rt_ts_%d_%d", r, j))
				roomRoutines[rid] = append(roomRoutines[rid], api.Routine{
					ID:        rtID,
					Name:      "Routine " + rtID,
					UpdatedAt: baseTime.Add(time.Duration(tsOffset) * time.Minute),
				})
				expectedIDs[rtID] = true
			}
		}

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			// Path: /v0/rooms/{roomID}/routines
			parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
			rid := ""
			if len(parts) >= 3 {
				rid = parts[2]
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"items": roomRoutines[rid]})
		}))
		defer srv.Close()

		cl, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = cl.Close() }()

		session := &routineSession{}
		ids := make([]string, len(rooms))
		for i, room := range rooms {
			ids[i] = room.ID
		}
		for _, result := range fetchAllRoomRoutines(context.Background(), ids, func(room string) routineResult {
			return session.fetch(context.Background(), cl, room)
		}) {
			session.apply(result)
		}
		gotRoutines := session.pages.Visible()
		seenRT := map[string]bool{}
		for i, rt := range gotRoutines {
			if seenRT[rt.ID] {
				t.Fatalf("duplicate routine ID %q in fetchAllRoomRoutines", rt.ID)
			}
			seenRT[rt.ID] = true
			if i > 0 {
				prev := gotRoutines[i-1]
				if prev.UpdatedAt.Before(rt.UpdatedAt) {
					t.Fatalf("routines not sorted by UpdatedAt desc: [%d]=%v < [%d]=%v", i-1, prev.UpdatedAt, i, rt.UpdatedAt)
				}
				if prev.UpdatedAt.Equal(rt.UpdatedAt) && prev.ID > rt.ID {
					t.Fatalf("routines with equal UpdatedAt not tie-broken by ID asc: %q > %q", prev.ID, rt.ID)
				}
			}
		}
		if len(seenRT) != len(expectedIDs) {
			t.Fatalf("unique routines count=%d, want %d", len(seenRT), len(expectedIDs))
		}
	})
}

// --- fd6f95525: Pairing PIN normalization & ASCII-digit validation ---

func TestProperty_PairingPINNormalizationAndValidation_fd6f95525(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		tokens := rapid.SliceOfN(rapid.SampledFrom([]string{
			"0", "1", "5", "9",
			" ", "\t", "\n", "\u00a0", "\u3000",
			"-", "\u2010", "\u2013", "\u2014",
			"a", "Z", "!", "\u0660", "\uff10", "\u4e00",
		}), 0, 14).Draw(t, "tokens")
		raw := strings.Join(tokens, "")

		norm := NormalizePairingPIN(raw)
		// Idempotence.
		if again := NormalizePairingPIN(norm); again != norm {
			t.Fatalf("NormalizePairingPIN not idempotent: %q -> %q -> %q", raw, norm, again)
		}
		// No whitespace or supported hyphens remain.
		for _, r := range norm {
			if unicode.IsSpace(r) || r == '-' || r == '\u2010' || r == '\u2013' || r == '\u2014' {
				t.Fatalf("NormalizePairingPIN(%q) retained separator rune %U", raw, r)
			}
		}

		// Exact iff validation check: 6 ASCII digits '0'-'9'.
		wantValid := len(norm) == 6
		if wantValid {
			for i := 0; i < len(norm); i++ {
				if norm[i] < '0' || norm[i] > '9' {
					wantValid = false
					break
				}
			}
		}
		if got := IsValidPairingPIN(raw); got != wantValid {
			t.Fatalf("IsValidPairingPIN(%q) = %v, want %v (norm=%q)", raw, got, wantValid, norm)
		}
	})
}

// --- 9651eb630: Room draft sequence monotonicity & non-clobber ---

func TestProperty_RoomDraftSeqMonotonicityAndNonClobber_9651eb630(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		store, _ := newTestStore(nil)
		defer store.Close()

		rooms := []string{"room_a", "room_b", "room_c"}
		lastSeq := map[string]uint64{}
		modelDraft := map[string]string{}

		steps := rapid.IntRange(10, 80).Draw(t, "steps")
		for i := 0; i < steps; i++ {
			op := rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("op_%d", i))
			rid := rapid.SampledFrom(rooms).Draw(t, fmt.Sprintf("room_%d", i))

			// Capture other rooms' state to prove strict room isolation.
			otherBeforeDraft := map[string]string{}
			otherBeforeSeq := map[string]uint64{}
			for _, other := range rooms {
				if other != rid {
					otherBeforeDraft[other] = store.GetDraft(other)
					otherBeforeSeq[other] = store.DraftSeq(other)
				}
			}

			switch op {
			case 0:
				// SetDraft (non-empty or empty).
				txt := rapid.SampledFrom([]string{"", "hello", "draft " + fmt.Sprint(i), "\u4e2d\u6587"}).Draw(t, fmt.Sprintf("txt_%d", i))
				store.SetDraft(rid, txt)
				modelDraft[rid] = txt
			case 1:
				// ClearDraftIfSeq with current seq -> MUST clear draft and advance seq.
				captured := store.DraftSeq(rid)
				store.ClearDraftIfSeq(rid, captured)
				modelDraft[rid] = ""
				if got := store.GetDraft(rid); got != "" {
					t.Fatalf("ClearDraftIfSeq(%q, current=%d) left draft %q", rid, captured, got)
				}
			case 2:
				// ClearDraftIfSeq with stale seq (after intervening SetDraft) -> MUST NOT clobber draft.
				captured := store.DraftSeq(rid)
				newer := fmt.Sprintf("newer_%d", i)
				store.SetDraft(rid, newer)
				modelDraft[rid] = newer
				store.ClearDraftIfSeq(rid, captured)
				if got := store.GetDraft(rid); got != newer {
					t.Fatalf("ClearDraftIfSeq(%q, stale=%d) clobbered newer draft %q -> %q", rid, captured, newer, got)
				}
			case 3:
				// RestoreDrafts must not clobber existing non-empty in-memory drafts.
				restoreVal := fmt.Sprintf("restored_%d", i)
				store.RestoreDrafts(map[string]string{rid: restoreVal})
				if modelDraft[rid] == "" {
					modelDraft[rid] = restoreVal
				}
			}

			// Verify monotonic DraftSeq and exact draft model match.
			curSeq := store.DraftSeq(rid)
			if curSeq < lastSeq[rid] {
				t.Fatalf("DraftSeq(%q) regressed from %d to %d", rid, lastSeq[rid], curSeq)
			}
			lastSeq[rid] = curSeq
			if got := store.GetDraft(rid); got != modelDraft[rid] {
				t.Fatalf("Draft(%q) = %q, want %q", rid, got, modelDraft[rid])
			}

			// Verify other rooms were completely untouched.
			for _, other := range rooms {
				if other == rid {
					continue
				}
				if store.GetDraft(other) != otherBeforeDraft[other] || store.DraftSeq(other) != otherBeforeSeq[other] {
					t.Fatalf("operation on %q mutated sibling room %q", rid, other)
				}
			}
		}
	})
}

// --- 968ac40ea: Session theme/language override isolation on preference updates ---

func TestProperty_StoreSessionPreferenceOverrideIsolation_968ac40ea(t *testing.T) {
	themes := []config.ThemePreference{config.ThemeSystem, config.ThemeLight, config.ThemeDark}
	langs := []config.LanguagePreference{config.LanguageSystem, config.LanguageEN, config.LanguageZhHans}

	rapid.Check(t, func(t *rapid.T) {
		diskTheme := rapid.SampledFrom(themes).Draw(t, "disk_theme")
		diskLang := rapid.SampledFrom(langs).Draw(t, "disk_lang")
		hasThemeOverride := rapid.Bool().Draw(t, "has_theme_override")
		hasLangOverride := rapid.Bool().Draw(t, "has_lang_override")
		overrideTheme := rapid.SampledFrom(themes).Draw(t, "override_theme")
		overrideLang := rapid.SampledFrom(langs).Draw(t, "override_lang")

		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		if err := cfg.SetPreferences(config.AppPreferences{
			Theme:    diskTheme,
			Language: diskLang,
		}); err != nil {
			t.Fatalf("SetPreferences: %v", err)
		}

		opts := Options{ConfigStore: cfg}
		if hasThemeOverride {
			v := overrideTheme
			opts.ThemeOverride = &v
		}
		if hasLangOverride {
			v := overrideLang
			opts.LanguageOverride = &v
		}
		store := NewAppStore(opts)
		defer store.Close()

		// Step 1: Update an unrelated preference (BiometricLock) starting from effective preferences.
		eff := store.Snapshot().Prefs
		eff.BiometricLock = !eff.BiometricLock
		if err := store.UpdatePreferences(eff); err != nil {
			t.Fatalf("UpdatePreferences unrelated: %v", err)
		}
		diskAfterUnrelated := cfg.Preferences()
		if diskAfterUnrelated.Theme != diskTheme {
			t.Fatalf("unrelated update mutated disk Theme %q -> %q (override=%v/%q)",
				diskTheme, diskAfterUnrelated.Theme, hasThemeOverride, overrideTheme)
		}
		if diskAfterUnrelated.Language != diskLang {
			t.Fatalf("unrelated update mutated disk Language %q -> %q (override=%v/%q)",
				diskLang, diskAfterUnrelated.Language, hasLangOverride, overrideLang)
		}

		// Step 2: Explicitly change Theme to a different value -> clears theme override & persists new Theme,
		// while preserving disk Language if unchanged.
		nextTheme := config.ThemeDark
		if store.Snapshot().Prefs.Theme == config.ThemeDark {
			nextTheme = config.ThemeLight
		}
		eff2 := store.Snapshot().Prefs
		eff2.Theme = nextTheme
		if err := store.UpdatePreferences(eff2); err != nil {
			t.Fatalf("UpdatePreferences theme: %v", err)
		}
		store.mu.RLock()
		themeOvrAfter := store.sessionTheme
		store.mu.RUnlock()
		if themeOvrAfter != nil {
			t.Fatalf("explicit theme change did not clear sessionTheme override")
		}
		if cfg.Preferences().Theme != nextTheme {
			t.Fatalf("explicit theme change did not persist %q, got %q", nextTheme, cfg.Preferences().Theme)
		}
		if cfg.Preferences().Language != diskLang {
			t.Fatalf("theme-only update mutated disk Language %q -> %q", diskLang, cfg.Preferences().Language)
		}

		// Step 3: Explicitly change Language -> clears language override & persists new Language.
		nextLang := config.LanguageEN
		if store.Snapshot().Prefs.Language == config.LanguageEN {
			nextLang = config.LanguageZhHans
		}
		eff3 := store.Snapshot().Prefs
		eff3.Language = nextLang
		if err := store.UpdatePreferences(eff3); err != nil {
			t.Fatalf("UpdatePreferences language: %v", err)
		}
		store.mu.RLock()
		langOvrAfter := store.sessionLang
		store.mu.RUnlock()
		if langOvrAfter != nil {
			t.Fatalf("explicit language change did not clear sessionLang override")
		}
		if cfg.Preferences().Language != nextLang {
			t.Fatalf("explicit language change did not persist %q, got %q", nextLang, cfg.Preferences().Language)
		}
	})
}

// --- b43871516: ConnectHost generation guard & coalesced refresh concurrency ---

func TestProperty_StoreConnectGenerationAndCoalescedRefresh_b43871516(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	// Dedicated server to measure strict serialization and coalescing of scheduleCoalescedRefresh.
	var activeRefreshes atomic.Int32
	var maxConcurrentRefreshes atomic.Int32
	var totalRefreshes atomic.Int32
	var gateMu sync.Mutex
	var firstEntered chan struct{}
	var releaseFirst chan struct{}
	var firstEnteredOnce sync.Once
	refreshSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/v0/me") {
			cur := activeRefreshes.Add(1)
			for {
				prev := maxConcurrentRefreshes.Load()
				if cur <= prev || maxConcurrentRefreshes.CompareAndSwap(prev, cur) {
					break
				}
			}
			n := totalRefreshes.Add(1)
			gateMu.Lock()
			entered, release := firstEntered, releaseFirst
			gateMu.Unlock()
			if n == 1 && entered != nil && release != nil {
				firstEnteredOnce.Do(func() { close(entered) })
				<-release
			}
			activeRefreshes.Add(-1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acct_1"},
				Actors:  []api.Actor{{ID: "actor_1", TenantID: "ten_1"}},
			})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	}))
	defer refreshSrv.Close()

	rapid.Check(t, func(t *rapid.T) {
		// 1. Burst of N concurrent scheduleCoalescedRefresh triggers executes strictly serially
		// (max concurrency == 1) and runs at most 1 in-flight + 1 trailing rerun.
		activeRefreshes.Store(0)
		maxConcurrentRefreshes.Store(0)
		totalRefreshes.Store(0)
		entered := make(chan struct{})
		release := make(chan struct{})
		gateMu.Lock()
		firstEntered = entered
		releaseFirst = release
		firstEnteredOnce = sync.Once{}
		gateMu.Unlock()
		var releaseOnce sync.Once
		unblock := func() { releaseOnce.Do(func() { close(release) }) }
		defer unblock()

		cl, err := api.NewClient(api.ClientConfig{BaseURL: refreshSrv.URL, AllowPlainHTTP: true})
		if err != nil {
			t.Fatalf("NewClient: %v", err)
		}
		defer func() { _ = cl.Close() }()

		store, _ := newTestStore(nil)
		defer store.Close()
		const gen uint64 = 3
		store.mu.Lock()
		store.connGen = gen
		store.client = cl
		store.tenantID = "ten_1"
		store.mu.Unlock()

		burst := rapid.IntRange(3, 20).Draw(t, "burst")
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		var wg sync.WaitGroup
		for i := 0; i < burst; i++ {
			stale := i == burst-1
			wg.Add(1)
			go func(isStale bool) {
				defer wg.Done()
				if isStale {
					store.scheduleCoalescedRefresh(ctx, gen-1)
				} else {
					store.scheduleCoalescedRefresh(ctx, gen)
				}
			}(stale)
		}
		wg.Wait()
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			unblock()
			t.Fatal("timed out waiting for initial coalesced refresh to start")
		}
		unblock()

		// Wait for the coalesced refresh loop to settle.
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			store.mu.RLock()
			running := store.refreshRunning
			store.mu.RUnlock()
			if !running {
				break
			}
			time.Sleep(250 * time.Microsecond)
		}

		if mc := maxConcurrentRefreshes.Load(); mc > 1 {
			t.Fatalf("scheduleCoalescedRefresh allowed %d concurrent refreshes, want <= 1", mc)
		}
		if tot := totalRefreshes.Load(); tot < 1 || tot > 2 {
			t.Fatalf("burst of %d triggers executed %d refreshes, want 1 or 2", burst-1, tot)
		}

		// 2. Concurrent ConnectHost / Disconnect calls never race and leave disconnected state clean.
		cStore, cfg := newTestStore(nil)
		hostA := config.HostProfile{
			ID:             "host_a",
			Name:           "Host A",
			PrimaryURL:     srv.URL,
			Mode:           config.HostModeDirect,
			AllowPlainHTTP: true,
		}
		hostB := config.HostProfile{
			ID:             "host_b",
			Name:           "Host B",
			PrimaryURL:     srv.URL,
			Mode:           config.HostModeDirect,
			AllowPlainHTTP: true,
		}
		_ = cfg.UpsertHost(hostA)
		_ = cfg.UpsertHost(hostB)
		_ = cfg.SaveSecret(hostA.ID, srv.ValidToken)
		_ = cfg.SaveSecret(hostB.ID, srv.ValidToken)

		ops := rapid.SliceOfN(rapid.IntRange(0, 2), 3, 8).Draw(t, "conn_ops")
		var cwg sync.WaitGroup
		for _, op := range ops {
			cwg.Add(1)
			go func() {
				defer cwg.Done()
				switch op {
				case 0:
					_ = cStore.ConnectHost(context.Background(), hostA.ID)
				case 1:
					_ = cStore.ConnectHost(context.Background(), hostB.ID)
				case 2:
					cStore.Disconnect()
				}
			}()
		}
		cwg.Wait()

		// Final Disconnect must leave zero active client/cache and PhaseDisconnected.
		cStore.Disconnect()
		cStore.mu.RLock()
		clAfter := cStore.client
		csAfter := cStore.cacheStore
		phaseAfter := cStore.phase
		cStore.mu.RUnlock()
		if clAfter != nil || csAfter != nil || phaseAfter != PhaseDisconnected {
			t.Fatalf("after Disconnect: client=%v cache=%v phase=%q", clAfter, csAfter, phaseAfter)
		}
	})
}
