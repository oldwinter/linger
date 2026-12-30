package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestVisionRecoveryManagedLoad exercises release and consent against a local managed backend.
func TestVisionRecoveryManagedLoad(t *testing.T) {
	for _, scenario := range []string{"confirm", "cancel", "unload-failed", "arbiter", "projector", "unsupported", "stale", "unrelated", "refresh-oom", "refresh-projector", "arbiter-text-only"} {
		t.Run(scenario, func(t *testing.T) {
			var loads, unloads, text, active, peak, cloud, drains atomic.Int32
			var skip, loading atomic.Bool
			midLoad := strings.HasPrefix(scenario, "refresh-")
			started, refreshed := make(chan struct{}), make(chan struct{})
			resume := sync.OnceFunc(func() { close(refreshed) })
			arb := newFakeArbiterGuard()
			draining, settle := make(chan struct{}), make(chan struct{})
			finish := sync.OnceFunc(func() { close(settle) })
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.URL.Path == "/health":
					_, _ = fmt.Fprint(w, `{"status":"ok"}`)
				case r.URL.Path == "/v1/models/status" || r.URL.Path == "/admin/api/models":
					if r.URL.Path == "/v1/models/status" && unloads.Load() > 0 && drains.Add(1) == 1 {
						close(draining)
						<-settle
						active.Add(-1)
					}
					_, _ = fmt.Fprintf(w, `{"models":[{"id":"qwen-vl","vision":true,"loaded":%t,"is_loading":%t,"context_length":32768}]}`, active.Load() > 0 && !loading.Load(), loading.Load())
				case strings.HasSuffix(r.URL.Path, "/settings"):
					if r.Method == http.MethodPut {
						var body map[string]any
						if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
							t.Error(err)
						}
						if v, ok := body["skip_vision_encoder"].(bool); ok && scenario != "unsupported" {
							skip.Store(v)
						}
					}
					_, _ = fmt.Fprintf(w, `{"skip_vision_encoder":%t}`, skip.Load())
				case strings.HasSuffix(r.URL.Path, "/unload"):
					unloads.Add(1)
					if scenario == "unload-failed" {
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
					w.WriteHeader(http.StatusAccepted)
				case strings.HasSuffix(r.URL.Path, "/load"):
					loads.Add(1)
					if r.ContentLength != 0 {
						t.Error("load carried a prompt or image")
					}
					if n := active.Add(1); n > peak.Load() {
						peak.Store(n)
					}
					if skip.Load() {
						text.Add(1)
						_, _ = fmt.Fprint(w, `{"status":"loaded"}`)
						return
					}
					if midLoad && loads.Load() == 1 {
						loading.Store(true)
						close(started)
						<-refreshed
						loading.Store(false)
					}
					w.WriteHeader(http.StatusServiceUnavailable)
					code := "metal_oom"
					if strings.HasSuffix(scenario, "projector") {
						code = "mmproj_load_failed"
					}
					if scenario == "unrelated" {
						code = "unavailable"
					}
					_, _ = fmt.Fprintf(w, `{"error":{"code":%q,"message":"private-target oom"}}`, code)
				case strings.Contains(r.URL.Path, "/completions") || strings.Contains(r.URL.Path, "/responses"):
					cloud.Add(1)
					w.WriteHeader(http.StatusInternalServerError)
				default:
					_, _ = fmt.Fprint(w, "{}")
				}
			}))
			defer srv.Close()
			backend := newManagedTestOMLXBackend(t, srv)
			lib := New(Options{StateDirectory: t.TempDir(), Backends: []LocalModelBackend{backend}, IdleSweepInterval: time.Hour})
			defer lib.Close()
			defer finish()
			defer resume()
			lib.Refresh(context.Background())
			snap := lib.Snapshot()
			if snap == nil || len(snap.Models) != 1 {
				t.Fatalf("catalog: %+v", snap)
			}
			id := snap.Models[0].ID
			denied := strings.HasPrefix(scenario, "arbiter")
			if scenario == "arbiter-text-only" {
				saveTextOnly(t, lib, id)
			}
			if denied {
				arb.admitErr = &fakeArbiterError{code: CodeMemoryArbiterInsufficientHeadroom}
			}
			lib.SetMemoryArbiter(arb)
			h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
			done := make(chan string, 1)
			go func() {
				refused, ok := lib.Act(context.Background(), Action{Name: ActionLoad, Model: id}, time.Now().Add(6*time.Second))
				if !ok || refused == nil {
					done <- "unexpected load success or timeout"
					return
				}
				done <- refused.Code
			}()
			if midLoad {
				select {
				case <-started:
				case <-time.After(5 * time.Second):
					t.Fatal("no in-flight load")
				}
				lib.Refresh(context.Background())
				if row := lib.Snapshot().Models[0]; row.State != "loading" {
					t.Fatalf("mid-load refresh returned %q", row.State)
				}
				resume()
			}
			if !denied && scenario != "unload-failed" && scenario != "unrelated" {
				select {
				case <-draining:
				case result := <-done:
					t.Fatalf("finished before drain: %s, loads=%d unloads=%d row=%+v", result, loads.Load(), unloads.Load(), snap.Models[0])
				case <-time.After(5 * time.Second):
					t.Fatal("drain did not start")
				}
				if len(lib.visionChoices()) != 0 || text.Load() != 0 || active.Load() != 1 || arb.activeGrants.Load() != 1 {
					t.Fatal("load ownership lost before drain")
				}
				finish()
			}
			if result := <-done; result != CodeLoadFailed && result != CodeMemoryArbiterInsufficientHeadroom {
				t.Fatal(result)
			}
			deadline := time.Now().Add(time.Second)
			for {
				lib.mu.Lock()
				held := lib.loadReservationHeldLocked(id)
				lib.mu.Unlock()
				if !held || time.Now().After(deadline) {
					break
				}
				time.Sleep(time.Millisecond)
			}
			view := reuseTestRequest(t, h, reuseRequest{Action: "pending"}, 200)
			if text.Load() != 0 || cloud.Load() != 0 || arb.activeGrants.Load() != 0 {
				t.Fatal("unexpected retry or leaked grant")
			}
			if scenario == "arbiter-text-only" {
				if len(view.Pending) != 0 || loads.Load() != 0 || unloads.Load() != 0 {
					t.Fatal("arbiter offered text mode for a text-only preset")
				}
				return
			}
			if scenario == "unload-failed" || scenario == "unrelated" {
				if len(view.Pending) != 0 {
					t.Fatal("unverified release offered a retry")
				}
				return
			}
			if active.Load() != 0 || len(view.Pending) != 1 || !view.Pending[0].Released || view.Pending[0].Token == "" {
				t.Fatalf("invalid release: %+v", view)
			}
			if scenario == "arbiter" {
				if unloads.Load() != 0 || loads.Load() != 0 {
					t.Fatal("arbiter denial touched backend")
				}
				arb.mu.Lock()
				arb.admitErr = nil
				arb.mu.Unlock()
			} else if unloads.Load() != 1 || arb.totalReleases.Load() != 1 {
				t.Fatal("missing unload or grant release")
			}
			if strings.HasSuffix(scenario, "projector") && view.Pending[0].Code != "vision_projector" {
				t.Fatal(view.Pending)
			}
			reuseTestRequest(t, h, reuseRequest{Action: "confirm", Token: "invalid"}, 409)
			req := reuseRequest{Action: "confirm", Token: view.Pending[0].Token}
			want := int32(1)
			status := 200
			if scenario == "stale" {
				active.Store(1)
				reuseTestRequest(t, h, req, 409)
				if text.Load() != 0 || loads.Load() != 1 || skip.Load() || cloud.Load() != 0 {
					t.Fatal("a stale offer replaced a live load")
				}
				return
			}
			if scenario == "cancel" {
				req.Action = "cancel"
				want = 0
			}
			if scenario == "unsupported" {
				status = 409
				want = 0
			}
			reuseTestRequest(t, h, req, status)
			req.Action = "confirm"
			reuseTestRequest(t, h, req, 409)
			if text.Load() != want || cloud.Load() != 0 || peak.Load() > 1 || active.Load() != want || len(lib.visionChoices()) != 0 {
				t.Fatalf("text=%d cloud=%d peak=%d active=%d loads=%d", text.Load(), cloud.Load(), peak.Load(), active.Load(), loads.Load())
			}
		})
	}
}

func saveTextOnly(t *testing.T, lib *Library, id string) {
	t.Helper()
	_, caps, err := lib.ResolveClampedPresetForModel(id)
	if err != nil || !caps.SupportsSkipVisionEncoder {
		t.Fatalf("missing vision support: %v", err)
	}
	skip := true
	if _, _, err := lib.PresetStore().Set(id, ModelPreset{SkipVisionEncoder: &skip}, caps); err != nil {
		t.Fatal(err)
	}
}

// TestVisionRecoveryInvalidation verifies capability and generation changes before and after an offer.
func TestVisionRecoveryInvalidation(t *testing.T) {
	for _, scenario := range []string{"unsupported-before", "unsupported-after", "text-only-after", "restart", "closed"} {
		t.Run(scenario, func(t *testing.T) {
			var loads atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/load") {
					loads.Add(1)
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = fmt.Fprint(w, `{"models":[{"id":"qwen-vl","vision":true,"loaded":false,"is_loading":false,"context_length":32768}]}`)
			}))
			defer srv.Close()
			b := newManagedTestOMLXBackend(t, srv)
			lib := New(Options{StateDirectory: t.TempDir(), Backends: []LocalModelBackend{b}, IdleSweepInterval: time.Hour})
			defer lib.Close()
			lib.Refresh(context.Background())
			snap := lib.Snapshot()
			if snap == nil || len(snap.Models) != 1 {
				t.Fatalf("catalog: %+v", snap)
			}
			id := snap.Models[0].ID
			disableVision := func() {
				lib.mu.Lock()
				lib.current.Models[0].Vision = false
				lib.current.Models[0].Capabilities = nil
				lib.mu.Unlock()
				_, caps, err := lib.ResolveClampedPresetForModel(id)
				if err != nil || caps.SupportsSkipVisionEncoder {
					t.Fatalf("expected unsupported preset: %v", err)
				}
			}
			if scenario == "unsupported-before" {
				disableVision()
			}
			lib.offerTextLoad(id, b, b.CurrentProcessGeneration(), "vision_memory")
			if scenario != "unsupported-before" {
				offers := lib.visionChoices()
				if len(offers) != 1 {
					t.Fatalf("expected one pending choice, got %d", len(offers))
				}
				switch scenario {
				case "restart":
					b.mu.Lock()
					b.processGeneration++
					b.mu.Unlock()
				case "closed":
					if err := b.Close(context.Background()); err != nil {
						t.Fatal(err)
					}
				default:
					if scenario == "text-only-after" {
						saveTextOnly(t, lib, id)
					} else {
						disableVision()
					}
					h := NewModelStorageHTTPHandler(ModelStorageOptions{Library: lib})
					reuseTestRequest(t, h, reuseRequest{Action: "confirm", Token: offers[0].Token}, http.StatusConflict)
				}
			}
			if len(lib.visionChoices()) != 0 || loads.Load() != 0 {
				t.Fatal("invalid choice remained visible or issued a load")
			}
			lib.mu.Lock()
			_, found := lib.visionOffers[id]
			lib.mu.Unlock()
			if found {
				t.Fatal("invalid offer was hidden but not removed")
			}
		})
	}
}
