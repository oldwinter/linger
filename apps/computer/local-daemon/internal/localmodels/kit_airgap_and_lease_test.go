package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func newTestRemoteKitServer(t *testing.T, token string, offline *atomic.Bool) *httptest.Server {
	t.Helper()
	fixture, err := os.ReadFile(filepath.Join("testdata", "model-runtime-v1.json"))
	if err != nil {
		t.Fatalf("read model-runtime-v1.json: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token || (offline != nil && offline.Load()) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/runtimes/" + testModel, "/v1/runtimes":
			_, _ = fmt.Fprintf(w, `{"schema":"localmodels.runtimes/v1","models":[%s]}`, string(fixture))
		case "/v1/models":
			_, _ = fmt.Fprintf(w, `{"data":[{"id":%q,"instance_id":%q}]}`, testModel, testLoadID)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestKitClientAndEnsureRemoteKitAirgapFailClosedAndLoopbackAllowed(t *testing.T) {
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test-restore", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	token := strings.Repeat("r", 43)
	remoteOrigin := "https://remote-kit.example.com"
	remoteProv := remoteProvider(remoteOrigin, testModel)
	remoteSelector := remoteProv + "/" + testModel

	// Create a client before Air-Gapped Mode is enabled so we also prove
	// pre-existing clients fail closed once Air-Gapped Mode turns on.
	_, _ = airgap.SetEnabled(false, "test-setup", false)
	preExisting, err := NewKitClient(remoteOrigin, token)
	if err != nil {
		t.Fatalf("NewKitClient(remoteOrigin) with airgap off failed: %v", err)
	}
	defer preExisting.Close()
	preExisting.management = token

	// Start a real loopback Kit server to prove loopback stays allowed under airgap.
	loopbackServer := newTestRemoteKitServer(t, token, nil)

	// Enable Air-Gapped Mode.
	_, _ = airgap.SetEnabled(true, "test-airgap-on", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")

	// 1. NewKitClient must fail closed for non-loopback origin without dialing.
	if c, err := NewKitClient(remoteOrigin, token); !errors.Is(err, airgap.ErrBlocked) || c != nil {
		t.Fatalf("NewKitClient(remoteOrigin) under airgap = (%v, %v), want (nil, airgap.ErrBlocked)", c, err)
	}

	// 2. Pre-existing remote KitClient must fail closed on request, manage, and postAudio.
	if _, err := preExisting.Runtimes(t.Context()); !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("preExisting.Runtimes() under airgap err = %v, want airgap.ErrBlocked", err)
	}
	if resp, err := preExisting.manage(t.Context(), http.MethodGet, "/v1/jobs/1/events", "", nil); !errors.Is(err, airgap.ErrBlocked) {
		if resp != nil {
			_ = resp.Body.Close()
		}
		t.Fatalf("preExisting.manage() under airgap err = %v, want airgap.ErrBlocked", err)
	}
	if resp, err := preExisting.postAudio(t.Context(), kitTTS, "application/json", []byte(`{}`), false, nil); !errors.Is(err, airgap.ErrBlocked) {
		if resp != nil {
			_ = resp.Body.Close()
		}
		t.Fatalf("preExisting.postAudio() under airgap err = %v, want airgap.ErrBlocked", err)
	}

	// 3. ensureRemoteKit / EnsureLoaded / IsLoadedHealthy must fail closed for a
	// saved non-loopback remote Kit and evict any previously cached remoteLoad.
	state := t.TempDir()
	if err := writePrivateJSON(connectionPath(state, remoteProv), remoteConnection{Origin: remoteOrigin, Token: token}); err != nil {
		t.Fatalf("write remote connection: %v", err)
	}
	if err := writePrivateJSON(filepath.Join(state, "model-source.json"), storedModelSourceFile{
		Schema:       "localmodels.model-source/v1",
		Mode:         "local",
		Runtime:      "pi",
		RuntimeModel: remoteSelector,
		RemoteKit:    true,
	}); err != nil {
		t.Fatalf("write model-source.json: %v", err)
	}
	lib := New(Options{StateDirectory: state})
	defer lib.Close()

	// Seed a stale cached remote load to simulate airgap toggled on mid-session.
	lib.mu.Lock()
	lib.remote[remoteSelector] = &remoteLoad{
		spec:     DirectPiModelSpec{kit: preExisting, libraryID: testModel, Provider: remoteProv, PiModel: remoteSelector, BaseURL: remoteOrigin + "/v1"},
		instance: &PiModelInstance{testModel, remoteSelector, remoteOrigin + "/v1"},
	}
	lib.mu.Unlock()

	if binding := lib.ResolvePiModel(remoteSelector); binding.Engine != "" {
		t.Fatalf("ResolvePiModel(remoteSelector) under airgap leaked Engine=%q", binding.Engine)
	}
	err = lib.EnsureLoaded(t.Context(), remoteSelector)
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("EnsureLoaded(remoteSelector) under airgap err = %v, want airgap.ErrBlocked", err)
	}
	var loadErr *LocalModelLoadError
	if !errors.As(err, &loadErr) || loadErr.Code != airgap.ErrorCodeCloudModelBlocked {
		t.Fatalf("EnsureLoaded(remoteSelector) loadErr = %+v, want code %s", loadErr, airgap.ErrorCodeCloudModelBlocked)
	}
	if lib.remoteFor(remoteSelector) != nil {
		t.Fatal("expected blocked ensureRemoteKit to evict prior cached remoteLoad")
	}
	if lib.IsLoadedHealthy(t.Context(), remoteSelector) {
		t.Fatal("expected IsLoadedHealthy(remoteSelector) == false under airgap")
	}

	// StartStartupRestore must complete cleanly without dialing the blocked remote Kit.
	lib.StartStartupRestore(t.Context(), RestoreOptions{})
	if airgap.BlockedCount() == 0 {
		t.Fatal("expected airgap.BlockedCount() > 0")
	}
	events := networkactivity.Device.Snapshot("")
	if len(events) == 0 {
		t.Fatal("expected blocked_by_airgap events in networkactivity.Device")
	}

	// 4. Local loopback Kit must continue working normally under Air-Gapped Mode.
	loopbackClient, err := NewKitClient(loopbackServer.URL, token)
	if err != nil {
		t.Fatalf("NewKitClient(loopback) under airgap failed: %v", err)
	}
	defer loopbackClient.Close()
	runtimes, err := loopbackClient.Runtimes(t.Context())
	if err != nil || len(runtimes) != 1 || runtimes[0].ModelID != testModel {
		t.Fatalf("loopbackClient.Runtimes() under airgap = (%+v, %v)", runtimes, err)
	}

	loopbackState := t.TempDir()
	loopbackProv := remoteProvider(loopbackServer.URL, testModel)
	loopbackSelector := loopbackProv + "/" + testModel
	if err := writePrivateJSON(connectionPath(loopbackState, loopbackProv), remoteConnection{Origin: loopbackServer.URL, Token: token}); err != nil {
		t.Fatalf("write loopback connection: %v", err)
	}
	loopbackLib := New(Options{StateDirectory: loopbackState})
	defer loopbackLib.Close()
	if err := loopbackLib.EnsureLoaded(t.Context(), loopbackSelector); err != nil {
		t.Fatalf("EnsureLoaded(loopbackKit) under airgap failed: %v", err)
	}
	if !loopbackLib.IsLoadedHealthy(t.Context(), loopbackSelector) {
		t.Fatal("expected IsLoadedHealthy(loopbackKit) == true under airgap")
	}
}

func TestRemoteKitIdleUnloadLeaseAndReadiness(t *testing.T) {
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test-restore", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})
	_, _ = airgap.SetEnabled(false, "test-airgap-off", false)

	token := strings.Repeat("k", 43)
	var offline atomic.Bool
	srv := newTestRemoteKitServer(t, token, &offline)

	state := t.TempDir()
	prov := remoteProvider(srv.URL, testModel)
	selector := prov + "/" + testModel
	unknownSelector := remoteProvider("https://unconfigured.example.com", testModel) + "/" + testModel

	lib := New(Options{StateDirectory: state})
	defer lib.Close()

	// 1. Unconfigured remote selector: cannot wake, not ready, cannot acquire lease.
	if lib.CanWakeModel(unknownSelector) {
		t.Fatal("expected CanWakeModel == false for unconfigured remote selector")
	}
	if lib.IsModelLoadedReady(unknownSelector) {
		t.Fatal("expected IsModelLoadedReady == false for unconfigured remote selector")
	}
	if leased, rel, ok := lib.AcquireUseChecked(unknownSelector); ok || leased != "" {
		rel()
		t.Fatalf("expected AcquireUseChecked == false for unconfigured selector, got (%q, %v)", leased, ok)
	}

	// 2. Configured on disk but not yet connected (or server unavailable):
	// CanWakeModel is true (probeable), IsModelLoadedReady & AcquireUseChecked are false.
	if err := writePrivateJSON(connectionPath(state, prov), remoteConnection{Origin: srv.URL, Token: token}); err != nil {
		t.Fatalf("write connection: %v", err)
	}
	if !lib.CanWakeModel(selector) {
		t.Fatal("expected CanWakeModel == true for configured loopback remote selector")
	}
	if lib.IsModelLoadedReady(selector) {
		t.Fatal("expected IsModelLoadedReady == false before ensureRemoteKit")
	}
	if leased, rel, ok := lib.AcquireUseChecked(selector); ok || leased != "" {
		rel()
		t.Fatalf("expected AcquireUseChecked == false before ensureRemoteKit, got (%q, %v)", leased, ok)
	}

	// 3. Connected & healthy after EnsureLoaded: wake, ready, and lease all succeed.
	if err := lib.EnsureLoaded(t.Context(), selector); err != nil {
		t.Fatalf("EnsureLoaded(loopback remote Kit): %v", err)
	}
	if !lib.CanWakeModel(selector) || !lib.IsModelLoadedReady(selector) {
		t.Fatalf("expected CanWakeModel && IsModelLoadedReady == true after EnsureLoaded")
	}
	leased, release, ok := lib.AcquireUseChecked(selector)
	if !ok || leased != selector {
		t.Fatalf("AcquireUseChecked(selector) = (%q, %v), want (%q, true)", leased, ok, selector)
	}
	lib.mu.Lock()
	activeBefore := lib.activity[selector].activeLeases
	lib.mu.Unlock()
	if activeBefore != 1 {
		t.Fatalf("activeLeases = %d, want 1", activeBefore)
	}
	release()
	release() // idempotent
	lib.mu.Lock()
	activeAfter := lib.activity[selector].activeLeases
	lib.mu.Unlock()
	if activeAfter != 0 {
		t.Fatalf("activeLeases after release = %d, want 0", activeAfter)
	}

	// 4. Loopback remote Kit remains wakeable, ready, and leasable under Air-Gapped Mode.
	_, _ = airgap.SetEnabled(true, "test-airgap-on", false)
	if !lib.CanWakeModel(selector) || !lib.IsModelLoadedReady(selector) {
		t.Fatal("expected loopback remote Kit to remain ready under Air-Gapped Mode")
	}
	if leased, rel, ok := lib.AcquireUseChecked(selector); !ok || leased != selector {
		t.Fatalf("expected loopback remote Kit lease to succeed under Air-Gapped Mode, got (%q, %v)", leased, ok)
	} else {
		rel()
	}

	// 5. Non-loopback remote Kit under Air-Gapped Mode: CanWakeModel, IsModelLoadedReady,
	// and AcquireUseChecked MUST all fail closed even if previously cached in l.remote.
	_, _ = airgap.SetEnabled(false, "test-airgap-off-seed", false)
	remoteOrigin := "https://remote-kit.example.com"
	remoteProv := remoteProvider(remoteOrigin, testModel)
	remoteSelector := remoteProv + "/" + testModel
	remoteClient, err := NewKitClient(remoteOrigin, token)
	if err != nil {
		t.Fatalf("NewKitClient(remoteOrigin): %v", err)
	}
	defer remoteClient.Close()
	if err := writePrivateJSON(connectionPath(state, remoteProv), remoteConnection{Origin: remoteOrigin, Token: token}); err != nil {
		t.Fatalf("write remote connection: %v", err)
	}
	lib.mu.Lock()
	lib.remote[remoteSelector] = &remoteLoad{
		spec:     DirectPiModelSpec{kit: remoteClient, libraryID: testModel, Provider: remoteProv, PiModel: remoteSelector, BaseURL: remoteOrigin + "/v1"},
		instance: &PiModelInstance{testModel, remoteSelector, remoteOrigin + "/v1"},
	}
	lib.mu.Unlock()

	_, _ = airgap.SetEnabled(true, "test-airgap-on-remote", false)
	if lib.CanWakeModel(remoteSelector) {
		t.Fatal("expected CanWakeModel == false for non-loopback remote Kit under airgap")
	}
	if lib.IsModelLoadedReady(remoteSelector) {
		t.Fatal("expected IsModelLoadedReady == false for non-loopback remote Kit under airgap")
	}
	if leased, rel, ok := lib.AcquireUseChecked(remoteSelector); ok || leased != "" {
		rel()
		t.Fatalf("expected AcquireUseChecked == false for non-loopback remote Kit under airgap, got (%q, %v)", leased, ok)
	}

	// 6. Remote server goes offline: EnsureLoaded fails and evicts l.remote,
	// so IsModelLoadedReady and AcquireUseChecked return false.
	_, _ = airgap.SetEnabled(false, "test-airgap-off-offline", false)
	offline.Store(true)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if err := lib.EnsureLoaded(ctx, selector); err == nil {
		t.Fatal("expected EnsureLoaded to fail when remote Kit server is offline")
	}
	if lib.IsModelLoadedReady(selector) {
		t.Fatal("expected IsModelLoadedReady == false after remote Kit went offline")
	}
	if leased, rel, ok := lib.AcquireUseChecked(selector); ok || leased != "" {
		rel()
		t.Fatalf("expected AcquireUseChecked == false after remote Kit went offline, got (%q, %v)", leased, ok)
	}
}
