package localmodels

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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

	// StartStartupRestore must run asynchronously, record the blocked remote Kit
	// attempt on a fresh counter/ledger, evict any cached remoteLoad, and make
	// zero outbound requests.
	var startupRestoreHits atomic.Int32
	countingClient := &KitClient{
		origin: remoteOrigin,
		token:  token,
		http: &http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				startupRestoreHits.Add(1)
				return nil, errors.New("outbound request must not execute under airgap")
			}),
		},
	}
	lib.mu.Lock()
	lib.remote[remoteSelector] = &remoteLoad{
		spec:     DirectPiModelSpec{kit: countingClient, libraryID: testModel, Provider: remoteProv, PiModel: remoteSelector, BaseURL: remoteOrigin + "/v1"},
		instance: &PiModelInstance{testModel, remoteSelector, remoteOrigin + "/v1"},
	}
	lib.mu.Unlock()
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	lib.StartStartupRestore(t.Context(), RestoreOptions{})
	waitFor(t, "startup restore airgap block", func() bool {
		return airgap.BlockedCount() > 0 && len(networkactivity.Device.Snapshot("")) > 0 && lib.remoteFor(remoteSelector) == nil
	})
	lib.Close()
	if startupRestoreHits.Load() != 0 {
		t.Fatalf("expected 0 outbound transport hits during StartStartupRestore, got %d", startupRestoreHits.Load())
	}
	if airgap.BlockedCount() == 0 {
		t.Fatal("expected StartStartupRestore to record blocked attempt in airgap.BlockedCount()")
	}
	events := networkactivity.Device.Snapshot("")
	if len(events) == 0 {
		t.Fatal("expected StartStartupRestore to record blocked_by_airgap event in networkactivity.Device")
	}
	for _, ev := range events {
		if ev.State != "blocked" || ev.Boundary != "blocked" || ev.Reason != networkactivity.ReasonBlockedByAirgap || ev.Sent != 0 || ev.Received != 0 || ev.Source != "model" || ev.Kind != "remote_kit" {
			t.Fatalf("unexpected networkactivity event during StartStartupRestore: %+v", ev)
		}
	}
	if lib.remoteFor(remoteSelector) != nil {
		t.Fatal("expected StartStartupRestore not to populate blocked remoteLoad")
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

func TestRemoteSpecAndOffersChatPreserveAirgapBlocked(t *testing.T) {
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test-restore", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	token := strings.Repeat("s", 43)
	remoteOrigin := "https://remote-kit.example.com"

	_, _ = airgap.SetEnabled(false, "test-off", false)
	c, err := NewKitClient(remoteOrigin, token)
	if err != nil {
		t.Fatalf("NewKitClient(remoteOrigin): %v", err)
	}
	defer c.Close()

	// Toggle Air-Gapped Mode on after the client was constructed.
	_, _ = airgap.SetEnabled(true, "test-on", false)

	// 1. remoteSpec must preserve airgap.ErrBlocked rather than swallowing it.
	if _, err := c.remoteSpec(t.Context(), testModel, false, false); !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("remoteSpec under airgap err = %v, want airgap.ErrBlocked", err)
	}

	// 2. offersChat must preserve airgap.ErrBlocked rather than returning (false, nil).
	ok, err := c.offersChat(t.Context(), DirectPiModelSpec{libraryID: testModel})
	if ok || !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("offersChat under airgap = (%v, %v), want (false, airgap.ErrBlocked)", ok, err)
	}

	// 3. Mid-flight toggle between remoteClient and remoteSpec inside ensureRemoteKit:
	// seed a cached remote client whose transport simulates airgap turning on right
	// as /v1/runtimes/<id> executes, and verify ensureRemoteKit surfaces
	// LocalModelLoadError{Code: AIRGAP_CLOUD_MODEL_BLOCKED} and evicts the cache.
	_, _ = airgap.SetEnabled(false, "test-off-midflight", false)
	state := t.TempDir()
	prov := remoteProvider(remoteOrigin, testModel)
	selector := prov + "/" + testModel
	if err := writePrivateJSON(connectionPath(state, prov), remoteConnection{Origin: remoteOrigin, Token: token}); err != nil {
		t.Fatalf("write connection: %v", err)
	}
	midClient := &KitClient{
		origin: remoteOrigin,
		token:  token,
		http: &http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				_, _ = airgap.SetEnabled(true, "test-midflight-on", false)
				return nil, airgap.ErrBlocked
			}),
		},
	}
	lib := New(Options{StateDirectory: state})
	defer lib.Close()
	lib.mu.Lock()
	lib.remote[selector] = &remoteLoad{
		spec:     DirectPiModelSpec{kit: midClient, libraryID: testModel, Provider: prov, PiModel: selector, BaseURL: remoteOrigin + "/v1"},
		instance: &PiModelInstance{testModel, selector, remoteOrigin + "/v1"},
	}
	lib.mu.Unlock()

	err = lib.EnsureLoaded(t.Context(), selector)
	if !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("mid-flight EnsureLoaded err = %v, want airgap.ErrBlocked", err)
	}
	var loadErr *LocalModelLoadError
	if !errors.As(err, &loadErr) || loadErr.Code != airgap.ErrorCodeCloudModelBlocked {
		t.Fatalf("mid-flight loadErr = %+v, want code %s", loadErr, airgap.ErrorCodeCloudModelBlocked)
	}
	if lib.remoteFor(selector) != nil {
		t.Fatal("expected mid-flight airgap block to evict cached remoteLoad")
	}
}

func TestNewKitClientAndRemoteAudioDoNotGrowAirgapTransports(t *testing.T) {
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test-restore", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})
	_, _ = airgap.SetEnabled(false, "test-off", false)

	token := strings.Repeat("a", 43)
	var audioHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path == kitASR+"/status" {
			audioHits.Add(1)
			_, _ = w.Write([]byte(`{"schema":"localmodels.speech-status/v1","models":[]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	// Warm the single shared KitClient transport once before measuring growth.
	warm, err := NewKitClient(srv.URL, token)
	if err != nil {
		t.Fatalf("warm NewKitClient: %v", err)
	}
	warm.Close()

	state := t.TempDir()
	prov := remoteProvider(srv.URL, testModel)
	selector := prov + "/" + testModel
	if err := writePrivateJSON(connectionPath(state, prov), remoteConnection{Origin: srv.URL, Token: token}); err != nil {
		t.Fatalf("write remote connection: %v", err)
	}
	if err := writePrivateJSON(filepath.Join(state, "model-source.json"), storedModelSourceFile{
		Schema:       "localmodels.model-source/v1",
		Mode:         "local",
		Runtime:      "pi",
		RuntimeModel: selector,
		RemoteKit:    true,
		RemoteAudio:  true,
	}); err != nil {
		t.Fatalf("write model-source.json: %v", err)
	}
	lib := New(Options{StateDirectory: state})
	defer lib.Close()
	transport := audioTransport{
		library: lib,
		failure: func(code, msg string) error { return fmt.Errorf("%s: %s", code, msg) },
	}

	runtime.GC()
	before := airgap.RegisteredTransportCount()
	clients := make([]*KitClient, 0, 64)
	for range 32 {
		c, err := NewKitClient(srv.URL, token)
		if err != nil {
			t.Fatalf("NewKitClient loop: %v", err)
		}
		c.Close()
		clients = append(clients, c)

		// Exercise remote audio-only paths where lib.remote[selector] is nil.
		ac, err := transport.prepareAudio(t.Context())
		if err != nil || ac == nil {
			t.Fatalf("prepareAudio loop = (%v, %v)", ac, err)
		}
		clients = append(clients, ac)
		if _, _, err := lib.remoteAudioStatus(t.Context(), selector, kitASR); err != nil {
			t.Fatalf("remoteAudioStatus loop: %v", err)
		}
	}
	if got := airgap.RegisteredTransportCount(); got > before {
		t.Fatalf("airgap.RegisteredTransportCount grew from %d to %d across 32 KitClient/audio iterations", before, got)
	}
	runtime.KeepAlive(clients)
	if audioHits.Load() != 32 {
		t.Fatalf("remoteAudioStatus hits = %d, want 32", audioHits.Load())
	}

	// Verify Air-Gapped Mode still blocks non-loopback KitClient created earlier.
	remoteClient, err := NewKitClient("https://remote-kit.example.com", token)
	if err != nil {
		t.Fatalf("NewKitClient(remote): %v", err)
	}
	defer remoteClient.Close()
	_, _ = airgap.SetEnabled(true, "test-on", false)
	if _, err := remoteClient.Runtimes(t.Context()); !errors.Is(err, airgap.ErrBlocked) {
		t.Fatalf("remoteClient.Runtimes under airgap = %v, want airgap.ErrBlocked", err)
	}
}

func TestRemoteKitAcquireUseCheckedRevalidatesAcrossPreemption(t *testing.T) {
	prev := airgap.Enabled()
	t.Cleanup(func() {
		_, _ = airgap.SetEnabled(prev, "test-restore", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	})

	token := strings.Repeat("k", 43)
	assertNoLeaseLeak := func(t *testing.T, lib *Library, selector string) {
		t.Helper()
		lib.mu.Lock()
		defer lib.mu.Unlock()
		active := 0
		if act := lib.activity[selector]; act != nil {
			active = act.activeLeases
		}
		if active != 0 || lib.prefetchUserPreempt != 0 {
			t.Fatalf("lease leak after rejection: activeLeases=%d prefetchUserPreempt=%d", active, lib.prefetchUserPreempt)
		}
	}

	seedRemote := func(t *testing.T, origin string, withLocalSnapshot bool) (*Library, string, *KitClient) {
		t.Helper()
		prov := remoteProvider(origin, testModel)
		selector := prov + "/" + testModel
		client, err := NewKitClient(origin, token)
		if err != nil {
			t.Fatalf("NewKitClient(%s): %v", origin, err)
		}
		t.Cleanup(client.Close)
		lib := New(Options{StateDirectory: t.TempDir()})
		t.Cleanup(lib.Close)
		lib.mu.Lock()
		if withLocalSnapshot {
			lib.current = &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:       "other-local-model",
						PiModel:  "localmodels-lib-other/other",
						State:    "loaded",
						Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:41001/v1"},
					},
				},
			}
		}
		lib.remote[selector] = &remoteLoad{
			spec: DirectPiModelSpec{
				kit:       client,
				libraryID: testModel,
				Provider:  prov,
				PiModel:   selector,
				BaseURL:   origin + "/v1",
			},
			instance: &PiModelInstance{testModel, selector, origin + "/v1"},
		}
		lib.mu.Unlock()
		return lib, selector, client
	}

	for _, withLocalSnapshot := range []bool{true, false} {
		name := "healthy_preempt_nil_snapshot"
		if withLocalSnapshot {
			name = "healthy_preempt_with_other_local_snapshot"
		}
		t.Run(name, func(t *testing.T) {
			_, _ = airgap.SetEnabled(false, "test-airgap-off", false)
			lib, selector, _ := seedRemote(t, "http://127.0.0.1:41990", withLocalSnapshot)
			var preempted atomic.Int32
			lib.mu.Lock()
			lib.idlePreempt[selector] = []*idleWarmupHandle{{
				cancel: func() { preempted.Add(1) },
			}}
			lib.mu.Unlock()

			leased, release, ok := lib.AcquireUseChecked(selector)
			if !ok || leased != selector {
				release()
				t.Fatalf("AcquireUseChecked(%s) = (%q, %v), want (%q, true)", name, leased, ok, selector)
			}
			if preempted.Load() != 1 {
				release()
				t.Fatalf("expected 1 preempt cancel, got %d", preempted.Load())
			}
			lib.mu.Lock()
			active := lib.activity[selector].activeLeases
			preemptCount := lib.prefetchUserPreempt
			lib.mu.Unlock()
			if active != 1 || preemptCount != 1 {
				release()
				t.Fatalf("unexpected active lease counts: active=%d prefetchUserPreempt=%d", active, preemptCount)
			}
			release()
			assertNoLeaseLeak(t, lib, selector)
		})
	}

	for _, withLocalSnapshot := range []bool{true, false} {
		name := "evicted_during_preempt_nil_snapshot"
		if withLocalSnapshot {
			name = "evicted_during_preempt_with_local_snapshot"
		}
		t.Run(name, func(t *testing.T) {
			_, _ = airgap.SetEnabled(false, "test-airgap-off", false)
			lib, selector, _ := seedRemote(t, "http://127.0.0.1:41991", withLocalSnapshot)
			lib.mu.Lock()
			lib.idlePreempt[selector] = []*idleWarmupHandle{{
				cancel: func() {
					lib.mu.Lock()
					delete(lib.remote, selector)
					lib.mu.Unlock()
				},
			}}
			lib.mu.Unlock()

			if leased, release, ok := lib.AcquireUseChecked(selector); ok || leased != "" {
				release()
				t.Fatalf("AcquireUseChecked after remote eviction = (%q, %v), want (\"\", false)", leased, ok)
			}
			assertNoLeaseLeak(t, lib, selector)
		})
	}

	t.Run("replaced_during_preempt_nil_snapshot", func(t *testing.T) {
		_, _ = airgap.SetEnabled(false, "test-airgap-off", false)
		lib, selector, client := seedRemote(t, "http://127.0.0.1:41992", false)
		prov, _, _ := strings.Cut(selector, "/")
		lib.mu.Lock()
		lib.idlePreempt[selector] = []*idleWarmupHandle{{
			cancel: func() {
				lib.mu.Lock()
				lib.remote[selector] = &remoteLoad{
					spec: DirectPiModelSpec{
						kit:       client,
						libraryID: testModel,
						Provider:  prov,
						PiModel:   selector,
						BaseURL:   "http://127.0.0.1:41992/v1",
					},
					instance: &PiModelInstance{testModel, selector, "http://127.0.0.1:41992/v1"},
				}
				lib.mu.Unlock()
			},
		}}
		lib.mu.Unlock()

		if leased, release, ok := lib.AcquireUseChecked(selector); ok || leased != "" {
			release()
			t.Fatalf("AcquireUseChecked after remote replacement = (%q, %v), want (\"\", false)", leased, ok)
		}
		assertNoLeaseLeak(t, lib, selector)
	})

	t.Run("airgap_enabled_during_preempt_fails_closed", func(t *testing.T) {
		_, _ = airgap.SetEnabled(false, "test-airgap-off", false)
		lib, selector, _ := seedRemote(t, "https://remote-kit.example.com", false)
		lib.mu.Lock()
		lib.idlePreempt[selector] = []*idleWarmupHandle{{
			cancel: func() {
				_, _ = airgap.SetEnabled(true, "test-airgap-mid-preempt", false)
			},
		}}
		lib.mu.Unlock()

		if leased, release, ok := lib.AcquireUseChecked(selector); ok || leased != "" {
			release()
			t.Fatalf("AcquireUseChecked when airgap turned on mid-preempt = (%q, %v), want (\"\", false)", leased, ok)
		}
		assertNoLeaseLeak(t, lib, selector)
	})
}
