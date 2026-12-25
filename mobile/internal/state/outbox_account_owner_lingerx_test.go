package state

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

type outboxOwnerRequest struct {
	method, path, key, text string
}

// NewClient clones the default transport. Replace it only during construction
// in this serial test. Each request gets a private pipe, with no DNS or listener.
func outboxOwnerClient(t *testing.T, session string) (*api.Client, func() []outboxOwnerRequest) {
	t.Helper()
	var mu sync.Mutex
	var calls []outboxOwnerRequest
	serve := func(conn net.Conn) {
		defer conn.Close()
		req, err := http.ReadRequest(bufio.NewReader(conn))
		if err != nil {
			t.Error(err)
			return
		}
		defer req.Body.Close()
		if req.Header.Get("Authorization") != "Bearer "+session {
			t.Error("request used the wrong simulated session")
		}
		call := outboxOwnerRequest{method: req.Method, path: req.URL.Path, key: req.Header.Get("Idempotency-Key")}
		if req.Method == http.MethodPost {
			var body struct {
				Message   string `json:"raw_message"`
				Utterance string `json:"utterance"`
			}
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				t.Error(err)
				return
			}
			call.text = body.Message
			if req.URL.Path == "/v0/tenants/team/quick-ask" {
				call.text = body.Utterance
			}
		}
		mu.Lock()
		calls = append(calls, call)
		mu.Unlock()
		reply := `{"id":"receipt","room_id":"room","status":"queued"}`
		_, _ = fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", len(reply), reply)
	}
	original := http.DefaultTransport
	defer func() { http.DefaultTransport = original }()
	http.DefaultTransport = &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			client, server := net.Pipe()
			go serve(server)
			return client, nil
		},
	}
	client, err := api.NewClient(api.ClientConfig{
		BaseURL: "http://outbox.invalid", AllowPlainHTTP: true, Timeout: 2 * time.Second,
		Mode: api.AuthModeCompanion, Token: session,
	})
	if err != nil {
		t.Fatal(err)
	}
	return client, func() []outboxOwnerRequest {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(calls)
	}
}

// Reopen the same host with a new client, without starting SSE or
// any background drain. Pairing can retain the last saved account until /me.
func openOutboxOwnerStore(t *testing.T, cfg *config.Store, dir, account, tenant, session string) (*AppStore, func() []outboxOwnerRequest) {
	t.Helper()
	profile := config.HostProfile{ID: "host", PrimaryURL: "http://outbox.invalid", TenantID: tenant}
	if err := cfg.UpsertHost(profile); err != nil {
		t.Fatal(err)
	}
	if err := cfg.SetActiveHost(profile.ID); err != nil {
		t.Fatal(err)
	}
	s := NewAppStore(Options{ConfigStore: cfg, DataDir: dir})
	t.Cleanup(s.Close)
	s.identityHostID, s.tenantID = profile.ID, tenant
	if account != "" {
		if current, err := cfg.UpdateActiveHostIdentity(profile.ID, account, tenant); err != nil || !current {
			t.Fatalf("set simulated identity: current=%v err=%v", current, err)
		}
		s.identity = &api.CurrentIdentity{Account: api.Account{ID: account}}
	}
	client, calls := outboxOwnerClient(t, session)
	s.client, s.phase = client, PhaseConnected
	if s.identity != nil {
		if err := s.bindWorkspace(t.Context(), client, s.connGen, 1, s.identity, tenant); err != nil {
			t.Fatal(err)
		}
	}
	return s, calls
}

type outboxOwnerCase struct {
	name, account, tenant string
	clearCache, legacy    bool
	bareMessage           bool
}

func TestLingerXOutboxAccountOwner(t *testing.T) {
	for _, kind := range []string{"message.create", OutboxKindQuickAsk, OutboxKindEdgeHandoff} {
		cases := []outboxOwnerCase{
			{name: "other_account", account: "bob", tenant: "team"},
			{name: "other_tenant", account: "alice", tenant: "elsewhere"},
			{name: "no_current_tenant", account: "alice"},
			{name: "before_identity_refresh", tenant: "team"},
			{name: "owner_after_clear_cache", clearCache: true},
			{name: "legacy_without_owner", account: "bob", tenant: "team", legacy: true},
		}
		if kind == "message.create" {
			cases = append(cases,
				outboxOwnerCase{name: "verified_direct_write", bareMessage: true},
				outboxOwnerCase{name: "legacy_without_tenant", account: "bob", tenant: "team", legacy: true, bareMessage: true},
			)
		}
		for _, tc := range cases {
			t.Run(kind+"/"+tc.name, func(t *testing.T) { tc.check(t, kind) })
		}
	}
}

func (tc outboxOwnerCase) check(t *testing.T, kind string) {
	ctx := t.Context()
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	account := "alice"
	if tc.legacy {
		account = "" // There was no verified writer for this pre-upgrade row.
	}
	s, writer := openOutboxOwnerStore(t, cfg, dir, account, "team", "initial")
	original := s.Cache()
	if tc.legacy {
		var err error
		original, err = cache.Open(ctx, filepath.Join(dir, "cache", "host.sqlite"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = original.Close() })
	}
	originalPath := original.Path()
	rowsOf := func(cs *cache.Store) []cache.OutboxItem {
		t.Helper()
		items, err := cs.ListOutbox(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return items
	}

	rows := func() []cache.OutboxItem { return rowsOf(s.Cache()) }
	if !tc.bareMessage || tc.legacy {
		s.SetOnline(false)
	}
	var drain func(*AppStore, context.Context) (int, error)
	var legacy, target, text, path string
	var err error
	switch kind {
	case "message.create":
		drain = (*AppStore).DrainMessageOutbox
		target, text, path = "room", "offline message", "/v0/rooms/room/messages"
		legacy = `{"tenant_id":"team","raw_message":"offline message","segments":[{"type":"text","content":"offline message"}]}`
		if tc.bareMessage {
			// Same direct-write shape as store_phase4b_test.go, with no tenant
			// or owner fields. Only a fresh verified enqueue has provenance.
			legacy = `{"raw_message":"offline message","segments":[{"type":"text","content":"offline message"}],"context_message_ids":["reply"]}`
		} else if !tc.legacy {
			_, err = s.SendMessage(ctx, target, text, nil, nil)
		}
	case OutboxKindQuickAsk:
		drain = (*AppStore).DrainQuickAskOutbox
		target, text, path = "team", "offline question", "/v0/tenants/team/quick-ask"
		legacy = `{"tenant_id":"team","utterance":"offline question","source":"mobile","queued_at":"2026-01-01T00:00:00Z"}`
		if !tc.legacy {
			_, err = s.QueueQuickAsk(ctx, text, api.QuickAskSourceMobile)
		}
	case OutboxKindEdgeHandoff:
		drain = (*AppStore).DrainEdgeHandoffOutbox
		target, text, path = "team", "offline handoff", "/v0/rooms/room/messages"
		legacy = `{"tenant_id":"team","question":"question","markdown":"offline handoff"}`
		if !tc.legacy {
			_, err = s.QueueEmergencyHandoff(ctx, "question", text)
		}
	default:
		t.Fatalf("unexpected outbox kind %q", kind)
	}
	if tc.legacy || tc.bareMessage {
		// Freeze the old payload independently of fields added by future writers.
		err = original.EnqueueOutbox(ctx, "direct", kind, target, json.RawMessage(legacy))
	}
	before := rowsOf(original)
	if err != nil || len(writer()) != 0 || len(before) != 1 || before[0].Kind != kind ||
		before[0].TargetID != target || before[0].Attempts != 0 || before[0].IdempotencyKey == "" {
		t.Fatalf("offline enqueue: requests=%d rows=%d err=%v", len(writer()), len(before), err)
	}
	want := []outboxOwnerRequest{{http.MethodPost, path, before[0].IdempotencyKey, text}}
	if kind == OutboxKindEdgeHandoff {
		want = append([]outboxOwnerRequest{{method: http.MethodGet, path: "/v0/tenants/team/another-me"}}, want...)
	}

	if tc.bareMessage && !tc.legacy {
		// A direct SQLite write does not require a connectivity change.
		sent, err := drain(s, ctx)
		if err != nil || sent != 1 || len(rows()) != 0 || !slices.Equal(writer(), want) {
			t.Fatalf("direct write: sent=%d requests=%d rows=%d err=%v", sent, len(writer()), len(rows()), err)
		}
		return
	}
	if tc.clearCache {
		if err := s.Cache().UpsertRooms(ctx, []api.RoomListItem{{ID: "room", TenantID: "team"}}); err != nil {
			t.Fatal(err)
		}
		if stats, err := s.Cache().Stats(ctx); err != nil || stats.Rooms != 1 {
			t.Fatalf("seed cache: rooms=%d err=%v", stats.Rooms, err)
		}
		if err := s.ClearCache(ctx); err != nil {
			t.Fatal(err)
		}
		if stats, err := s.Cache().Stats(ctx); err != nil || stats.Rooms != 0 || !slices.Equal(rows(), before) {
			t.Fatalf("clear cache: rooms=%d outbox=%d err=%v", stats.Rooms, stats.Outbox, err)
		}
	} else {
		s.Disconnect()
		var other func() []outboxOwnerRequest
		s, other = openOutboxOwnerStore(t, cfg, dir, tc.account, tc.tenant, "replacement")
		if tc.account != "" {
			snap := s.Snapshot()
			pending := s.PendingQuickAskItems(ctx)
			if snap.PendingQuickAsks != 0 || snap.PendingHandoffs != 0 || len(pending) != 0 {
				t.Errorf("unowned items visible: quick asks=%d prompts=%d handoffs=%d", snap.PendingQuickAsks, len(pending), snap.PendingHandoffs)
			}
		}
		sent, err := drain(s, ctx)
		// Validate both sides of physical isolation. Only the test opens the
		// original file here, never the replacement session.
		if s.Cache() != nil && (s.Cache().Path() == originalPath || len(rows()) != 0) {
			t.Error("replacement opened or imported the original queue")
		}
		if tc.account == "" && s.Cache() != nil {
			t.Error("unverified session opened storage")
		}
		source, openErr := cache.Open(ctx, originalPath)
		if openErr != nil {
			t.Fatal(openErr)
		}
		after, requests := rowsOf(source), other()
		if err := source.Close(); err != nil {
			t.Fatal(err)
		}
		if err != nil || sent != 0 || len(requests) != 0 || !slices.Equal(after, before) || len(s.HelperRecoveredDrafts()) != 0 {
			t.Errorf("unowned drain: sent=%d requests=%d exact replay=%v rows=%d unchanged=%v err=%v",
				sent, len(requests), slices.Equal(requests, want), len(after), slices.Equal(after, before), err)
		}
		if tc.legacy {
			return // No verified owner can be inferred from these rows.
		}
	}

	s.Disconnect()
	s, owner := openOutboxOwnerStore(t, cfg, dir, "alice", "team", "renewed")
	if !slices.Equal(rows(), before) {
		t.Fatal("original account did not recover the unchanged offline item")
	}
	if kind == OutboxKindQuickAsk {
		pending := s.PendingQuickAskItems(ctx)
		if len(pending) != 1 || pending[0].Utterance != text || pending[0].IdempotencyKey != before[0].IdempotencyKey {
			t.Fatal("original account did not recover its pending prompt and key")
		}
	}
	for _, expected := range []int{1, 0} {
		sent, err := drain(s, ctx)
		if err != nil || sent != expected || len(rows()) != 0 || !slices.Equal(owner(), want) {
			t.Fatalf("owner drain: sent=%d want=%d requests=%d rows=%d err=%v", sent, expected, len(owner()), len(rows()), err)
		}
	}
}

func TestWorkspaceScopedCounts(t *testing.T) {
	ctx := t.Context()
	for _, path := range []string{":memory:", filepath.Join(t.TempDir(), "local.sqlite")} {
		cs, err := cache.OpenWorkspace(ctx, path, "team", nil, func(context.Context) bool { return true })
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cs.Close() })
		for i, row := range []struct{ kind, target, tenant string }{
			{"message.create", "room", ""},
			{"message.create", "room", "team"},
			{"message.create", "room", "other"},
			{OutboxKindQuickAsk, "team", "team"},
			{OutboxKindQuickAsk, "team", "other"},
			{OutboxKindEdgeHandoff, "team", "team"},
			{OutboxKindEdgeHandoff, "other", "team"},
			{"pocket_note.put", "team", "team"},
			{"pocket_note.put", "other", "other"},
		} {
			if err := cs.EnqueueOutbox(ctx, fmt.Sprint(i), row.kind, row.target, map[string]string{"tenant_id": row.tenant}); err != nil {
				t.Fatal(err)
			}
		}
		if stats, err := cs.Stats(ctx); err != nil || stats.Outbox != 5 {
			t.Fatalf("scoped count=%d, error=%v", stats.Outbox, err)
		}
		if rows, err := cs.ListOutbox(ctx); err != nil || len(rows) != 9 {
			t.Fatal("counting altered queued work")
		}
	}
}

func TestWorkspaceStreamLossStopsReplay(t *testing.T) {
	ctx := t.Context()
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	s, requests := openOutboxOwnerStore(t, cfg, t.TempDir(), "alice", "team", "first")
	v := s.OutboxSession()
	if err := v.Cache.EnqueueOutbox(ctx, "pending", "message.create", "room", map[string]string{"raw_message": "queued"}); err != nil {
		t.Fatal(err)
	}
	s.sseState = realtime.StateConnected
	s.applyRealtimeState(ctx, v.connGen, realtime.StateReconnecting, nil)
	if got := s.OutboxSession(); got.Cache != v.Cache || got.Scope != v.Scope || got.Verified || got.Client != nil || got.Generation == v.Generation {
		t.Fatal("stream loss did not suspend network authority")
	}
	if n, err := s.DrainMessageOutbox(ctx); err != nil || n != 0 || len(requests()) != 0 {
		t.Fatal("manual retry bypassed stream revalidation")
	}
	for _, err := range []error{nil, &api.APIError{StatusCode: 400}, api.ErrUnauthorized} {
		if s.acceptReplayResult(v, err) {
			t.Fatal("stale response allowed to alter queue")
		}
	}
	if rows, err := v.Cache.ListOutbox(ctx); err != nil || len(rows) != 1 || rows[0].Attempts != 0 || rows[0].IdempotencyKey != "pending" {
		t.Fatal("stream gap changed pending item")
	}
}

func TestWorkspaceRunCursor(t *testing.T) {
	for _, mode := range []string{"refresh", "lock", "unchanged"} {
		t.Run(mode, func(t *testing.T) {
			var switched atomic.Bool
			var requests atomic.Int32
			started, release := make(chan struct{}), make(chan struct{})
			unblock := sync.OnceFunc(func() { close(release) })
			defer unblock()
			f := newRoomFeed(t, 1, func(w http.ResponseWriter, r *http.Request) bool {
				if r.URL.Path == "/v0/me" && switched.Load() {
					_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "second"}})
					return true
				}
				if !strings.HasSuffix(r.URL.Path, "/runs/local/runtime-presentation-events") {
					return false
				}
				title := "current"
				if requests.Add(1) == 1 {
					title = "initial"
					close(started)
					select {
					case <-release:
					case <-r.Context().Done():
						return true
					}
				}
				if after := r.URL.Query().Get("after"); after != "" && after != "0" {
					t.Errorf("inherited a presentation cursor %q", after)
				}
				_, _ = fmt.Fprintf(w, `{"items":[{"event_ordinal":1,"type":"activity.started","title":%q}],"published_through_ordinal":1}`, title)
				return true
			})
			f.connected(t)
			s := f.store
			emit := func(seq int64) {
				f.AppendRoomEvent(api.RoomEventEnvelope{EventID: fmt.Sprintf("event-%d", seq), TenantID: f.TenantID, RoomID: "room_general", RoomSeq: seq, EventType: "agent_run.status_changed", OccurredAt: time.Now(), Payload: json.RawMessage(`{"run_id":"local","event_ordinal":1,"status":"active"}`)}, true)
			}
			old := s.OutboxSession()
			first := f.Rooms[0].LatestRoomSeq + 1
			emit(first)
			select {
			case <-started:
			case <-time.After(3 * time.Second):
				t.Fatal("no presentation request")
			}
			switch mode {
			case "refresh":
				switched.Store(true)
				if err := s.RefreshActiveHost(t.Context()); err != nil {
					t.Fatal(err)
				}
				if s.OutboxSession().Scope == old.Scope {
					t.Fatal("owner unchanged")
				}
			case "lock":
				s.SetBiometricLocked(true)
				s.SetBiometricLocked(false)
				awaitRoom(t, "unlocked identity", func() bool { return s.OutboxSession().Verified })
			}
			unblock()
			f.flush(t)
			want := "initial"
			count := int32(1)
			if mode != "unchanged" {
				if next := s.OutboxSession(); next.Generation == old.Generation || next.connGen != old.connGen {
					t.Fatal("expected new generation on same connection")
				}
				if len(s.RunPresentationEvents("local")) != 0 {
					t.Fatal("stale event survived")
				}
				want, count = "current", 2
			}
			emit(first + 1)
			f.flush(t)
			events := s.RunPresentationEvents("local")
			if len(events) != 1 || events[0].Title != want || requests.Load() != count {
				t.Fatalf("presentation events=%d, requests=%d, want one %s event", len(events), requests.Load(), want)
			}
		})
	}
}

func TestWorkspacePauseAdvancesOnce(t *testing.T) {
	cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	s, _ := openOutboxOwnerStore(t, cfg, t.TempDir(), "alice", "team", "first")
	s.sseState = realtime.StateConnected
	before := s.OutboxSession().Generation
	if !s.applyRealtimeState(t.Context(), s.connGen, realtime.StateReconnecting, nil) {
		t.Fatal("first reachability loss was not applied")
	}
	after := s.OutboxSession().Generation
	if after != before+1 {
		t.Fatalf("first loss advanced generation by %d", after-before)
	}
	s.applyRealtimeState(t.Context(), s.connGen, realtime.StateDisconnected, nil)
	if got := s.OutboxSession().Generation; got != after {
		t.Fatalf("duplicate loss advanced generation to %d, want %d", got, after)
	}
}

func TestRunningTasksForRoomRequiresWorkspaceAccess(t *testing.T) {
	store := NewAppStore(Options{
		ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
		DataDir:     t.TempDir(),
	})
	defer store.Close()

	store.runningTasksByRoom = map[string][]api.TenantRunningTask{
		"room_1": {{TaskID: "task_1"}},
	}
	if got := store.RunningTasksForRoom("room_1"); len(got) != 1 || got[0].TaskID != "task_1" {
		t.Fatalf("unscoped tasks = %+v, want task_1", got)
	}

	store.biometricLocked = true
	if got := store.RunningTasksForRoom("room_1"); len(got) != 0 {
		t.Fatalf("biometric-locked tasks = %+v, want none", got)
	}
	store.biometricLocked = false
	store.workspaceGen = 1
	store.workspaceScope = ""
	if got := store.RunningTasksForRoom("room_1"); len(got) != 0 {
		t.Fatalf("unbound workspace tasks = %+v, want none", got)
	}
}

func TestRelayRefreshAccessDeniedExpiresWithoutDroppingError(t *testing.T) {
	cases := []struct {
		name string
		err  error
	}{
		{name: "401", err: api.ErrUnauthorized},
		{name: "403", err: &api.APIError{StatusCode: 403, Code: "TENANT_ACCESS_DENIED", Message: "synthetic denial"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := NewAppStore(Options{
				ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()),
				DataDir:     t.TempDir(),
			})
			defer store.Close()
			store.mu.Lock()
			store.setRelayRefreshFailureLocked(tc.err)
			phase, message := store.phase, store.transientError
			store.mu.Unlock()
			if phase != PhaseExpired {
				t.Fatalf("phase = %v, want %v", phase, PhaseExpired)
			}
			if strings.TrimSpace(message) == "" {
				t.Fatal("transient error was cleared")
			}
		})
	}
}

// A fresh pairing can reuse the same computer, tenant and room. Neither a
// sparse native Relay edit nor a late welcome proves who owns the old queue.
func TestRelayRePairPreservesOnlyOriginalOwnersMessages(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	t.Setenv("HOME", dir)
	prefs, secrets := config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	const (
		host = "same-computer"
		team = "same-team"
		room = "same-room"
	)
	pair := func(incarnation int64) (*AppStore, func() []outboxOwnerRequest) {
		t.Helper()
		cfg := config.NewStore(prefs, secrets)
		phone, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		h := config.HostProfile{
			ID: host, Mode: config.HostModeRelay, HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
			RelayURL: "wss://relay.invalid", AddedAt: time.Unix(incarnation, 0).UTC(),
		}
		if err := cfg.SavePairing(h, func() error { return cfg.SaveNoisePrivateKey(host, phone.Private) }); err != nil {
			t.Fatal(err)
		}
		if err := cfg.SetActiveHost(host); err != nil {
			t.Fatal(err)
		}
		s := NewAppStore(Options{ConfigStore: cfg, DataDir: dir})
		t.Cleanup(s.Close)
		client, calls := outboxOwnerClient(t, fmt.Sprintf("pair-%d", incarnation))
		s.client, s.phase, s.identityHostID = client, PhaseConnected, host
		s.profileAddedAt, s.workspaceKey = h.AddedAt, config.BindCredentials("", phone.Private)
		return s, calls
	}
	verify := func(s *AppStore, account string) {
		t.Helper()
		me := &api.CurrentIdentity{Account: api.Account{ID: account}}
		if err := s.bindWorkspace(ctx, s.client, s.connGen, 1, me, team); err != nil || s.Cache() == nil {
			t.Fatalf("bind verified workspace: %v", err)
		}
	}
	first, sent := pair(1)
	verify(first, "alice")
	history := api.Message{ID: "old", RoomID: room, TenantID: team, RawMessage: "original history"}
	if err := first.Cache().UpsertMessages(ctx, []api.Message{history}); err != nil {
		t.Fatal(err)
	}
	first.SetOnline(false)
	if _, err := first.SendMessage(ctx, room, "queued offline", nil, nil); err != nil {
		t.Fatal(err)
	}
	before, err := first.Cache().ListOutbox(ctx)
	if err != nil || len(before) != 1 || before[0].IdempotencyKey == "" || len(sent()) != 0 {
		t.Fatalf("expected one unsent message: %v", err)
	}
	first.Disconnect()

	second, other := pair(2)
	route := "wss://replacement.invalid"
	if err := second.UpdateSavedHostRelay(host, config.HostRelayUpdate{RelayURL: &route}); err != nil {
		t.Fatal(err)
	}
	if err := second.bindWorkspace(ctx, second.client, second.connGen, 0, nil, team); err == nil || second.Cache() != nil {
		t.Fatal("unverified pairing reopened a workspace")
	}
	if n, err := second.DrainMessageOutbox(ctx); err != nil || n != 0 || len(other()) != 0 {
		t.Fatalf("unverified replay: sent=%d err=%v", n, err)
	}
	verify(second, "bob")
	second.mergeRelayWelcome(host, second.connGen, time.Unix(1, 0), relaytransport.WelcomePayload{PhoneID: "retired", Relay: "wss://old.invalid"})
	current, ok := second.cfg.ActiveHost()
	if !ok || current.AccountID != "bob" || current.PhoneID != "" || current.ManualRelayURL != route {
		t.Fatal("late welcome changed the replacement pairing")
	}
	if messages, err := second.Cache().ListMessages(ctx, room, 10); err != nil || len(messages) != 0 {
		t.Fatalf("other account saw history: count=%d err=%v", len(messages), err)
	}
	if rows, err := second.Cache().ListOutbox(ctx); err != nil || len(rows) != 0 {
		t.Fatalf("other account saw queued messages: count=%d err=%v", len(rows), err)
	}
	if n, err := second.DrainMessageOutbox(ctx); err != nil || n != 0 || len(other()) != 0 {
		t.Fatalf("other account replay: sent=%d err=%v", n, err)
	}
	second.Disconnect()

	restored, owner := pair(3)
	verify(restored, "alice")
	if messages, err := restored.Cache().ListMessages(ctx, room, 10); err != nil || len(messages) != 1 || messages[0].RawMessage != history.RawMessage {
		t.Fatalf("original history was not restored: %v", err)
	}
	if rows, err := restored.Cache().ListOutbox(ctx); err != nil || !slices.Equal(rows, before) {
		t.Fatalf("original queue was changed: %v", err)
	}
	for _, want := range []int{1, 0} {
		if n, err := restored.DrainMessageOutbox(ctx); err != nil || n != want {
			t.Fatalf("owner replay: sent=%d want=%d err=%v", n, want, err)
		}
	}
	want := outboxOwnerRequest{http.MethodPost, "/v0/rooms/" + room + "/messages", before[0].IdempotencyKey, "queued offline"}
	if !slices.Equal(owner(), []outboxOwnerRequest{want}) {
		t.Fatal("expected exactly one delivery with the original message and key")
	}
}
