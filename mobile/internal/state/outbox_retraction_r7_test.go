package state

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV2R7ASameIDPairingAndPreviewWritesFencedByHostOpGen(t *testing.T) {
	t.Parallel()

	t.Run("login_a_blocked_at_pending_set_vs_login_b_same_id", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		prefs := &faultHookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
		secrets := config.NewMemorySecretsBackend()
		cfgStore := config.NewStore(prefs, secrets)
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		pendingEntered := make(chan struct{})
		releasePending := make(chan struct{})
		freePending := sync.OnceFunc(func() { close(releasePending) })
		t.Cleanup(freePending)

		var blockFirst atomic.Bool
		blockFirst.Store(true)
		var blockedHostID atomic.Value
		prefs.mu.Lock()
		prefs.onSet = func(key string) error {
			if strings.HasPrefix(key, "linger.pairing.pending.") && blockFirst.CompareAndSwap(true, false) {
				blockedHostID.Store(strings.TrimPrefix(key, "linger.pairing.pending."))
				close(pendingEntered)
				<-releasePending
			}
			return nil
		}
		prefs.mu.Unlock()

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		loginADone := make(chan error, 1)
		go func() {
			_, lErr := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
			loginADone <- lErr
		}()

		select {
		case <-pendingEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Login A pending marker Set")
		}
		hostID, _ := blockedHostID.Load().(string)
		opGenA := cfgStore.HostOpGen(hostID)
		if hostID == "" || opGenA == 0 {
			t.Fatalf("expected non-empty hostID and opGenA, got id=%q opGen=%d", hostID, opGenA)
		}

		// Launch Login B for the exact same host ID; wait until Login B supersedes opGenA.
		loginBDone := make(chan config.HostProfile, 1)
		loginBErr := make(chan error, 1)
		go func() {
			profB, lErr := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
			loginBErr <- lErr
			loginBDone <- profB
		}()
		deadline := time.Now().Add(5 * time.Second)
		for cfgStore.HostOpGen(hostID) <= opGenA {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for Login B to claim newer hostOpGen")
			}
			time.Sleep(time.Millisecond)
		}

		freePending()

		errA := <-loginADone
		errB := <-loginBErr
		profB := <-loginBDone
		if !errors.Is(errA, context.Canceled) {
			t.Fatalf("R7 A1 regression: superseded Login A err = %v, want context.Canceled", errA)
		}
		if errB != nil {
			t.Fatalf("Login B failed: %v", errB)
		}
		waitInitialConnectSettled(t, ctx, st)

		saved, ok := cfgStore.Host(hostID)
		if !ok || !saved.AddedAt.Equal(profB.AddedAt) {
			t.Fatalf("R7 A1 regression: saved host AddedAt mismatch: saved=%+v profB=%+v", saved, profB)
		}
		if snap := st.Snapshot(); snap.Phase != PhaseConnected || snap.ActiveHost == nil || !snap.ActiveHost.AddedAt.Equal(profB.AddedAt) {
			t.Fatalf("R7 A1 regression: live connection clobbered by superseded Login A: phase=%v active=%+v", snap.Phase, snap.ActiveHost)
		}
	})

	t.Run("login_a_blocked_in_secrets_set_vs_configure_preview_host_b_same_id", func(t *testing.T) {
		t.Parallel()

		srvA, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer A: %v", err)
		}
		srvA.ValidToken = "token_preview_a"
		t.Cleanup(srvA.Close)
		srvB, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer B: %v", err)
		}
		srvB.ValidToken = "token_preview_b"
		t.Cleanup(srvB.Close)

		rawPrefs := config.NewMemoryPreferencesBackend()
		rawSecrets := config.NewMemorySecretsBackend()
		secrets := &hookedSecretsBackend{inner: rawSecrets}
		cfgStore := config.NewStore(rawPrefs, secrets)
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
		t.Cleanup(st.Close)

		secretEntered := make(chan struct{})
		releaseSecret := make(chan struct{})
		freeSecret := sync.OnceFunc(func() { close(releaseSecret) })
		t.Cleanup(freeSecret)

		var blockFirst atomic.Bool
		blockFirst.Store(true)
		secrets.mu.Lock()
		secrets.onSet = func(key string) {
			if key == "host:preview_host:credential" && blockFirst.CompareAndSwap(true, false) {
				close(secretEntered)
				<-releaseSecret
			}
		}
		secrets.mu.Unlock()

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		errACh := make(chan error, 1)
		go func() {
			errACh <- st.ConfigurePreviewHost(ctx, srvA.URL, "token_preview_a", "", true)
		}()

		select {
		case <-secretEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Preview A SecretsBackend.Set")
		}
		opGenA := cfgStore.HostOpGen("preview_host")

		// Launch Preview B with the same ID ("preview_host") and a DIFFERENT endpoint & token.
		errBCh := make(chan error, 1)
		go func() {
			errBCh <- st.ConfigurePreviewHost(ctx, srvB.URL, "token_preview_b", "", true)
		}()

		// Preview B acquires prefsIOMu immediately (A released prefsIOMu before secretsIOMu)
		// and updates preview_host's endpoint to srvB.URL, then queues strictly behind A on secretsIOMu.
		deadline := time.Now().Add(5 * time.Second)
		for {
			h, ok := cfgStore.Host("preview_host")
			if ok && h.PrimaryURL == srvB.URL && cfgStore.HostOpGen("preview_host") > opGenA {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for Preview B to stage endpoint %q (got %+v)", srvB.URL, h)
			}
			time.Sleep(time.Millisecond)
		}

		freeSecret()

		errA := <-errACh
		errB := <-errBCh
		if !errors.Is(errA, context.Canceled) {
			t.Fatalf("R7 A2 regression: superseded Preview A err = %v, want context.Canceled", errA)
		}
		if errB != nil {
			t.Fatalf("Preview B failed: %v", errB)
		}

		reopened := config.NewStore(rawPrefs, rawSecrets)
		gotHost, ok := reopened.Host("preview_host")
		if !ok || gotHost.PrimaryURL != srvB.URL {
			t.Fatalf("R7 A2 regression: reopened endpoint = %q (ok=%v), want %q", gotHost.PrimaryURL, ok, srvB.URL)
		}
		gotTok, err := reopened.LoadSecret("preview_host")
		if err != nil || gotTok != "token_preview_b" {
			t.Fatalf("R7 A2 regression: reopened credential = %q (err=%v), want token_preview_b", gotTok, err)
		}
		if !reopened.PairingComplete("preview_host") {
			t.Fatal("R7 A2 regression: reopened PairingComplete(preview_host) = false, want true")
		}
	})
}

func TestV2R7BUnpairHostBlockedAtLegacyDeleteDoesNotRemoveOrDisconnectNewerLoginDirect(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	rawPrefs := config.NewMemoryPreferencesBackend()
	rawSecrets := config.NewMemorySecretsBackend()
	prefs := &faultHookedPrefsBackend{inner: rawPrefs}
	cfgStore := config.NewStore(prefs, rawSecrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	origProf, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
	if err != nil {
		t.Fatalf("initial LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	delEntered := make(chan struct{})
	releaseDel := make(chan struct{})
	freeDel := sync.OnceFunc(func() { close(releaseDel) })
	t.Cleanup(freeDel)

	var blockOnce atomic.Bool
	blockOnce.Store(true)
	prefs.mu.Lock()
	prefs.onDelete = func(key string) error {
		if key == "linger.workspace.v1."+origProf.ID && blockOnce.CompareAndSwap(true, false) {
			close(delEntered)
			<-releaseDel
		}
		return nil
	}
	prefs.mu.Unlock()

	unpairDone := make(chan error, 1)
	go func() {
		unpairDone <- st.UnpairHost(ctx, origProf.ID)
	}()

	select {
	case <-delEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for UnpairHost A legacy Delete")
	}
	unpairOpGen := cfgStore.HostOpGen(origProf.ID)

	// Launch newer LoginDirect B for the exact same host ID while UnpairHost A is blocked.
	loginBProfCh := make(chan config.HostProfile, 1)
	loginBErrCh := make(chan error, 1)
	go func() {
		profB, lErr := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true)
		loginBErrCh <- lErr
		loginBProfCh <- profB
	}()
	deadline := time.Now().Add(5 * time.Second)
	for cfgStore.HostOpGen(origProf.ID) <= unpairOpGen {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for LoginDirect B to claim newer hostOpGen")
		}
		time.Sleep(time.Millisecond)
	}

	freeDel()

	unpairErr := <-unpairDone
	loginBErr := <-loginBErrCh
	profB := <-loginBProfCh
	if !errors.Is(unpairErr, context.Canceled) {
		t.Fatalf("R7 B regression: superseded UnpairHost A err = %v, want context.Canceled", unpairErr)
	}
	if loginBErr != nil {
		t.Fatalf("LoginDirect B failed: %v", loginBErr)
	}
	waitInitialConnectSettled(t, ctx, st)

	reopened := config.NewStore(rawPrefs, rawSecrets)
	savedB, ok := reopened.Host(origProf.ID)
	if !ok || !savedB.AddedAt.Equal(profB.AddedAt) {
		t.Fatalf("R7 B regression: reopened store lost LoginDirect B profile: ok=%v saved=%+v wantAddedAt=%v", ok, savedB, profB.AddedAt)
	}
	if tok, err := reopened.LoadSecret(origProf.ID); err != nil || tok == "" {
		t.Fatalf("R7 B regression: UnpairHost A wiped LoginDirect B secret: tok=%q err=%v", tok, err)
	}
	if snap := st.Snapshot(); snap.Phase != PhaseConnected || snap.ActiveHost == nil || !snap.ActiveHost.AddedAt.Equal(profB.AddedAt) {
		t.Fatalf("R7 B regression: UnpairHost A disconnected LoginDirect B: phase=%v active=%+v", snap.Phase, snap.ActiveHost)
	}
}

func TestV2R7CCloseFencesPausedUpdateHostRTTAfterTenants403(t *testing.T) {
	t.Parallel()

	runCase := func(t *testing.T, failRTTWrite bool) {
		t.Helper()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var forbidTenants atomic.Bool
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == http.MethodGet && r.URL.Path == "/v0/tenants" && forbidTenants.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"error":{"code":"FORBIDDEN","message":"tenant access revoked"}}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		rawPrefs := config.NewMemoryPreferencesBackend()
		rawSecrets := config.NewMemorySecretsBackend()
		prefs := &faultHookedPrefsBackend{inner: rawPrefs}
		cfgStore := config.NewStore(prefs, rawSecrets)
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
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

		origHost, ok := cfgStore.ActiveHost()
		if !ok {
			t.Fatal("expected active host")
		}
		st.mu.RLock()
		origBinding := st.workspaceKey
		st.mu.RUnlock()
		if !cfgStore.CanResumeWorkspace(origHost, origBinding) {
			t.Fatal("precondition: expected verified workspace proof")
		}

		rttEntered := make(chan struct{})
		releaseRTT := make(chan struct{})
		freeRTT := sync.OnceFunc(func() { close(releaseRTT) })
		t.Cleanup(freeRTT)

		var blockOnce atomic.Bool
		blockOnce.Store(true)
		rttErr := errors.New("simulated RTT prefs Set failure")
		prefs.mu.Lock()
		prefs.onSet = func(key string) error {
			if key == "linger.hosts.v1" && blockOnce.CompareAndSwap(true, false) {
				close(rttEntered)
				<-releaseRTT
				if failRTTWrite {
					return rttErr
				}
			}
			return nil
		}
		prefs.mu.Unlock()

		rttDone := make(chan error, 1)
		go func() {
			_, rErr := cfgStore.UpdateHostRTT(origHost.ID, 42)
			rttDone <- rErr
		}()
		select {
		case <-rttEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for UpdateHostRTT prefs.Set")
		}

		forbidTenants.Store(true)
		refreshDone := make(chan error, 1)
		go func() {
			refreshDone <- st.RefreshActiveHost(ctx)
		}()
		deadline := time.Now().Add(5 * time.Second)
		for st.Snapshot().Phase != PhaseExpired {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for /v0/tenants 403 to mark PhaseExpired")
			}
			time.Sleep(2 * time.Millisecond)
		}

		// Close() MUST fence the paused UpdateHostRTT write via prefsIOMu before returning.
		closeDone := make(chan struct{})
		go func() {
			st.Close()
			closed = true
			close(closeDone)
		}()
		select {
		case <-closeDone:
			t.Fatal("R7 C regression: Close() returned BEFORE paused UpdateHostRTT prefs.Set finished")
		case <-time.After(40 * time.Millisecond):
		}

		freeRTT()

		select {
		case <-closeDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for Close() after releasing UpdateHostRTT")
		}
		<-rttDone
		<-refreshDone

		reopened := config.NewStore(rawPrefs, rawSecrets)
		if reopened.CanResumeWorkspace(origHost, origBinding) {
			t.Fatalf("R7 C regression (failRTTWrite=%v): reopened config.Store still allowed revoked proof after Close()", failRTTWrite)
		}
	}

	t.Run("rtt_write_fails", func(t *testing.T) {
		t.Parallel()
		runCase(t, true)
	})
	t.Run("rtt_write_succeeds", func(t *testing.T) {
		t.Parallel()
		runCase(t, false)
	})
}

func TestV2R7DSecretsSetHookWaitingOnCloseNeverDeadlocksInWaitAllClosingWorkspaceScopes(t *testing.T) {
	t.Parallel()

	t.Run("valid_renewal_with_deferred_teardown_releases_closing_scopes_before_secrets_set", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		const secretA = "SECRET_A_R7D"
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7d":
				http.SetCookie(w, &http.Cookie{
					Name:  api.SessionCookieName,
					Value: "renewed_cookie_r7d",
					Path:  "/",
				})
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r7d", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r7d":
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dataDir := t.TempDir()
		rawPrefs := config.NewMemoryPreferencesBackend()
		rawSecrets := config.NewMemorySecretsBackend()
		secrets := &hookedSecretsBackend{inner: rawSecrets}
		cfgStore := config.NewStore(rawPrefs, secrets)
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
		msgA := api.Message{ID: "msg_a_r7d", TenantID: "ten_1", RoomID: "room_general", RawMessage: secretA, MessageKind: "text"}
		if err := st.Cache().UpsertMessages(ctx, []api.Message{msgA}); err != nil {
			t.Fatalf("UpsertMessages: %v", err)
		}
		qA := InlineQuote{MessageID: "msg_a_r7d", Text: "> Alice:\n> " + secretA, SourceText: "> Alice:\n> " + secretA}
		qB := InlineQuote{MessageID: "msg_b_r7d", Text: "> Bob:\n> KEEP_B_R7D", SourceText: "> Bob:\n> KEEP_B_R7D"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r7d", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r7d", "msg_a_r7d", []InlineQuote{qA})
		st.mu.Lock()
		st.online = true
		// Queue a deferred workspace teardown barrier to verify flushPostDrainEffects
		// releases closingWorkspaceScopes strictly before invoking SecretsBackend.Set.
		dummyDone := make(chan struct{})
		dummyCache, cErr := cache.OpenWith(ctx, ":memory:", cache.NewFastTestOpener())
		if cErr != nil {
			st.mu.Unlock()
			t.Fatalf("open dummy cache: %v", cErr)
		}
		if st.closingWorkspaceScopes == nil {
			st.closingWorkspaceScopes = map[string][]chan struct{}{}
		}
		st.closingWorkspaceScopes["r7d_deferred_scope"] = append(st.closingWorkspaceScopes["r7d_deferred_scope"], dummyDone)
		st.pendingPostDrainTeardowns = append(st.pendingPostDrainTeardowns, workspaceTeardown{
			oldCache:  dummyCache,
			scope:     "r7d_deferred_scope",
			closeDone: dummyDone,
		})
		st.mu.Unlock()

		var (
			armed         atomic.Bool
			secretHookHit atomic.Bool
			closeReturned atomic.Bool
			closeTimedOut atomic.Bool
			closeOnce     sync.Once
		)
		secrets.mu.Lock()
		secrets.onSet = func(key string) {
			if !armed.Load() || !strings.HasSuffix(key, ":credential") {
				return
			}
			secretHookHit.Store(true)
			closeOnce.Do(func() {
				done := make(chan struct{})
				go func() {
					st.Close()
					closed = true
					close(done)
				}()
				select {
				case <-done:
					closeReturned.Store(true)
				case <-time.After(4 * time.Second):
					closeTimedOut.Store(true)
				}
			})
		}
		secrets.mu.Unlock()

		armed.Store(true)
		_, _ = st.DrainMessageOutbox(ctx)
		armed.Store(false)

		if !secretHookHit.Load() {
			t.Fatal("expected deferred SecretsBackend.Set hook to fire")
		}
		if closeTimedOut.Load() || !closeReturned.Load() {
			t.Fatal("R7 D regression: Close() deadlocked inside SecretsBackend.Set hook waiting on waitAllClosingWorkspaceScopes")
		}
		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		assertReopenedSQLiteScrubbedA(t, ctx, dbPath, "room_general", "msg_a_r7d", secretA, "keep draft r7d", "keep outbox r7d")
	})

	t.Run("expired_401_skips_stale_secret_and_scrubs_cleanly", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		const secretA = "SECRET_A_R7D_401"
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7d_401":
				http.SetCookie(w, &http.Cookie{
					Name:  api.SessionCookieName,
					Value: "renewed_cookie_r7d_401",
					Path:  "/",
				})
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r7d_401", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r7d_401":
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"code":"UNAUTHORIZED","message":"expired"}}`))
				return
			}
			rp.ServeHTTP(w, r)
		}))
		t.Cleanup(proxy.Close)

		dataDir := t.TempDir()
		rawPrefs := config.NewMemoryPreferencesBackend()
		rawSecrets := config.NewMemorySecretsBackend()
		secrets := &hookedSecretsBackend{inner: rawSecrets}
		cfgStore := config.NewStore(rawPrefs, secrets)
		st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
		t.Cleanup(st.Close)

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
			t.Fatalf("LoginDirect: %v", err)
		}
		waitInitialConnectSettled(t, ctx, st)

		scope := st.OutboxSession().Scope
		msgA := api.Message{ID: "msg_a_r7d_401", TenantID: "ten_1", RoomID: "room_general", RawMessage: secretA, MessageKind: "text"}
		if err := st.Cache().UpsertMessages(ctx, []api.Message{msgA}); err != nil {
			t.Fatalf("UpsertMessages: %v", err)
		}
		qA := InlineQuote{MessageID: "msg_a_r7d_401", Text: "> Alice:\n> " + secretA, SourceText: "> Alice:\n> " + secretA}
		qB := InlineQuote{MessageID: "msg_b_r7d_401", Text: "> Bob:\n> KEEP_B_R7D", SourceText: "> Bob:\n> KEEP_B_R7D"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep outbox r7d_401", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		st.SetDraftWithMetaFor(ctx, "room_general", qA.Text+"\n\nkeep draft r7d_401", "msg_a_r7d_401", []InlineQuote{qA})
		st.mu.Lock()
		st.online = true
		st.mu.Unlock()

		var armed, secretHookHit atomic.Bool
		secrets.mu.Lock()
		secrets.onSet = func(key string) {
			if armed.Load() && strings.HasSuffix(key, ":credential") {
				secretHookHit.Store(true)
			}
		}
		secrets.mu.Unlock()

		armed.Store(true)
		_, _ = st.DrainMessageOutbox(ctx)
		armed.Store(false)

		if secretHookHit.Load() {
			t.Fatal("expected expired 401 renewal op to skip SecretsBackend.Set")
		}
		st.Close()
		dbPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".sqlite")
		assertReopenedSQLiteScrubbedA(t, ctx, dbPath, "room_general", "msg_a_r7d_401", secretA, "keep draft r7d_401", "keep outbox r7d_401")
	})
}

func TestV2R7GCloseOfStillVerifiedWorkspacePersistsRenewedCookieAndMatchingProof(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	getBEntered := make(chan struct{})
	releaseGetB := make(chan struct{})
	freeGetB := sync.OnceFunc(func() { close(releaseGetB) })
	t.Cleanup(freeGetB)

	var getBOnce sync.Once
	const renewedCookie = "renewed_cookie_r7g_verified"
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7g":
			http.SetCookie(w, &http.Cookie{
				Name:  api.SessionCookieName,
				Value: renewedCookie,
				Path:  "/",
			})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r7g", TenantID: "ten_1", RoomID: "room_general", RawMessage: "LIVE_A_R7G", MessageKind: "text",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r7g":
			getBOnce.Do(func() { close(getBEntered) })
			select {
			case <-releaseGetB:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	dataDir := t.TempDir()
	rawPrefs := config.NewMemoryPreferencesBackend()
	rawSecrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(rawPrefs, rawSecrets)
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: dataDir})
	closed := false
	t.Cleanup(func() {
		freeGetB()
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

	activeHost, ok := cfgStore.ActiveHost()
	if !ok {
		t.Fatal("expected active host")
	}
	qA := InlineQuote{MessageID: "msg_a_r7g", Text: "> Alice:\n> LIVE_A_R7G", SourceText: "> Alice:\n> LIVE_A_R7G"}
	qB := InlineQuote{MessageID: "msg_b_r7g", Text: "> Bob:\n> LIVE_B_R7G", SourceText: "> Bob:\n> LIVE_B_R7G"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r7g", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	st.mu.Lock()
	st.online = true
	st.mu.Unlock()

	drainDone := make(chan struct{})
	go func() {
		defer close(drainDone)
		_, _ = st.DrainMessageOutbox(ctx)
	}()

	select {
	case <-getBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for GET B while workspace still verified")
	}

	// Close while workspace is STILL verified (no 401/expiry) and renewed cookie is queued.
	st.Close()
	closed = true
	freeGetB()
	<-drainDone

	// Reopen fresh config.Store + AppStore and verify renewed cookie AND matching proof persisted!
	reopenedCfg := config.NewStore(rawPrefs, rawSecrets)
	savedTok, err := reopenedCfg.LoadSecret(activeHost.ID)
	if err != nil || savedTok != renewedCookie {
		t.Fatalf("R7 G regression: reopened secret = %q (err=%v), want %q", savedTok, err, renewedCookie)
	}
	reopenedHost, ok := reopenedCfg.Host(activeHost.ID)
	if !ok {
		t.Fatal("expected saved host in reopened config.Store")
	}
	renewedBinding := config.BindCredentials(renewedCookie, nil)
	if !reopenedCfg.CanResumeWorkspace(reopenedHost, renewedBinding) {
		t.Fatal("R7 G regression: reopened config.Store rejected workspace proof for renewed cookie after verified Close()")
	}

	reopenedStore := NewAppStore(Options{ConfigStore: reopenedCfg, DataDir: dataDir})
	t.Cleanup(reopenedStore.Close)
	reopenedClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        reopenedHost.PrimaryURL,
		Mode:           api.AuthModeDirect,
		Token:          savedTok,
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("api.NewClient reopened: %v", err)
	}
	t.Cleanup(func() { _ = reopenedClient.Close() })
	selCtx := reopenedStore.beginSelection(ctx)
	reopenedStore.mu.Lock()
	reopenedStore.connGen++
	gen := reopenedStore.connGen
	reopenedStore.client = reopenedClient
	reopenedStore.identityHostID = reopenedHost.ID
	reopenedStore.profileAddedAt = reopenedHost.AddedAt
	reopenedStore.workspaceKey = renewedBinding
	reopenedStore.phase = PhaseConnecting
	reopenedStore.mu.Unlock()
	if err := reopenedStore.bindWorkspace(selCtx, reopenedClient, gen, 0, nil, reopenedHost.TenantID); err != nil {
		t.Fatalf("R7 G regression: offline resume after reopen failed: %v", err)
	}
	if reopenedStore.Snapshot().WorkspaceScope == "" {
		t.Fatal("R7 G regression: expected bound WorkspaceScope on offline resume after reopen")
	}
}

func TestV2R7HHTTPClientDeadlineExceededChargesAttemptWhileCallerDeadlinePreservesAttempts(t *testing.T) {
	t.Parallel()

	t.Run("http_client_timeout_charges_5th_attempt_and_exhausts", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var getBCount, postCount atomic.Int32
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7h":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r7h", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r7h":
				getBCount.Add(1)
				select {
				case <-time.After(400 * time.Millisecond):
				case <-r.Context().Done():
				}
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

		activeHost, _ := cfgStore.ActiveHost()
		tok, err := cfgStore.LoadSecret(activeHost.ID)
		if err != nil {
			t.Fatalf("LoadSecret: %v", err)
		}
		shortClient, err := api.NewClient(api.ClientConfig{
			BaseURL:        proxy.URL,
			Mode:           api.AuthModeDirect,
			Token:          tok,
			AllowPlainHTTP: true,
			Timeout:        100 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewClient short timeout: %v", err)
		}
		t.Cleanup(func() { _ = shortClient.Close() })

		qA := InlineQuote{MessageID: "msg_a_r7h", Text: "> Alice:\n> SECRET_A_R7H", SourceText: "> Alice:\n> SECRET_A_R7H"}
		qB := InlineQuote{MessageID: "msg_b_r7h", Text: "> Bob:\n> KEEP_B_R7H", SourceText: "> Bob:\n> KEEP_B_R7H"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r7h", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(items) != 1 {
			t.Fatalf("expected 1 outbox row, got %+v err=%v", items, err)
		}
		for range cache.MaxOutboxAttempts - 1 {
			if err := st.Cache().MarkOutboxAttempt(ctx, items[0].ID, "prior failure"); err != nil {
				t.Fatalf("MarkOutboxAttempt: %v", err)
			}
		}

		// Install the 100ms-timeout client while callerCtx and sessionCtx stay 100% live.
		st.mu.Lock()
		st.client = shortClient
		st.online = true
		st.mu.Unlock()

		_, drainErr := st.DrainMessageOutbox(ctx)
		if drainErr == nil {
			t.Fatal("expected HTTP client timeout error from DrainMessageOutbox")
		}
		if ctx.Err() != nil {
			t.Fatalf("precondition failed: callerCtx should still be live, got %v", ctx.Err())
		}
		if getBCount.Load() != 1 || postCount.Load() != 0 {
			t.Fatalf("expected getB=1 post=0, got getB=%d post=%d", getBCount.Load(), postCount.Load())
		}
		after, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(after) != 0 {
			t.Fatalf("R7 H regression: HTTP client DeadlineExceeded did not charge 5th attempt & exhaust row: rows=%+v err=%v", after, err)
		}
	})

	t.Run("caller_ctx_deadline_preserves_attempts_at_4", func(t *testing.T) {
		t.Parallel()

		srv, err := testutil.NewFakeServer(false)
		if err != nil {
			t.Fatalf("NewFakeServer: %v", err)
		}
		t.Cleanup(srv.Close)

		var getBCount, postCount atomic.Int32
		upstreamURL, _ := url.Parse(srv.URL)
		rp := httputil.NewSingleHostReverseProxy(upstreamURL)
		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7h_ctrl":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(api.Message{
					ID: "msg_a_r7h_ctrl", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
				})
				return
			case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r7h_ctrl":
				getBCount.Add(1)
				w.WriteHeader(http.StatusServiceUnavailable)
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

		qA := InlineQuote{MessageID: "msg_a_r7h_ctrl", Text: "> Alice:\n> SECRET_A", SourceText: "> Alice:\n> SECRET_A"}
		qB := InlineQuote{MessageID: "msg_b_r7h_ctrl", Text: "> Bob:\n> KEEP_B", SourceText: "> Bob:\n> KEEP_B"}
		st.mu.Lock()
		st.online = false
		st.mu.Unlock()
		if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep ctrl r7h", nil, nil, SendMessageOptions{
			InlineQuotes: []InlineQuote{qA, qB},
		}); err != nil {
			t.Fatalf("offline enqueue: %v", err)
		}
		items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(items) != 1 {
			t.Fatalf("expected 1 outbox row, got %+v err=%v", items, err)
		}
		for range cache.MaxOutboxAttempts - 1 {
			if err := st.Cache().MarkOutboxAttempt(ctx, items[0].ID, "prior failure"); err != nil {
				t.Fatalf("MarkOutboxAttempt: %v", err)
			}
		}

		// Expire callerCtx deadline deterministically inside testAfterRetractionPhase1 before GET B.
		drainCtx, drainCancel := context.WithTimeout(ctx, 40*time.Millisecond)
		defer drainCancel()
		st.mu.Lock()
		st.online = true
		st.testAfterRetractionPhase1 = func(string) {
			<-drainCtx.Done()
		}
		st.mu.Unlock()

		_, drainErr := st.DrainMessageOutbox(drainCtx)
		if !errors.Is(drainErr, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded from caller deadline, got %v", drainErr)
		}
		if getBCount.Load() != 0 || postCount.Load() != 0 {
			t.Fatalf("expected getB=0 post=0, got getB=%d post=%d", getBCount.Load(), postCount.Load())
		}
		after, err := st.Cache().ListOutboxByKind(ctx, "message.create")
		if err != nil || len(after) != 1 || after[0].Attempts != cache.MaxOutboxAttempts-1 {
			t.Fatalf("R7 H control regression: callerCtx deadline altered row attempts: rows=%+v err=%v", after, err)
		}
	})
}

func TestV2R7IClearCacheRetainsPendingOutboxAccountingBarrier(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	var getBCount, postCount atomic.Int32
	upstreamURL, _ := url.Parse(srv.URL)
	rp := httputil.NewSingleHostReverseProxy(upstreamURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_a_r7i":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_a_r7i", TenantID: "ten_1", RoomID: "room_general", MessageKind: "withdrawn",
			})
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/room_general/messages/msg_b_r7i":
			if getBCount.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.Message{
				ID: "msg_b_r7i", TenantID: "ten_1", RoomID: "room_general", RawMessage: "HEALTHY_B_R7I", MessageKind: "text",
			})
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages":
			postCount.Add(1)
		}
		rp.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	var (
		faultMu sync.Mutex
		faultDB *sqlFaultStateDB
	)
	baseOpener := cache.NewFastTestOpener()
	st.cacheOpener = func(c context.Context, path string, busyTimeout time.Duration) (cache.DB, error) {
		raw, oErr := baseOpener(c, path, busyTimeout)
		if oErr != nil {
			return nil, oErr
		}
		wrapped := &sqlFaultStateDB{
			DB:       raw,
			substr:   "DELETE FROM outbox_queue",
			faultErr: errors.New("simulated 1-shot ACK DELETE fault"),
		}
		faultMu.Lock()
		faultDB = wrapped
		faultMu.Unlock()
		return wrapped, nil
	}
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, proxy.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	qA := InlineQuote{MessageID: "msg_a_r7i", Text: "> Alice:\n> SECRET_A_R7I", SourceText: "> Alice:\n> SECRET_A_R7I"}
	qB := InlineQuote{MessageID: "msg_b_r7i", Text: "> Bob:\n> KEEP_B_R7I", SourceText: "> Bob:\n> KEEP_B_R7I"}
	st.mu.Lock()
	st.online = false
	st.mu.Unlock()
	if _, err := st.SendMessageWithOptions(ctx, "room_general", qA.Text+"\n\n"+qB.Text+"\n\nkeep r7i", nil, nil, SendMessageOptions{
		InlineQuotes: []InlineQuote{qA, qB},
	}); err != nil {
		t.Fatalf("offline enqueue: %v", err)
	}
	items, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(items) != 1 {
		t.Fatalf("expected 1 outbox row, got %+v err=%v", items, err)
	}
	for range cache.MaxOutboxAttempts - 1 {
		if err := st.Cache().MarkOutboxAttempt(ctx, items[0].ID, "prior failure"); err != nil {
			t.Fatalf("MarkOutboxAttempt: %v", err)
		}
	}

	faultMu.Lock()
	if faultDB != nil {
		faultDB.remaining.Store(1)
	}
	faultMu.Unlock()

	var (
		reenterOnce sync.Once
		clearErr    error
		ranCallback atomic.Bool
	)
	st.SetOnMessageRetracted(func(ev RetractedMessageEvent) {
		for _, id := range ev.MessageIDs {
			if id == "msg_a_r7i" {
				reenterOnce.Do(func() {
					ranCallback.Store(true)
					clearErr = st.ClearCache(ctx)
					_, _ = st.DrainMessageOutbox(ctx)
				})
			}
		}
	})

	st.mu.Lock()
	st.online = true
	st.mu.Unlock()
	_, _ = st.DrainMessageOutbox(ctx)

	if !ranCallback.Load() {
		t.Fatal("expected onRetracted callback to run")
	}
	if clearErr != nil {
		t.Fatalf("ClearCache inside onRetracted failed: %v", clearErr)
	}
	if getBCount.Load() != 1 || postCount.Load() != 0 {
		t.Fatalf("R7 I regression: ClearCache wiped pendingOutboxAccounting barrier: getB=%d post=%d (want getB=1 post=0)",
			getBCount.Load(), postCount.Load())
	}
	after, err := st.Cache().ListOutboxByKind(ctx, "message.create")
	if err != nil || len(after) != 0 {
		t.Fatalf("R7 I regression: expected exhausted row deleted, got %+v err=%v", after, err)
	}
}

func TestV2R7JFailedConnectHostAPrefsSetDoesNotWipeNewerConnectHostBBridgeClient(t *testing.T) {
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

	// Obtain valid session cookies from srvA and srvB via standalone logins.
	getCookie := func(rawURL string) string {
		var cookie string
		c, cErr := api.NewClient(api.ClientConfig{
			BaseURL:        rawURL,
			Mode:           api.AuthModeDirect,
			AllowPlainHTTP: true,
			OnTokenChanged: func(tok string) { cookie = tok },
		})
		if cErr != nil {
			t.Fatalf("api.NewClient(%s): %v", rawURL, cErr)
		}
		defer c.CloseIdleConnections()
		if _, lErr := c.Login(t.Context(), "alex@linger.dev", "linger-pass"); lErr != nil {
			t.Fatalf("Login(%s): %v", rawURL, lErr)
		}
		return cookie
	}
	tokA := getCookie(srvA.URL)
	tokB := getCookie(srvB.URL)

	prefs := &faultHookedPrefsBackend{inner: config.NewMemoryPreferencesBackend()}
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)

	hostA := config.HostProfile{
		ID:             "host_r7j_a",
		Name:           "Host A",
		Mode:           config.HostModeDirect,
		PrimaryURL:     srvA.URL,
		AllowPlainHTTP: true,
		AddedAt:        time.Unix(1700004000, 0).UTC(),
	}
	hostB := config.HostProfile{
		ID:             "host_r7j_b",
		Name:           "Host B",
		Mode:           config.HostModeDirect,
		PrimaryURL:     srvB.URL,
		AllowPlainHTTP: true,
		AddedAt:        time.Unix(1700004100, 0).UTC(),
	}
	if err := cfgStore.SavePairing(hostA, func() error { return cfgStore.SaveSecret(hostA.ID, tokA) }); err != nil {
		t.Fatalf("SavePairing A: %v", err)
	}
	if err := cfgStore.SavePairing(hostB, func() error { return cfgStore.SaveSecret(hostB.ID, tokB) }); err != nil {
		t.Fatalf("SavePairing B: %v", err)
	}

	var (
		bridgeMu         sync.Mutex
		trackBridge      atomic.Bool
		nilAfterBCount   int
		lastBridgeClient *http.Client
	)
	st := NewAppStore(Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnHTTPClientReady: func(c *http.Client) {
			bridgeMu.Lock()
			if trackBridge.Load() {
				lastBridgeClient = c
				if c == nil {
					nilAfterBCount++
				}
			}
			bridgeMu.Unlock()
		},
	})
	t.Cleanup(st.Close)

	setEntered := make(chan struct{})
	releaseSet := make(chan struct{})
	freeSet := sync.OnceFunc(func() { close(releaseSet) })
	t.Cleanup(freeSet)

	prefErr := errors.New("simulated ConnectHost A preferences Set failure")
	var blockOnce atomic.Bool
	blockOnce.Store(true)
	prefs.mu.Lock()
	prefs.onSet = func(key string) error {
		if key == "linger.preferences.v1" && blockOnce.CompareAndSwap(true, false) {
			close(setEntered)
			<-releaseSet
			return prefErr
		}
		return nil
	}
	prefs.mu.Unlock()

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	connADone := make(chan error, 1)
	go func() {
		connADone <- st.ConnectHost(ctx, hostA.ID)
	}()

	select {
	case <-setEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for ConnectHost A preferences Set")
	}
	st.mu.RLock()
	genA := st.connGen
	st.mu.RUnlock()

	trackBridge.Store(true)
	connBDone := make(chan error, 1)
	go func() {
		connBDone <- st.ConnectHost(ctx, hostB.ID)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		st.mu.RLock()
		curGen := st.connGen
		st.mu.RUnlock()
		if curGen > genA {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for ConnectHost B to advance connGen")
		}
		time.Sleep(time.Millisecond)
	}

	freeSet()

	if errA := <-connADone; !errors.Is(errA, prefErr) {
		t.Fatalf("ConnectHost A err = %v, want %v", errA, prefErr)
	}
	if errB := <-connBDone; errB != nil {
		t.Fatalf("ConnectHost B failed: %v", errB)
	}
	waitInitialConnectSettled(t, ctx, st)

	if snap := st.Snapshot(); snap.Phase != PhaseConnected || snap.ActiveHost == nil || snap.ActiveHost.ID != hostB.ID {
		t.Fatalf("R7 J regression: expected PhaseConnected on hostB, got phase=%v active=%+v", snap.Phase, snap.ActiveHost)
	}
	bridgeMu.Lock()
	gotNilCount := nilAfterBCount
	gotLastClient := lastBridgeClient
	bridgeMu.Unlock()
	if gotNilCount != 0 || gotLastClient == nil {
		t.Fatalf("R7 J regression: failed ConnectHost A wiped ConnectHost B bridge client: nilAfterB=%d lastClient=%v",
			gotNilCount, gotLastClient)
	}
}

func TestV2R7KRepeatLoginDirectForActiveHostNeverInvokesNotifierUnderPairingMu(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("initial LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	var (
		armed          atomic.Bool
		notifyHits     atomic.Int32
		disconnectSeen atomic.Bool
		pairingHeld    atomic.Bool
	)
	st.SetNotifier(func() {
		if !armed.Load() {
			return
		}
		notifyHits.Add(1)
		if st.pairingMu.TryLock() {
			st.pairingMu.Unlock()
		} else {
			pairingHeld.Store(true)
		}
		// Non-reentrant exclusive Lock proves the notifying goroutine itself
		// does not hold s.mu (without flaking on concurrent SSE RLock readers).
		st.mu.Lock()
		if st.phase == PhaseDisconnected {
			disconnectSeen.Store(true)
		}
		st.mu.Unlock()
		_ = st.Snapshot()
	})
	t.Cleanup(func() { st.SetNotifier(nil) })

	armed.Store(true)
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("repeat LoginDirect: %v", err)
	}
	armed.Store(false)
	waitInitialConnectSettled(t, ctx, st)

	if notifyHits.Load() == 0 || !disconnectSeen.Load() {
		t.Fatalf("expected disconnect notifier during repeat LoginDirect, got hits=%d disconnectSeen=%v",
			notifyHits.Load(), disconnectSeen.Load())
	}
	if pairingHeld.Load() {
		t.Fatal("R7 K regression: SetNotifier observed pairingMu held during repeat LoginDirect")
	}
}

func TestV2R7LClearCacheReleasesRoutineSessionMuBeforeNotifyAndAllowsReentry(t *testing.T) {
	t.Parallel()

	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	st := NewAppStore(Options{ConfigStore: cfgStore, DataDir: t.TempDir()})
	t.Cleanup(st.Close)

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
		t.Fatalf("LoginDirect: %v", err)
	}
	waitInitialConnectSettled(t, ctx, st)

	st.mu.RLock()
	rs := st.routineSession
	st.mu.RUnlock()
	if rs == nil {
		t.Fatal("precondition: expected non-nil routineSession on bound workspace")
	}

	var (
		armed          atomic.Bool
		notifyHit      atomic.Bool
		routineMuHeld  atomic.Bool
		storeMuHeld    atomic.Bool
		reenterArmed   atomic.Bool
		reenterSuccess atomic.Bool
		reenterErr     error
	)
	reenterArmed.Store(true)
	st.SetNotifier(func() {
		if !armed.Load() {
			return
		}
		notifyHit.Store(true)
		if rs.mu.TryLock() {
			rs.mu.Unlock()
		} else {
			routineMuHeld.Store(true)
		}
		if st.mu.TryLock() {
			st.mu.Unlock()
		} else {
			storeMuHeld.Store(true)
		}
		if reenterArmed.CompareAndSwap(true, false) {
			reenterErr = st.ClearCache(ctx)
			reenterSuccess.Store(true)
		}
	})
	t.Cleanup(func() { st.SetNotifier(nil) })

	armed.Store(true)
	if err := st.ClearCache(ctx); err != nil {
		t.Fatalf("ClearCache: %v", err)
	}
	armed.Store(false)

	if !notifyHit.Load() {
		t.Fatal("expected notifier to fire on ClearCache")
	}
	if routineMuHeld.Load() || storeMuHeld.Load() || !reenterSuccess.Load() || reenterErr != nil {
		t.Fatalf("R7 L regression: ClearCache notifier observed held locks or failed reentry: routineMuHeld=%v storeMuHeld=%v reenter=%v err=%v",
			routineMuHeld.Load(), storeMuHeld.Load(), reenterSuccess.Load(), reenterErr)
	}
}
