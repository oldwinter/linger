package state

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
)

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
