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
	for _, scenario := range []string{"confirm", "cancel", "unload-failed", "arbiter", "projector", "unsupported", "stale", "unrelated"} {
		t.Run(scenario, func(t *testing.T) {
			var loads, unloads, text, active, peak, cloud, drains atomic.Int32
			var skip atomic.Bool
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
					_, _ = fmt.Fprintf(w, `{"models":[{"id":"qwen-vl","vision":true,"loaded":%t,"is_loading":false,"context_length":32768}]}`, active.Load() > 0)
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
					w.WriteHeader(http.StatusServiceUnavailable)
					code := "metal_oom"
					if scenario == "projector" {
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
			lib.Refresh(context.Background())
			snap := lib.Snapshot()
			if snap == nil || len(snap.Models) != 1 {
				t.Fatalf("catalog: %+v", snap)
			}
			id := snap.Models[0].ID
			if scenario == "arbiter" {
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
			if scenario != "arbiter" && scenario != "unload-failed" && scenario != "unrelated" {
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
			if scenario == "projector" && view.Pending[0].Code != "vision_projector" {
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
