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
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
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
