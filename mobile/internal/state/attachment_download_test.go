package state

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func attachmentTestStore(t *testing.T, serve http.HandlerFunc, bind bool) (*AppStore, config.HostProfile) {
	t.Helper()
	srv := httptest.NewServer(serve)
	t.Cleanup(srv.Close)
	client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, Mode: api.AuthModeCompanion, Token: "fixture", AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	s := newTestAppStore(t, nil)
	t.Cleanup(s.Close)
	h := config.HostProfile{ID: "host", Mode: config.HostModeCompanion, PrimaryURL: srv.URL, AllowPlainHTTP: true, AccountID: "owner", TenantID: "tenant"}
	if err := s.cfg.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	if err := s.cfg.SetActiveHost(h.ID); err != nil {
		t.Fatal(err)
	}
	h, _ = s.cfg.ActiveHost()
	s.client, s.identityHostID, s.phase = client, h.ID, PhaseConnected
	s.workspaceKey = config.BindCredentials("fixture", nil)
	if err := s.cfg.RememberWorkspace(h, s.workspaceKey); err != nil {
		t.Fatal(err)
	}
	if bind {
		me := &api.CurrentIdentity{Account: api.Account{ID: h.AccountID}}
		if err := s.bindWorkspace(t.Context(), client, s.connGen, 1, me, h.TenantID); err != nil {
			t.Fatal(err)
		}
	}
	return s, h
}

func seedAttachment(t *testing.T, s *AppStore, h config.HostProfile) (api.MessageAttachment, *cache.AttachmentFiles, string) {
	t.Helper()
	a := api.MessageAttachment{DocumentVersionID: "cached", Available: true, SizeBytes: 4, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("data")))}
	files, err := cache.OpenAttachmentFiles(s.attachments.dir, config.WorkspaceScope(h, h.AccountID, h.TenantID), a)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(files.Close)
	path := filepath.Join(s.attachments.dir, files.RelativePath())
	if err := os.WriteFile(path, []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path+".part", []byte("da"), 0o600); err != nil {
		t.Fatal(err)
	}
	return a, files, path
}

func requireAttachmentRemoved(t *testing.T, path string) {
	t.Helper()
	for _, name := range []string{path, path + ".part"} {
		if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
			t.Error("previous owner's attachment survived replacement")
		}
	}
}

type unavailableAttachmentSecrets struct{ config.SecretsBackend }

func (unavailableAttachmentSecrets) Set(string, []byte) error { return os.ErrPermission }

func TestAttachmentRePairBeforeBind(t *testing.T) {
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	for _, mode := range []string{"same host", "failed credential", "inactive replacement"} {
		t.Run(mode, func(t *testing.T) {
			var secrets config.SecretsBackend = config.NewMemorySecretsBackend()
			if mode != "same host" {
				secrets = unavailableAttachmentSecrets{secrets}
			}
			cfg := config.NewStore(config.NewMemoryPreferencesBackend(), secrets)
			s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
			defer s.Close()
			h := config.HostProfile{ID: "preview_host", Mode: config.HostModeCompanion, PrimaryURL: srv.URL, AccountID: "previous", TenantID: srv.TenantID}
			if err := cfg.UpsertHost(h); err != nil {
				t.Fatal(err)
			}
			_, _, path := seedAttachment(t, s, h)
			if mode == "inactive replacement" {
				h.ID = "other"
				if err := cfg.UpsertHost(h); err != nil {
					t.Fatal(err)
				}
				_, _, activePath := seedAttachment(t, s, h)
				defer requireAttachmentRemoved(t, activePath)
			}
			if err := cfg.SetActiveHost(h.ID); err != nil {
				t.Fatal(err)
			}
			err := s.ConfigurePreviewHost(t.Context(), srv.URL, srv.ValidToken, "", true)
			if mode == "same host" {
				saved, ok := cfg.ActiveHost()
				if err != nil || !ok || saved.AccountID != srv.Identity.Account.ID {
					t.Fatalf("replacement account did not bind: %v", err)
				}
			} else if !errors.Is(err, os.ErrPermission) {
				t.Fatalf("expected credential write failure, got %v", err)
			}
			requireAttachmentRemoved(t, path)
		})
	}
}

func TestAttachmentStopRejectsSupersededWriter(t *testing.T) {
	s, _ := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "data")
	}, true)
	a := api.MessageAttachment{DocumentVersionID: "unwinding", Available: true, SizeBytes: 4, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("data")))}
	done := make(chan struct{})
	emit := func(p AttachmentProgress) {
		if p.State != "downloading" || p.Downloaded != 0 {
			return
		}
		// Hold the old writer in this callback while the same owner rebinds.
		s.mu.Lock()
		s.advanceWorkspaceLocked()
		s.advanceWorkspaceLocked()
		s.mu.Unlock()
		for _, pause := range []bool{true, false} {
			got, err := s.StopAttachment(t.Context(), p.DocumentVersionID, pause, func(AttachmentProgress) {})
			if err == nil || err.Error() != "WORKSPACE_CHANGED" || got != (AttachmentProgress{}) {
				t.Errorf("pause=%t returned stale generation %d and error %v", pause, got.WorkspaceGeneration, err)
			}
		}
		close(done)
	}
	if _, err := s.DownloadAttachment(t.Context(), a, emit); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("old writer never reached progress callback")
	}
}

func TestAttachmentRelayKeyReplacementBeforeBind(t *testing.T) {
	for _, active := range []bool{true, false} {
		t.Run(fmt.Sprintf("active=%t", active), func(t *testing.T) {
			s := newTestAppStore(t, nil)
			key := make([]byte, 32)
			key[0] = 1
			h := config.HostProfile{
				ID: "relay", Mode: config.HostModeRelay, PrimaryURL: "https://example.test",
				HostPublicKey: relaytransport.EncodeKey(key), AccountID: "owner", TenantID: "tenant",
			}
			if err := s.cfg.UpsertHost(h); err != nil {
				t.Fatal(err)
			}
			if active {
				if err := s.cfg.SetActiveHost(h.ID); err != nil {
					t.Fatal(err)
				}
			}
			_, _, path := seedAttachment(t, s, h)
			update := func(value string) error {
				return s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: &value})
			}
			if err := update(fmt.Sprintf("%x", key)); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(path); err != nil {
				t.Fatal("equivalent key removed the saved download")
			}
			key[0] = 2
			if err := update(relaytransport.EncodeKey(key)); err != nil {
				t.Fatal(err)
			}
			requireAttachmentRemoved(t, path)
		})
	}
}

func TestAttachmentRelayKeyReplacementStopsTransfer(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	s, h := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(stopped)
	}, false)
	h.Mode, h.HostPublicKey = config.HostModeRelay, "previous-key"
	if err := s.cfg.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	me := &api.CurrentIdentity{Account: api.Account{ID: h.AccountID}}
	if err := s.bindWorkspace(t.Context(), s.client, s.connGen, 1, me, h.TenantID); err != nil {
		t.Fatal(err)
	}
	a, _, path := seedAttachment(t, s, h)
	a.DocumentVersionID = "active"
	if _, err := s.DownloadAttachment(t.Context(), a, func(AttachmentProgress) {}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("transfer never started")
	}
	if err := s.UpdateSavedHostRelay(h.ID, config.HostRelayUpdate{HostPublicKey: new("")}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("transfer survived key replacement")
	}
	requireAttachmentRemoved(t, path)
}

func TestAttachmentPreBindPurge(t *testing.T) {
	for _, reason := range []string{"401", "4403", "account", "account without proof", "tenant", "disconnect", "cache clear"} {
		t.Run(reason, func(t *testing.T) {
			s, h := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
				switch {
				case reason == "401":
					w.WriteHeader(http.StatusUnauthorized)
				case r.URL.Path == "/v0/me":
					_ = json.NewEncoder(w).Encode(api.CurrentIdentity{Account: api.Account{ID: "replacement"}})
				default:
					w.WriteHeader(http.StatusServiceUnavailable)
				}
			}, false)
			_, _, path := seedAttachment(t, s, h)
			if s.workspaceScope != "" {
				t.Fatal("expected a cold launch before identity binding")
			}
			switch reason {
			case "401", "account", "account without proof":
				if reason == "account without proof" {
					if err := s.cfg.ForgetWorkspaceProof(h.ID); err != nil {
						t.Fatal(err)
					}
				}
				if err := s.RefreshActiveHost(t.Context()); err == nil {
					t.Fatal("expected the pre-bind refresh to fail")
				}
			case "4403":
				s.handleRelayRevoked(h.ID, s.connGen, &relaytransport.CloseError{Code: 4403, Reason: "PHONE_REMOVED"})
			case "tenant":
				me := &api.CurrentIdentity{Account: api.Account{ID: h.AccountID}}
				if err := s.bindWorkspace(t.Context(), s.client, s.connGen, 1, me, "replacement"); err != nil {
					t.Fatal(err)
				}
			case "disconnect":
				s.identityHostID = ""
				s.Disconnect()
			case "cache clear":
				if err := s.ClearCache(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			for _, name := range []string{path, path + ".part"} {
				if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
					t.Error("previous owner's attachment survived pre-bind cleanup")
				}
			}
		})
	}
}

func TestAttachmentRelayRevocationAfterClose(t *testing.T) {
	s, h := attachmentTestStore(t, http.NotFound, false)
	h.Mode, h.HostPublicKey, h.AddedAt = config.HostModeRelay, "saved-host-key", time.Now().UTC()
	if err := s.cfg.UpsertHost(h); err != nil {
		t.Fatal(err)
	}
	h, _ = s.cfg.ActiveHost()
	_, _, path := seedAttachment(t, s, h)
	gen := s.connGen
	s.Close()
	revoked := &relaytransport.CloseError{Code: relaytransport.CloseRefused, Reason: "PHONE_REMOVED"}
	s.handleRelayRevokedForPairing(h.ID, gen, "old-host-key", h.AddedAt, revoked)
	if _, err := os.Stat(path); err != nil {
		t.Fatal("revocation of a different pairing removed the saved download")
	}
	s.handleRelayRevokedForPairing(h.ID, gen, h.HostPublicKey, h.AddedAt, revoked)
	for _, name := range []string{path, path + ".part"} {
		if _, err := os.Stat(name); !errors.Is(err, os.ErrNotExist) {
			t.Error("retained a revoked pairing's files after shutdown")
		}
	}
}

func TestAttachmentCanceledReconnectKeepsOwnerFiles(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s, h := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		cancel()
		<-r.Context().Done()
	}, true)
	if err := s.cfg.SaveSecret(h.ID, "fixture"); err != nil {
		t.Fatal(err)
	}
	_, _, path := seedAttachment(t, s, h)
	if err := s.ReconnectActiveHost(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected a canceled reconnect, got %v", err)
	}
	for _, name := range []string{path, path + ".part"} {
		if _, err := os.Stat(name); err != nil {
			t.Error("canceling reconnect removed retained downloads")
		}
	}
}

func TestAttachmentStaleWorkerCannotMutateReverifiedSession(t *testing.T) {
	for _, failure := range []error{api.ErrUnauthorized, api.ErrAttachmentForbidden, api.ErrAttachmentNotFound, api.ErrAttachmentIntegrity} {
		t.Run(failure.Error(), func(t *testing.T) {
			s, h := attachmentTestStore(t, http.NotFound, true)
			a, files, path := seedAttachment(t, s, h)
			old := s.OutboxSession()
			job := &attachmentJob{metadata: a, progress: AttachmentProgress{WorkspaceScope: old.Scope, WorkspaceGeneration: old.Generation}}
			s.mu.Lock()
			s.attachments.jobs = map[string]*attachmentJob{a.DocumentVersionID: job}
			s.advanceWorkspaceLocked()
			s.advanceWorkspaceLocked()
			s.mu.Unlock()
			// Deliver a completed request's error only after the same owner has rebound.
			s.runAttachment(old.Lifetime, old, job, files, func(AttachmentProgress) {}, failure)
			current := s.OutboxSession()
			if !current.Verified || current.Generation != old.Generation+2 || current.Scope != old.Scope {
				t.Fatal("stale response revoked the current session")
			}
			for _, name := range []string{path, path + ".part"} {
				if _, err := os.Stat(name); err != nil {
					t.Error("stale response removed current workspace bytes")
				}
			}
		})
	}
}

func TestAttachmentCancelDuringPause(t *testing.T) {
	s, _ := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "4")
		fmt.Fprint(w, "da")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}, true)
	a := api.MessageAttachment{DocumentVersionID: "partial", Available: true, SizeBytes: 4, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("data")))}
	done := make(chan AttachmentProgress, 1)
	emit := func(p AttachmentProgress) {
		switch p.State {
		case "downloading":
			if p.Downloaded > 0 {
				// Reenter while this callback still prevents the writer from unwinding.
				for _, pause := range []bool{true, false} {
					if _, err := s.StopAttachment(t.Context(), a.DocumentVersionID, pause, func(AttachmentProgress) {}); err != nil {
						t.Error(err)
					}
				}
			}
		case "paused", "canceled", "failed", "completed":
			done <- p
		}
	}
	if _, err := s.DownloadAttachment(t.Context(), a, emit); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-done:
		if p.State != "canceled" {
			t.Fatalf("cancel lost during pause: %s", p.State)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("missing terminal event")
	}
	if _, err := s.StopAttachment(t.Context(), a.DocumentVersionID, false, emit); err == nil {
		t.Error("canceled job retained")
	}
	if paths, err := filepath.Glob(filepath.Join(s.attachments.dir, "media", "attachments-v1-*", "*")); err != nil || len(paths) != 0 {
		t.Fatal("canceled job retained bytes")
	}
}

func TestAttachmentCanceledDispatchKeepsJoiner(t *testing.T) {
	for _, want := range []string{"cache_hit", "completed"} {
		t.Run(want, func(t *testing.T) {
			var requests atomic.Int32
			s, h := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				fmt.Fprint(w, "data")
			}, true)
			a, _, _ := seedAttachment(t, s, h)
			if want == "completed" {
				a.DocumentVersionID = "not-cached"
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var joined AttachmentProgress
			done := make(chan AttachmentProgress, 1)
			emit := func(p AttachmentProgress) {
				switch p.State {
				case "cache_hit", "completed", "failed", "canceled":
					done <- p
				}
			}
			lookup := func(files *cache.AttachmentFiles, run context.Context) (bool, error) {
				// Caller B joins A's reservation while its cache lookup is in progress.
				var err error
				joined, err = s.DownloadAttachment(t.Context(), a, emit)
				if err != nil || joined.State != "queued" {
					t.Fatalf("could not join the reserved download: %v", err)
				}
				cancel()
				return files.Cached(run)
			}
			if _, err := s.downloadAttachment(ctx, a, emit, lookup); !errors.Is(err, context.Canceled) {
				t.Fatalf("dispatch error %v", err)
			}
			select {
			case p := <-done:
				if p.DownloadID != joined.DownloadID || p.State != want || p.CacheHit != (want == "cache_hit") {
					t.Fatalf("joiner received %q for download %d", p.State, p.DownloadID)
				}
				if p.CacheHit && requests.Load() != 0 || !p.CacheHit && requests.Load() != 1 {
					t.Fatalf("unexpected number of content requests: %d", requests.Load())
				}
			case <-time.After(5 * time.Second):
				t.Fatal("joiner never received a terminal event")
			}
		})
	}
}

func TestAttachmentTenantChangeDuringVerification(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	client, err := api.NewClient(api.ClientConfig{BaseURL: srv.URL, Mode: api.AuthModeCompanion, Token: "fixture", AllowPlainHTTP: true})
	if err != nil {
		t.Fatal(err)
	}
	store := newTestAppStore(t, nil)
	defer store.Close()
	host := config.HostProfile{ID: "host", Mode: config.HostModeCompanion, PrimaryURL: srv.URL}
	if err := store.cfg.UpsertHost(host); err != nil {
		t.Fatal(err)
	}
	if err := store.cfg.SetActiveHost(host.ID); err != nil {
		t.Fatal(err)
	}
	store.client, store.identityHostID, store.phase = client, host.ID, PhaseConnected
	me := &api.CurrentIdentity{Account: api.Account{ID: "same-account"}}
	bind := func(seq uint64, tenant string) {
		t.Helper()
		if err := store.bindWorkspace(t.Context(), client, store.connGen, seq, me, tenant); err != nil {
			t.Fatal(err)
		}
	}
	bind(1, "first")
	first := store.OutboxSession()
	meta := api.MessageAttachment{DocumentVersionID: "empty", Available: true, SHA256: fmt.Sprintf("%x", sha256.Sum256(nil))}
	verifying, release := make(chan struct{}), make(chan struct{})
	done := make(chan AttachmentProgress, 2)
	emit := func(p AttachmentProgress) {
		if p.State == "verifying" && p.WorkspaceScope == first.Scope {
			close(verifying)
			<-release
		}
		if p.State == "completed" || p.State == "canceled" || p.State == "failed" {
			done <- p
		}
	}
	next := func() AttachmentProgress {
		t.Helper()
		select {
		case p := <-done:
			return p
		case <-time.After(5 * time.Second):
			t.Fatal("missing terminal event")
		}
		return AttachmentProgress{}
	}
	// A callback can reenter the store or block while a new owner takes over.
	func() {
		defer close(release)
		if _, err := store.DownloadAttachment(t.Context(), meta, emit); err != nil {
			t.Fatal(err)
		}
		select {
		case <-verifying:
		case <-time.After(5 * time.Second):
			t.Fatal("did not reach verification")
		}
		bind(2, "second")
		if files, err := filepath.Glob(filepath.Join(store.dataDir, "cache", "media", "attachments-v1-*", "*")); err != nil || len(files) != 0 {
			t.Fatal("first tenant retained bytes")
		}
	}()
	if p := next(); p.State != "canceled" || p.RelativePath != "" {
		t.Fatalf("old owner published: %+v", p)
	}
	if _, err := store.DownloadAttachment(t.Context(), meta, emit); err != nil {
		t.Fatal(err)
	}
	if p := next(); p.State != "completed" || p.WorkspaceScope == first.Scope || p.Percent != 100 || p.Downloaded != 0 || calls.Load() != 2 {
		t.Fatalf("new tenant did not fetch and verify the empty document: %+v", p)
	}
}

func TestPairWithRelayURIAttachmentCacheIsolation(t *testing.T) {
	t.Run("inactive_replaced_new_account", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		gw := &pendingTestGateway{
			key:        hostKey,
			approved:   true,
			apiHandler: testTeamHubMux(0),
		}
		srv := gw.start(t)
		wsURL := "ws" + srv.URL[len("http"):]
		hostID := relaytransport.HostIDOf(hostKey.Public)
		profileID := "relay_" + hostID[:min(len(hostID), 12)]

		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
		s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer s.Close()

		oldInactive := config.HostProfile{
			ID:            profileID,
			Name:          "Old Account Host",
			Mode:          config.HostModeRelay,
			RelayURL:      "wss://relay.example.test",
			HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
			RelayHostID:   hostID,
			AccountID:     "old-account",
			TenantID:      "old-tenant",
		}
		activeOther := config.HostProfile{
			ID:         "other_active",
			Name:       "Other Active",
			Mode:       config.HostModeCompanion,
			PrimaryURL: "http://127.0.0.1:1",
			AccountID:  "other-account",
			TenantID:   "other-tenant",
		}
		if err := cfg.UpsertHost(oldInactive); err != nil {
			t.Fatal(err)
		}
		if err := cfg.UpsertHost(activeOther); err != nil {
			t.Fatal(err)
		}
		if err := cfg.SetActiveHost(activeOther.ID); err != nil {
			t.Fatal(err)
		}
		_, _, oldInactivePath := seedAttachment(t, s, oldInactive)
		_, _, activeOtherPath := seedAttachment(t, s, activeOther)

		pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
			Version: 1,
			Name:    "Replaced Host",
			HostKey: relaytransport.EncodeKey(hostKey.Public),
			Invite:  "inv_replace_inactive",
			LAN:     []string{wsURL},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.PairWithRelayURI(t.Context(), pairURI); err != nil {
			t.Fatalf("PairWithRelayURI: %v", err)
		}
		requireAttachmentRemoved(t, oldInactivePath)
		requireAttachmentRemoved(t, activeOtherPath)

		if err := s.UnpairHost(t.Context(), profileID); err != nil {
			t.Fatalf("UnpairHost: %v", err)
		}
		requireAttachmentRemoved(t, oldInactivePath)
	})

	t.Run("inactive_replaced_failed_secret", func(t *testing.T) {
		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		gw := &pendingTestGateway{
			key:        hostKey,
			approved:   true,
			apiHandler: testTeamHubMux(0),
		}
		srv := gw.start(t)
		wsURL := "ws" + srv.URL[len("http"):]
		hostID := relaytransport.HostIDOf(hostKey.Public)
		profileID := "relay_" + hostID[:min(len(hostID), 12)]

		secrets := unavailableAttachmentSecrets{config.NewMemorySecretsBackend()}
		cfg := config.NewStore(config.NewMemoryPreferencesBackend(), secrets)
		s := NewAppStore(Options{ConfigStore: cfg, DataDir: t.TempDir()})
		defer s.Close()

		oldInactive := config.HostProfile{
			ID:            profileID,
			Name:          "Old Account Host",
			Mode:          config.HostModeRelay,
			RelayURL:      "wss://relay.example.test",
			HostPublicKey: relaytransport.EncodeKey(hostKey.Public),
			RelayHostID:   hostID,
			AccountID:     "old-account",
			TenantID:      "old-tenant",
		}
		activeOther := config.HostProfile{
			ID:         "other_active",
			Name:       "Other Active",
			Mode:       config.HostModeCompanion,
			PrimaryURL: "http://127.0.0.1:1",
			AccountID:  "other-account",
			TenantID:   "other-tenant",
		}
		if err := cfg.UpsertHost(oldInactive); err != nil {
			t.Fatal(err)
		}
		if err := cfg.UpsertHost(activeOther); err != nil {
			t.Fatal(err)
		}
		if err := cfg.SetActiveHost(activeOther.ID); err != nil {
			t.Fatal(err)
		}
		_, _, oldInactivePath := seedAttachment(t, s, oldInactive)
		_, _, activeOtherPath := seedAttachment(t, s, activeOther)

		pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
			Version: 1,
			Name:    "Replaced Host",
			HostKey: relaytransport.EncodeKey(hostKey.Public),
			Invite:  "inv_replace_fail_secret",
			LAN:     []string{wsURL},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.PairWithRelayURI(t.Context(), pairURI); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("expected os.ErrPermission on secret save failure, got %v", err)
		}
		requireAttachmentRemoved(t, oldInactivePath)
		if active, ok := cfg.ActiveHost(); !ok || active.ID != activeOther.ID {
			t.Fatalf("expected unrelated active host %q preserved, got %+v ok=%v", activeOther.ID, active, ok)
		}
		for _, name := range []string{activeOtherPath, activeOtherPath + ".part"} {
			if _, err := os.Stat(name); err != nil {
				t.Fatalf("unrelated active host file %s removed on failed inactive replacement: %v", name, err)
			}
		}
	})

	t.Run("failed_pair_wipes_unrelated_active_host", func(t *testing.T) {
		s, activeHost := attachmentTestStore(t, http.NotFound, true)
		_, _, activePath := seedAttachment(t, s, activeHost)

		hostKey, err := relaytransport.GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		gw := &pendingTestGateway{
			key:         hostKey,
			refusedCode: "INVITE_EXPIRED",
			apiHandler:  testTeamHubMux(0),
		}
		srv := gw.start(t)
		wsURL := "ws" + srv.URL[len("http"):]
		pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
			Version: 1,
			Name:    "Rejected Host",
			HostKey: relaytransport.EncodeKey(hostKey.Public),
			Invite:  "inv_rejected",
			LAN:     []string{wsURL},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.PairWithRelayURI(t.Context(), pairURI); err == nil {
			t.Fatal("expected rejected PairWithRelayURI to fail")
		}
		if snap := s.Snapshot(); snap.Phase != PhaseConnected {
			t.Fatalf("unrelated active host phase mutated to %q", snap.Phase)
		}
		if active, ok := s.cfg.ActiveHost(); !ok || active.ID != activeHost.ID {
			t.Fatalf("unrelated active host changed: %+v ok=%v", active, ok)
		}
		for _, name := range []string{activePath, activePath + ".part"} {
			if _, err := os.Stat(name); err != nil {
				t.Fatalf("failed PairWithRelayURI wiped unrelated active host attachment %s: %v", name, err)
			}
		}
	})
}

func TestUnpairHostCanceledClearsUnpairingGuardForDownloads(t *testing.T) {
	unpairEntered := make(chan struct{})
	releaseUnpair := make(chan struct{})
	defer close(releaseUnpair)
	content := []byte("still-connected-payload")
	s, h := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/companion/v1/unpair":
			close(unpairEntered)
			select {
			case <-r.Context().Done():
			case <-releaseUnpair:
			}
		case r.URL.Path == "/v0/document-versions/v_live/content":
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(content)))
			_, _ = w.Write(content)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}, true)

	unpairCtx, cancelUnpair := context.WithCancel(t.Context())
	unpairErrCh := make(chan error, 1)
	go func() {
		unpairErrCh <- s.UnpairHost(unpairCtx, h.ID)
	}()

	select {
	case <-unpairEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("UnpairHost did not reach remote unpair RPC")
	}
	cancelUnpair()

	select {
	case err := <-unpairErrCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled from UnpairHost, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("UnpairHost did not return after cancel")
	}

	if sess := s.OutboxSession(); !sess.Verified || !sess.Online {
		t.Fatalf("expected live verified session after canceled unpair, got %+v", sess)
	}
	a := api.MessageAttachment{
		DocumentVersionID: "v_live",
		Available:         true,
		SizeBytes:         int64(len(content)),
		SHA256:            fmt.Sprintf("%x", sha256.Sum256(content)),
	}
	done := make(chan AttachmentProgress, 1)
	if _, err := s.DownloadAttachment(t.Context(), a, func(p AttachmentProgress) {
		if p.State == "completed" || p.State == "failed" || p.State == "canceled" {
			done <- p
		}
	}); err != nil {
		t.Fatalf("DownloadAttachment deadlocked after canceled UnpairHost: %v", err)
	}
	select {
	case p := <-done:
		if p.State != "completed" {
			t.Fatalf("expected completed download, got %+v", p)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("download did not complete after canceled UnpairHost")
	}
}

func TestAttachmentCanceledDispatchWithoutJoinerAbortsBackgroundDownload(t *testing.T) {
	var requests atomic.Int32
	s, _ := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		fmt.Fprint(w, "data")
	}, true)
	a := api.MessageAttachment{
		DocumentVersionID: "solo-cancel",
		Available:         true,
		SizeBytes:         4,
		SHA256:            fmt.Sprintf("%x", sha256.Sum256([]byte("data"))),
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	lookup := func(files *cache.AttachmentFiles, run context.Context) (bool, error) {
		cancel()
		return files.Cached(run)
	}
	if _, err := s.downloadAttachment(ctx, a, func(AttachmentProgress) {}, lookup); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	s.mu.RLock()
	remaining := s.attachments.jobs[a.DocumentVersionID]
	s.mu.RUnlock()
	if remaining != nil {
		t.Fatalf("expected canceled solo job removed from map, got %+v", remaining)
	}
	s.Close()
	if got := requests.Load(); got != 0 {
		t.Fatalf("canceled solo dispatch leaked %d background HTTP requests", got)
	}
}

func TestAttachmentSetSuspendedDeferLockAndForcedLockEvent(t *testing.T) {
	t.Run("defer_lock_preserves_download", func(t *testing.T) {
		started, release := make(chan struct{}), make(chan struct{})
		content := []byte("background-transfer")
		s, _ := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(content)))
			_, _ = w.Write(content[:4])
			w.(http.Flusher).Flush()
			close(started)
			<-release
			_, _ = w.Write(content[4:])
		}, true)
		if err := s.SetBiometricPreference(true); err != nil {
			t.Fatal(err)
		}
		a := api.MessageAttachment{
			DocumentVersionID: "v_bg_defer",
			Available:         true,
			SizeBytes:         int64(len(content)),
			SHA256:            fmt.Sprintf("%x", sha256.Sum256(content)),
		}
		done := make(chan AttachmentProgress, 1)
		if _, err := s.DownloadAttachment(t.Context(), a, func(p AttachmentProgress) {
			if p.State == "completed" || p.State == "failed" || p.State == "canceled" {
				done <- p
			}
		}); err != nil {
			t.Fatal(err)
		}
		<-started
		s.SetSuspendedWithLock(true, false)
		if s.IsBiometricLocked() {
			t.Fatal("deferred-lock suspend unexpectedly forced biometric lock")
		}
		close(release)
		select {
		case p := <-done:
			if p.State != "completed" {
				t.Fatalf("expected completed download during deferred-lock suspend, got %+v", p)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("download did not complete during deferred-lock suspend")
		}
	})

	t.Run("forced_lock_emits_terminal_canceled_event", func(t *testing.T) {
		started := make(chan struct{})
		content := []byte("locked-transfer")
		s, _ := attachmentTestStore(t, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(content)))
			_, _ = w.Write(content[:4])
			w.(http.Flusher).Flush()
			close(started)
			<-r.Context().Done()
		}, true)
		if err := s.SetBiometricPreference(true); err != nil {
			t.Fatal(err)
		}
		a := api.MessageAttachment{
			DocumentVersionID: "v_bg_lock",
			Available:         true,
			SizeBytes:         int64(len(content)),
			SHA256:            fmt.Sprintf("%x", sha256.Sum256(content)),
		}
		done := make(chan AttachmentProgress, 1)
		if _, err := s.DownloadAttachment(t.Context(), a, func(p AttachmentProgress) {
			if p.State == "canceled" || p.State == "failed" || p.State == "completed" {
				done <- p
			}
		}); err != nil {
			t.Fatal(err)
		}
		<-started
		s.SetSuspended(true)
		if !s.IsBiometricLocked() {
			t.Fatal("expected forced suspend lock with BiometricLock enabled")
		}
		select {
		case p := <-done:
			if p.State != "canceled" || p.Code != "BIOMETRIC_LOCKED" {
				t.Fatalf("expected canceled/BIOMETRIC_LOCKED event, got %+v", p)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("forced biometric lock silently dropped active download with 0 terminal events")
		}
	})
}
