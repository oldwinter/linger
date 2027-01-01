package state

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestV3R10_1OverlappingSidecarReadAcrossBiometricCycleNeverPublishesStaleReadiness(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		fromDrain bool
	}{
		{name: "prior-reconnect-drain", fromDrain: true},
		{name: "prior-unlock", fromDrain: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			srv, err := testutil.NewFakeServer(false)
			if err != nil {
				t.Fatalf("NewFakeServer: %v", err)
			}
			t.Cleanup(srv.Close)

			var postCount atomic.Int32
			origHandler := srv.Server.Config.Handler
			srv.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/messages" {
					postCount.Add(1)
				}
				origHandler.ServeHTTP(w, r)
			})

			dataDir := t.TempDir()
			cfg := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
			st := NewAppStore(Options{ConfigStore: cfg, DataDir: dataDir, CacheOpener: cache.NewFastTestOpener()})
			t.Cleanup(st.Close)

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			if _, err := st.LoginDirect(ctx, srv.URL, "alex@linger.dev", "linger-pass", true); err != nil {
				t.Fatalf("LoginDirect: %v", err)
			}
			waitInitialConnectSettled(t, ctx, st)
			if err := cfg.SetPreferences(config.AppPreferences{BiometricLock: true}); err != nil {
				t.Fatalf("SetPreferences BiometricLock: %v", err)
			}

			scope := st.OutboxSession().Scope
			st.SetOnline(false)
			if _, err := st.SendMessage(ctx, "room_general", "overlapping sidecar read payload", nil, nil); err != nil {
				t.Fatalf("offline SendMessage: %v", err)
			}

			metaPath := filepath.Join(dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
			if err := os.MkdirAll(filepath.Dir(metaPath), 0o700); err != nil {
				t.Fatalf("MkdirAll: %v", err)
			}
			if err := os.WriteFile(metaPath, []byte(`{}`), 0o600); err != nil {
				t.Fatalf("WriteFile valid meta: %v", err)
			}

			metaReadPaused := make(chan struct{})
			releaseOldRead := make(chan struct{})
			freeOldRead := sync.OnceFunc(func() { close(releaseOldRead) })
			t.Cleanup(freeOldRead)

			var (
				failNextRead       atomic.Bool
				pauseAfterMetaRead atomic.Bool
				pauseOnce          sync.Once
			)
			st.mu.Lock()
			st.testReadSidecarFile = func(p string) ([]byte, error) {
				if failNextRead.Load() && strings.HasSuffix(p, ".pending-meta.json") {
					return nil, errors.New("transient EACCES priming unread meta")
				}
				raw, rErr := os.ReadFile(p)
				if rErr == nil && pauseAfterMetaRead.Load() && strings.HasSuffix(p, ".pending-meta.json") {
					pauseOnce.Do(func() {
						close(metaReadPaused)
						select {
						case <-releaseOldRead:
						case <-ctx.Done():
						}
					})
				}
				return raw, rErr
			}
			st.mu.Unlock()

			oldDone := make(chan struct{})
			if tc.fromDrain {
				// Leave meta readiness false across an initial lock/unlock so the
				// reconnect drain itself performs the sidecar read.
				failNextRead.Store(true)
				st.SetBiometricLocked(true)
				st.SetBiometricLocked(false)
				failNextRead.Store(false)

				pauseAfterMetaRead.Store(true)
				go func() {
					defer close(oldDone)
					st.SetOnline(true)
					_, _ = st.DrainMessageOutbox(ctx)
				}()
			} else {
				// Start from locked state so prior unlock initiates the sidecar read.
				st.SetSuspended(true)
				st.SetSuspended(false)

				pauseAfterMetaRead.Store(true)
				go func() {
					defer close(oldDone)
					st.SetBiometricLocked(false)
				}()
			}

			select {
			case <-metaReadPaused:
			case <-ctx.Done():
				t.Fatalf("timed out waiting for %s to pause after os.ReadFile(meta)", tc.name)
			}
			pauseAfterMetaRead.Store(false)

			// Auto-suspend concurrently, wait for lock, truncate meta to 0 bytes,
			// resume, start unlock, wait for unlocked state, then release old read!
			suspendDone := make(chan struct{})
			go func() {
				defer close(suspendDone)
				st.SetSuspended(true)
			}()
			deadline := time.Now().Add(3 * time.Second)
			for !st.IsBiometricLocked() {
				if time.Now().After(deadline) {
					t.Fatal("timed out waiting for concurrent auto-suspend biometric lock")
				}
				time.Sleep(time.Millisecond)
			}

			if err := os.WriteFile(metaPath, []byte{}, 0o600); err != nil {
				t.Fatalf("truncate meta to 0 bytes: %v", err)
			}

			st.SetSuspended(false)
			unlockDone := make(chan struct{})
			go func() {
				defer close(unlockDone)
				st.SetBiometricLocked(false)
			}()
			deadline = time.Now().Add(3 * time.Second)
			for st.IsBiometricLocked() {
				if time.Now().After(deadline) {
					t.Fatal("timed out waiting for unlocked state before releasing stale read")
				}
				time.Sleep(time.Millisecond)
			}

			// Release the stale pre-suspend read that already read valid `{}`!
			freeOldRead()

			for _, ch := range []chan struct{}{oldDone, suspendDone, unlockDone} {
				select {
				case <-ch:
				case <-ctx.Done():
					t.Fatal("timed out waiting for overlapping goroutines to settle")
				}
			}

			st.SetOnline(true)
			sent, drainErr := st.DrainMessageOutbox(ctx)
			if sent != 0 || drainErr == nil {
				t.Fatalf("V3-R10-F1 regression (%s): post-unlock drain did not fail closed on 0-byte meta (sent=%d err=%v)", tc.name, sent, drainErr)
			}
			if got := postCount.Load(); got != 0 {
				t.Fatalf("V3-R10-F1 regression (%s): stale overlapping read allowed POST despite 0-byte meta: postCount=%d", tc.name, got)
			}
			info, statErr := os.Stat(metaPath)
			if statErr != nil {
				t.Fatalf("V3-R10-F1 regression (%s): stale overlapping read deleted 0-byte meta: %v", tc.name, statErr)
			}
			if info.Size() != 0 {
				t.Fatalf("V3-R10-F1 regression (%s): expected intact 0-byte meta, got size=%d", tc.name, info.Size())
			}
		})
	}
}
