package localmodels

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	_ "modernc.org/sqlite"
	"pgregory.net/rapid"
)

// propFullPluggableBackend implements LocalModelBackend, LoadableBackend,
// IdleUnloadableBackend, and PinnedModelBackend for Library property tests.
type propFullPluggableBackend struct {
	mu       sync.Mutex
	handled  map[string]bool
	pinned   map[string]bool
	models   []wire.LocalModel
	unloaded []string
	loaded   []string
}

func (b *propFullPluggableBackend) Name() string { return EngineOMLX }

func (b *propFullPluggableBackend) Snapshot(_ context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	copied := slices.Clone(b.models)
	return wire.LocalModelsSnapshot{
		Available:   true,
		ObservedAt:  now.UTC().Format(time.RFC3339Nano),
		ToolVersion: "prop-omlx/v1",
		Pools:       []wire.LocalModelPool{},
		Models:      copied,
	}, nil, nil
}

func (b *propFullPluggableBackend) Healthy(context.Context) bool                  { return true }
func (b *propFullPluggableBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *propFullPluggableBackend) Close(context.Context) error                   { return nil }

func (b *propFullPluggableBackend) HandlesModel(model wire.LocalModel) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.handled[model.ID]
}

func (b *propFullPluggableBackend) LoadModel(_ context.Context, modelID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.loaded = append(b.loaded, modelID)
	for i := range b.models {
		if b.models[i].ID == modelID {
			b.models[i].State = "loaded"
		}
	}
	return nil
}

func (b *propFullPluggableBackend) UnloadModel(_ context.Context, modelID string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.unloaded = append(b.unloaded, modelID)
	for i := range b.models {
		if b.models[i].ID == modelID {
			b.models[i].State = "idle"
		}
	}
	return nil
}

func (b *propFullPluggableBackend) IsModelPinned(modelID string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.pinned[modelID]
}

// Regression property test for commit 499eec1fe (bug class: library-pluggable-load-and-pinned-exemption).
func TestPropertyLibrary499eec1fePluggableLoadAndPinnedExemption(t *testing.T) {
	t.Parallel()
	jobDir := t.TempDir()
	rapid.Check(t, func(t *rapid.T) {
		nModels := rapid.IntRange(1, 6).Draw(t, "nModels")
		models := make([]wire.LocalModel, 0, nModels)
		handled := make(map[string]bool, nModels)
		pinned := make(map[string]bool, nModels)
		states := []string{"idle", "loading", "failed", "loaded", "absent", "downloading"}

		for i := range nModels {
			id := "m-" + strconv.Itoa(i)
			st := rapid.SampledFrom(states).Draw(t, "state_"+id)
			isHandled := rapid.Bool().Draw(t, "handled_"+id)
			isPinned := rapid.Bool().Draw(t, "pinned_"+id)
			handled[id] = isHandled
			pinned[id] = isPinned
			models = append(models, wire.LocalModel{
				ID:      id,
				Name:    id,
				State:   st,
				Engine:  EngineOMLX,
				PiModel: "localmodels-lib-" + id + "/" + id,
			})
		}

		backend := &propFullPluggableBackend{
			handled: handled,
			pinned:  pinned,
			models:  models,
		}

		var clockMu sync.Mutex
		now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
		nowFn := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		}

		ttl := time.Duration(rapid.IntRange(1, 60).Draw(t, "ttlSec")) * time.Second
		lib := New(Options{
			Tool:              nil, // Zero legacy tool.
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      jobDir,
			Publish:           func(wire.LocalModelsSnapshot) {},
			IdleUnloadTTL:     ttl,
			IdleSweepInterval: time.Hour, // Driven synchronously below.
			Now:               nowFn,
		})
		defer lib.Close()

		if !lib.HasAnySource() {
			t.Fatalf("HasAnySource()=false despite registered pluggable LoadableBackend")
		}

		// Populate snapshot via Refresh.
		snap := lib.Refresh(context.Background())
		if !snap.Available {
			t.Fatalf("expected available snapshot from pluggable backend")
		}

		// Check WillLoad and isModelPinnedByBackend for every model.
		for _, m := range models {
			gotPinned := lib.isModelPinnedByBackend(m.ID)
			if gotPinned != pinned[m.ID] {
				t.Fatalf("isModelPinnedByBackend(%q)=%v want %v", m.ID, gotPinned, pinned[m.ID])
			}
			wantWillLoad := handled[m.ID] && (m.State == "idle" || m.State == "loading" || m.State == "failed")
			if gotWillLoad := lib.WillLoad(m.PiModel); gotWillLoad != wantWillLoad {
				t.Fatalf("WillLoad(%q) state=%s handled=%v: got %v want %v",
					m.PiModel, m.State, handled[m.ID], gotWillLoad, wantWillLoad)
			}
		}

		// Advance virtual clock far past TTL (even 100x TTL) and sweep + directly call idleUnloadOne.
		idleMultiplier := rapid.IntRange(1, 100).Draw(t, "idleMult")
		clockMu.Lock()
		now = now.Add(time.Duration(idleMultiplier)*ttl + time.Second)
		clockMu.Unlock()

		lib.sweepIdleModels()
		for _, m := range models {
			if m.State == "loaded" && pinned[m.ID] {
				ensure := &ensureLoad{turn: make(chan struct{}, 1)}
				ensure.turn <- struct{}{}
				lib.idleUnloadOne(m.ID, ensure)
			}
		}

		backend.mu.Lock()
		unloaded := slices.Clone(backend.unloaded)
		backend.mu.Unlock()

		for _, id := range unloaded {
			if pinned[id] {
				t.Fatalf("pinned model %q was idle-unloaded after %dx TTL", id, idleMultiplier)
			}
		}
		// Unpinned, handled, loaded models past TTL must be unloaded.
		for _, m := range models {
			if m.State == "loaded" && handled[m.ID] && !pinned[m.ID] {
				if !slices.Contains(unloaded, m.ID) {
					t.Fatalf("unpinned idle loaded model %q was not unloaded", m.ID)
				}
			}
		}
	})
}

type propPublishMachine struct {
	lib             *Library
	clockMu         sync.Mutex
	now             time.Time
	interval        time.Duration
	lastPubTime     time.Time
	closedFlag      atomic.Bool
	lockHeldInPub   atomic.Bool
	pubAfterClose   atomic.Bool
	pubCount        atomic.Int64
	stepCounter     uint64
	hasPublishedYet bool
}

func (m *propPublishMachine) curNow() time.Time {
	m.clockMu.Lock()
	defer m.clockMu.Unlock()
	return m.now
}

func (m *propPublishMachine) ApplyProgressImmediate(t *rapid.T) {
	m.stepCounter++
	phase := rapid.SampledFrom([]string{"download", "verify", "load", "warm"}).Draw(t, "phase")
	before := m.pubCount.Load()
	m.lib.applyProgressEvent(libraryEvent{
		Model: json.RawMessage(`"m1"`),
		Phase: phase,
		Done:  float64(m.stepCounter * 100),
		Total: float64(m.stepCounter*100 + 1000),
	}, true)
	after := m.pubCount.Load()
	if m.closedFlag.Load() {
		if after != before {
			t.Fatalf("published after Close on ApplyProgressImmediate")
		}
		return
	}
	if after != before+1 {
		t.Fatalf("expected immediate publish count %d -> %d, got %d", before, before+1, after)
	}
	m.lastPubTime = m.curNow()
	m.hasPublishedYet = true
	m.lib.mu.Lock()
	timerNil := m.lib.progressTimer == nil
	m.lib.mu.Unlock()
	if !timerNil {
		t.Fatalf("expected progressTimer == nil after immediate publish")
	}
}

func (m *propPublishMachine) ApplyProgressThrottled(t *rapid.T) {
	m.stepCounter++
	before := m.pubCount.Load()

	m.lib.mu.Lock()
	hadTimer := m.lib.progressTimer != nil
	prevTimerID := m.lib.progressTimerID
	m.lib.mu.Unlock()

	cur := m.curNow()
	shouldPublishNow := !m.hasPublishedYet || cur.Sub(m.lastPubTime) >= m.interval
	m.lib.applyProgressEvent(libraryEvent{
		Model: json.RawMessage(`"m1"`),
		Phase: "download",
		Done:  float64(m.stepCounter * 100),
		Total: float64(m.stepCounter*100 + 1000),
	}, false)
	after := m.pubCount.Load()

	if m.closedFlag.Load() {
		if after != before {
			t.Fatalf("published after Close on ApplyProgressThrottled")
		}
		return
	}

	m.lib.mu.Lock()
	hasTimer := m.lib.progressTimer != nil
	newTimerID := m.lib.progressTimerID
	m.lib.mu.Unlock()

	if shouldPublishNow {
		if after != before+1 {
			t.Fatalf("expected throttled event past interval to publish immediately (%d -> %d)", before, after)
		}
		if hasTimer {
			t.Fatalf("expected progressTimer == nil after immediate throttled publish")
		}
		m.lastPubTime = cur
		m.hasPublishedYet = true
	} else {
		if after != before {
			t.Fatalf("throttled event within interval published early (%d -> %d)", before, after)
		}
		if !hasTimer {
			t.Fatalf("expected pending progressTimer when throttled")
		}
		if hadTimer && newTimerID != prevTimerID {
			t.Fatalf("scheduled duplicate timer while timer already pending (%d -> %d)", prevTimerID, newTimerID)
		}
	}
}

func (m *propPublishMachine) FlushProgress(t *rapid.T) {
	m.lib.mu.Lock()
	curID := m.lib.progressTimerID
	hadTimer := m.lib.progressTimer != nil
	m.lib.mu.Unlock()

	useStale := rapid.Bool().Draw(t, "useStaleID")
	id := curID
	if useStale && curID > 0 {
		id = curID - 1
	}

	before := m.pubCount.Load()
	m.lib.flushProgress(id)
	after := m.pubCount.Load()

	if m.closedFlag.Load() {
		if after != before {
			t.Fatalf("flushProgress published after Close")
		}
		return
	}
	if hadTimer && !useStale {
		if after != before+1 {
			t.Fatalf("flushProgress with active timer ID %d did not publish", id)
		}
		m.lastPubTime = m.curNow()
		m.hasPublishedYet = true
	} else if after != before {
		t.Fatalf("flushProgress with stale/inactive timer published unexpectedly")
	}
}

func (m *propPublishMachine) PhaseStarted(t *rapid.T) {
	m.stepCounter++
	phase := rapid.SampledFrom([]string{"download", "load"}).Draw(t, "phase")
	before := m.pubCount.Load()
	cur := m.curNow()
	m.lib.phaseStarted(libraryEvent{
		Model: json.RawMessage(`"m1"`),
		Phase: phase,
		Done:  float64(m.stepCounter * 50),
		Total: float64(m.stepCounter*50 + 500),
	})
	after := m.pubCount.Load()
	if m.closedFlag.Load() {
		if after != before {
			t.Fatalf("phaseStarted published after Close")
		}
		return
	}
	if after > before {
		m.lastPubTime = cur
		m.hasPublishedYet = true
	}
}

func (m *propPublishMachine) ApplyDiskAdoptedJobs(t *rapid.T) {
	m.stepCounter++
	kind := rapid.SampledFrom([]string{"download", "load"}).Draw(t, "kind")
	before := m.pubCount.Load()
	cur := m.curNow()
	m.lib.applyDiskAdoptedJobs([]diskLibraryJob{
		{
			Model:          "m1",
			Kind:           kind,
			Phase:          kind,
			Done:           m.stepCounter * 25,
			Total:          m.stepCounter*25 + 500,
			BytesPerSecond: 1024,
		},
	})
	after := m.pubCount.Load()
	if m.closedFlag.Load() {
		if after != before {
			t.Fatalf("applyDiskAdoptedJobs published after Close")
		}
		return
	}
	if after > before {
		m.lastPubTime = cur
		m.hasPublishedYet = true
	}
}

func (m *propPublishMachine) AdvanceClock(t *rapid.T) {
	delta := time.Duration(rapid.IntRange(0, int(2*m.interval/time.Second)).Draw(t, "deltaSec")) * time.Second
	m.clockMu.Lock()
	m.now = m.now.Add(delta)
	m.clockMu.Unlock()
}

func (m *propPublishMachine) Close(_ *rapid.T) {
	if m.closedFlag.Load() {
		return
	}
	m.lib.Close()
	m.closedFlag.Store(true)
}

func (m *propPublishMachine) Check(t *rapid.T) {
	if m.lockHeldInPub.Load() {
		t.Fatalf("l.mu was held while executing l.publish")
	}
	if m.pubAfterClose.Load() {
		t.Fatalf("l.publish executed after Close()")
	}
	if m.closedFlag.Load() {
		m.lib.mu.Lock()
		timerNil := m.lib.progressTimer == nil
		m.lib.mu.Unlock()
		if !timerNil {
			t.Fatalf("progressTimer non-nil after Close()")
		}
	}
}

// tryLockNotHeldByCaller verifies that mu is not held by the current goroutine.
// A single TryLock can spuriously return false when an unrelated background
// goroutine (such as syncKitProcessLocked or pollAdopted) briefly acquires mu,
// so spin briefly with Gosched before declaring a lock-ordering violation.
func tryLockNotHeldByCaller(mu *sync.Mutex) bool {
	if mu.TryLock() {
		mu.Unlock()
		return true
	}
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		runtime.Gosched()
		if mu.TryLock() {
			mu.Unlock()
			return true
		}
		time.Sleep(time.Millisecond)
	}
	return false
}

// Regression property test for commit c6e754f81 (bug class: localmodels-publish-lock-ordering-and-throttle).
func TestPropertyLibraryC6e754f81PublishLockOrderingAndThrottle(t *testing.T) {
	t.Parallel()
	jobDir := t.TempDir()

	t.Run("StateMachinePublishLockOrderingAndThrottle", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			interval := time.Duration(rapid.IntRange(60, 600).Draw(t, "intervalSec")) * time.Second
			backend := &propFullPluggableBackend{
				handled: map[string]bool{"m1": true},
				models: []wire.LocalModel{
					{ID: "m1", Name: "m1", State: "downloading", Engine: EngineOMLX},
				},
			}
			m := &propPublishMachine{
				now:      time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC),
				interval: interval,
			}
			var lib *Library
			lib = New(Options{
				Backends:         []LocalModelBackend{backend},
				JobDirectory:     jobDir,
				ProgressInterval: interval,
				Now:              m.curNow,
				Publish: func(wire.LocalModelsSnapshot) {
					if m.closedFlag.Load() {
						m.pubAfterClose.Store(true)
					}
					if !tryLockNotHeldByCaller(&lib.mu) {
						m.lockHeldInPub.Store(true)
					}
					m.pubCount.Add(1)
				},
			})
			m.lib = lib
			defer lib.Close()

			lib.Refresh(context.Background())
			// Seed initial lastProgress baseline via first immediate progress publish.
			m.ApplyProgressImmediate(t)

			t.Repeat(rapid.StateMachineActions(m))
		})
	})

	t.Run("RealTimerFlushExecutesWithoutHoldingMu", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			interval := time.Duration(rapid.IntRange(2, 6).Draw(t, "intervalMs")) * time.Millisecond
			backend := &propFullPluggableBackend{
				handled: map[string]bool{"m1": true},
				models: []wire.LocalModel{
					{ID: "m1", Name: "m1", State: "downloading", Engine: EngineOMLX},
				},
			}
			publishedCh := make(chan wire.LocalModelsSnapshot, 8)
			var lockHeld atomic.Bool
			var lib *Library
			lib = New(Options{
				Backends:         []LocalModelBackend{backend},
				JobDirectory:     jobDir,
				ProgressInterval: interval,
				IdleUnloadTTL:    -1,
				Publish: func(snap wire.LocalModelsSnapshot) {
					if !tryLockNotHeldByCaller(&lib.mu) {
						lockHeld.Store(true)
					}
					select {
					case publishedCh <- snap:
					default:
					}
				},
			})
			defer lib.Close()

			// Mark m1 as a supervised download before Refresh so reconcile does not
			// spawn a competing pollAdopted goroutine on the same 2-6ms interval.
			lib.mu.Lock()
			lib.jobs["m1"] = &job{action: Action{Name: ActionDownload, Model: "m1"}}
			lib.mu.Unlock()

			lib.Refresh(context.Background())
			<-publishedCh // Drain initial Refresh publish.

			lib.applyProgressEvent(libraryEvent{Model: json.RawMessage(`"m1"`), Phase: "download", Done: 10, Total: 100}, true)
			<-publishedCh // Drain immediate Done=10 publish.

			lib.applyProgressEvent(libraryEvent{Model: json.RawMessage(`"m1"`), Phase: "download", Done: 50, Total: 100}, false)

			select {
			case snap := <-publishedCh:
				if len(snap.Models) != 1 || snap.Models[0].Download == nil || snap.Models[0].Download.DoneBytes != 50 {
					t.Fatalf("unexpected flushed snapshot: %+v", snap.Models)
				}
			case <-time.After(2 * time.Second):
				t.Fatalf("progress flush timer did not fire within 2s")
			}
			if lockHeld.Load() {
				t.Fatalf("l.mu was held during timer flushProgress publish")
			}
		})
	})
}

// Regression property test for commit 1b268196a (bug class: localmodels-source-overlay-byor-runtime-support).
func TestPropertySource1b268196aOverlayBYORRuntimeSupport(t *testing.T) {
	t.Parallel()
	supportedRuntimes := []string{"claude", "codex", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh"}
	supportedModes := []string{"local", "subscription", "byok"}

	t.Run("AllowlistAndReadOverlay", func(t *testing.T) {
		baseDir := t.TempDir()
		var seq atomic.Int64

		rapid.Check(t, func(t *rapid.T) {
			rt := rapid.OneOf(
				rapid.SampledFrom(supportedRuntimes),
				rapid.SampledFrom([]string{"", "CLAUDE", "Gemini", "unknown", "aider", "windsurf"}),
				rapid.StringMatching(`[a-zA-Z0-9_-]{0,12}`),
			).Draw(t, "runtime")
			wantRT := slices.Contains(supportedRuntimes, rt)
			if got := slices.Contains(provider.AllRuntimeTypes(), rt); got != wantRT {
				t.Fatalf("slices.Contains(provider.AllRuntimeTypes(), %q)=%v want %v", rt, got, wantRT)
			}

			mode := rapid.OneOf(
				rapid.SampledFrom(supportedModes),
				rapid.SampledFrom([]string{"", "cloud", "LOCAL", "invalid"}),
			).Draw(t, "mode")
			schema := rapid.SampledFrom([]string{modelSourceSchema, "invalid.schema/v0", ""}).Draw(t, "schema")

			stateDir := filepath.Join(baseDir, "s-"+strconv.FormatInt(seq.Add(1), 10))
			if err := os.MkdirAll(stateDir, 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			defer func() { _ = os.RemoveAll(stateDir) }()

			absBin := filepath.Join(stateDir, "bin", "..", "bin", "pi")
			doc := storedModelSourceFile{
				Schema:  schema,
				Mode:    mode,
				Runtime: rt,
				RuntimePaths: map[string]string{
					"pi":      "  " + absBin + "  ",
					"claude":  "relative/claude",
					"codex":   "   ",
					"unknown": absBin, // Not in provider.AllRuntimeTypes().
				},
			}
			raw, err := json.Marshal(doc)
			if err != nil {
				t.Fatalf("marshal: %v", err)
			}
			if err := os.WriteFile(filepath.Join(stateDir, "model-source.json"), raw, 0o600); err != nil {
				t.Fatalf("write model-source.json: %v", err)
			}

			overlay := ReadOverlay(stateDir)
			wantOK := schema == modelSourceSchema && slices.Contains(supportedModes, mode) && wantRT
			if !wantOK {
				if overlay != nil {
					t.Fatalf("expected nil overlay for schema=%q mode=%q runtime=%q, got %+v", schema, mode, rt, overlay)
				}
				return
			}
			if overlay == nil {
				t.Fatalf("expected non-nil overlay for schema=%q mode=%q runtime=%q", schema, mode, rt)
				return
			}
			wantRuntime := rt
			if mode == "subscription" && rt == "pi" {
				wantRuntime = "claude"
			}
			if overlay.Runtime != wantRuntime || overlay.Mode != mode {
				t.Fatalf("overlay mismatch: got (%q, %q) want (%q, %q)", overlay.Mode, overlay.Runtime, mode, wantRuntime)
			}
			if overlay.RuntimePaths["pi"] != filepath.Clean(absBin) {
				t.Fatalf("expected cleaned absolute pi path %q, got %q", filepath.Clean(absBin), overlay.RuntimePaths["pi"])
			}
			if _, ok := overlay.RuntimePaths["claude"]; ok {
				t.Fatalf("relative runtime path was not ignored")
			}
			if _, ok := overlay.RuntimePaths["codex"]; ok {
				t.Fatalf("blank runtime path was not ignored")
			}
			if _, ok := overlay.RuntimePaths["unknown"]; ok {
				t.Fatalf("unsupported runtime path key was unexpectedly loaded")
			}
		})
	})

	t.Run("ModelSourceApplyRuntimeAllowlist", func(t *testing.T) {
		stateDir := t.TempDir()
		ms := NewModelSource(ModelSourceOptions{
			StateDirectory: stateDir,
			OneShot:        true,
		})
		defer ms.Close()

		// Exhaustively verify every supported subscription runtime (including all BYOR runtimes, excluding managed-only pi) round-trips through Apply and ReadOverlay.
		subscriptionRuntimes := make([]string, 0, len(supportedRuntimes))
		for _, rt := range supportedRuntimes {
			if rt != "pi" {
				subscriptionRuntimes = append(subscriptionRuntimes, rt)
			}
		}
		for _, goodRT := range subscriptionRuntimes {
			status, err := ms.Apply(context.Background(), ModelSourceApply{
				Mode:    "subscription",
				Runtime: goodRT,
			})
			if err != nil {
				t.Fatalf("Apply(subscription, %q) failed: %v", goodRT, err)
			}
			if status.Mode != "subscription" {
				t.Fatalf("status.Mode=%q want subscription", status.Mode)
			}
			overlay := ReadOverlay(stateDir)
			if overlay == nil || overlay.Runtime != goodRT || overlay.Mode != "subscription" {
				t.Fatalf("ReadOverlay after Apply(%q) = %+v", goodRT, overlay)
			}
		}

		// Pi is Linger-managed for local models and BYOK only and must be rejected for subscription mode.
		{
			_, err := ms.Apply(context.Background(), ModelSourceApply{
				Mode:    "subscription",
				Runtime: "pi",
			})
			var msErr *ModelSourceError
			if !errors.As(err, &msErr) || msErr.Code != "MODEL_SOURCE_INVALID" {
				t.Fatalf("expected MODEL_SOURCE_INVALID for subscription+pi, got %v", err)
			}
		}

		rapid.Check(t, func(t *rapid.T) {
			// Any unsupported non-empty runtime (including pi in subscription mode) must be rejected with MODEL_SOURCE_INVALID.
			badRT := rapid.OneOf(
				rapid.SampledFrom([]string{"unknown", "CLAUDE", "Gemini", "aider", "bad-runtime", "PI", "pi"}),
				rapid.StringMatching(`[a-zA-Z0-9_-]{1,16}`).Filter(func(s string) bool {
					return !slices.Contains(subscriptionRuntimes, s)
				}),
			).Draw(t, "badRT")
			_, err := ms.Apply(context.Background(), ModelSourceApply{
				Mode:    "subscription",
				Runtime: badRT,
			})
			var msErr *ModelSourceError
			if !errors.As(err, &msErr) || msErr.Code != "MODEL_SOURCE_INVALID" {
				t.Fatalf("expected MODEL_SOURCE_INVALID for runtime %q, got %v", badRT, err)
			}

			// Periodically exercise randomized supported subscription runtime Apply writes as well.
			if rapid.IntRange(0, 7).Draw(t, "applyValid") == 0 {
				goodRT := rapid.SampledFrom(subscriptionRuntimes).Draw(t, "goodRT")
				status, err := ms.Apply(context.Background(), ModelSourceApply{
					Mode:    "subscription",
					Runtime: goodRT,
				})
				if err != nil || status.Mode != "subscription" {
					t.Fatalf("Apply(subscription, %q) = (%+v, %v)", goodRT, status, err)
				}
				overlay := ReadOverlay(stateDir)
				if overlay == nil || overlay.Runtime != goodRT {
					t.Fatalf("ReadOverlay after Apply(%q) = %+v", goodRT, overlay)
				}
			}
		})
	})
}

// Regression property test for commit 6ea5049d3 (bug class: go-loopback-http-url-validation).
func TestPropertyLibraryHealth6ea5049d3LoopbackHTTPURLValidation(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		requirePort := rapid.Bool().Draw(t, "requirePort")

		// Valid loopback HTTP URLs accepted.
		host := rapid.SampledFrom([]string{"localhost", "LOCALHOST", "127.0.0.1", "127.0.0.42", "127.255.255.254", "[::1]"}).Draw(t, "host")
		port := rapid.IntRange(1, 65535).Draw(t, "port")
		path := rapid.SampledFrom([]string{"", "/", "/v1", "/v1/", "/api/health"}).Draw(t, "path")
		validURL := fmt.Sprintf("http://%s:%d%s", host, port, path)
		if u, ok := parseLoopbackHTTPURL(validURL, requirePort); !ok || u == nil {
			t.Fatalf("valid loopback URL %q (requirePort=%v) rejected", validURL, requirePort)
		}
		noPortURL := fmt.Sprintf("http://%s%s", host, path)
		uNoPort, okNoPort := parseLoopbackHTTPURL(noPortURL, requirePort)
		if requirePort && okNoPort {
			t.Fatalf("missing-port URL %q accepted when requirePort=true", noPortURL)
		}
		if !requirePort && (!okNoPort || uNoPort == nil) {
			t.Fatalf("missing-port URL %q rejected when requirePort=false", noPortURL)
		}

		// Adversarial mutations must always be rejected.
		badKind := rapid.IntRange(0, 8).Draw(t, "badKind")
		var badURL string
		switch badKind {
		case 0:
			badURL = validURL + "?"
		case 1:
			badURL = validURL + "?a=1"
		case 2:
			badURL = validURL + "#frag"
		case 3:
			badURL = validURL + `\evil`
		case 4:
			badURL = fmt.Sprintf("http://user:pass@%s:%d/v1", host, port)
		case 5:
			scheme := rapid.SampledFrom([]string{"https", "ws", "ftp", "file"}).Draw(t, "scheme")
			badURL = fmt.Sprintf("%s://%s:%d/v1", scheme, host, port)
		case 6:
			nonLoop := rapid.SampledFrom([]string{"example.com", "10.0.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "[::]"}).Draw(t, "nonLoop")
			badURL = fmt.Sprintf("http://%s:%d/v1", nonLoop, port)
		case 7:
			badURL = fmt.Sprintf("http://%s:0/v1", host)
		case 8:
			overPort := rapid.IntRange(65536, 99999).Draw(t, "overPort")
			badURL = fmt.Sprintf("http://%s:%d/v1", host, overPort)
		}
		if u, ok := parseLoopbackHTTPURL(badURL, requirePort); ok || u != nil {
			t.Fatalf("adversarial URL %q (requirePort=%v) accepted: %v", badURL, requirePort, u)
		}
	})
}

// Regression property test for commit 6ea5049d3 (bug class: go-installer-lock-path-hardening).
func TestPropertyInstallerLock6ea5049d3PathHardening(t *testing.T) {
	t.Parallel()
	baseDir := t.TempDir()
	nonDirFile := filepath.Join(baseDir, "regular-parent")
	if err := os.WriteFile(nonDirFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	writableDir := filepath.Join(baseDir, "writable-parent")
	if err := os.MkdirAll(writableDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Chmod(writableDir, 0o722); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(writableDir, 0o700) }()
	}

	rapid.Check(t, func(t *rapid.T) {
		kind := rapid.IntRange(0, 7).Draw(t, "kind")
		var path string
		var checkNotCreated string
		switch kind {
		case 0:
			path = propRandASCIIWhitespace(t, "blank")
		case 1:
			path = filepath.Join("rel", rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "rel"), "operation.sqlite")
		case 2:
			path = filepath.Join(baseDir, "op\x00.sqlite")
		case 3:
			path = filepath.Join(baseDir, "op?mode=rwc.sqlite")
			checkNotCreated = path
		case 4:
			path = filepath.Join(baseDir, "op#frag.sqlite")
			checkNotCreated = path
		case 5:
			path = "//server/share/operation.sqlite"
		case 6:
			path = filepath.Join(nonDirFile, "operation.sqlite")
		case 7:
			path = filepath.Join(writableDir, "op-"+rapid.StringMatching(`[a-z0-9]{6}`).Draw(t, "w")+".sqlite")
			checkNotCreated = path
		}

		if installerLockFileBusy(context.Background(), path) {
			t.Fatalf("installerLockFileBusy(%q) returned true for unsafe path", path)
		}
		if checkNotCreated != "" {
			if _, err := os.Lstat(checkNotCreated); err == nil {
				t.Fatalf("installerLockFileBusy created file at %q", checkNotCreated)
			}
		}
	})
}

// Regression property test for commit 87bc233a7 (bug class: installer-lock-path-normalization).
func TestPropertyInstallerLock87bc233a7PathNormalization(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(t *rapid.T) {
		if got := installerLockPath(nil); got != "" {
			t.Fatalf("installerLockPath(nil)=%q want empty", got)
		}
		wsOnly := propRandASCIIWhitespace(t, "wsOnly")
		if got := installerLockPath(&Tool{StateDirectory: wsOnly}); got != "" {
			t.Fatalf("installerLockPath(whitespace %q)=%q want empty", wsOnly, got)
		}

		nSegs := rapid.IntRange(2, 5).Draw(t, "nSegs")
		segs := make([]string, nSegs)
		for i := range nSegs {
			segs[i] = rapid.StringMatching(`[a-z0-9_-]{1,8}`).Draw(t, "seg_"+strconv.Itoa(i))
		}
		sep := string(filepath.Separator)
		basePath := sep + strings.Join(segs, sep)
		if runtime.GOOS == "windows" {
			basePath = `C:\` + strings.Join(segs, sep)
		}
		want := filepath.Join(filepath.Dir(filepath.Clean(basePath)), "operation.sqlite")

		// Add arbitrary surrounding whitespace, trailing separators, and redundant dot segments.
		extraDots := rapid.IntRange(0, 3).Draw(t, "extraDots")
		trailingSeps := rapid.IntRange(0, 4).Draw(t, "trailingSeps")
		mutated := basePath
		for range extraDots {
			mutated += sep + "."
		}
		mutated += strings.Repeat(sep, trailingSeps)
		mutated = propRandASCIIWhitespace(t, "l") + mutated + propRandASCIIWhitespace(t, "r")

		got := installerLockPath(&Tool{StateDirectory: mutated})
		if got != want {
			t.Fatalf("installerLockPath(%q)=%q want %q", mutated, got, want)
		}
	})
}

// Regression property test for commit 87bc233a7 (bug class: installer-lock-untrusted-file-and-cancel).
func TestPropertyInstallerLock87bc233a7UntrustedFileAndCancel(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	safeParent := filepath.Join(root, "safe")
	if err := os.MkdirAll(safeParent, 0o700); err != nil {
		t.Fatal(err)
	}
	realDBPath := filepath.Join(safeParent, "operation.sqlite")

	// Create and hold an EXCLUSIVE SQLite lock on realDBPath.
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(realDBPath)+"?mode=rwc")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer func() { _ = db.Close() }()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatalf("db.Conn: %v", err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.ExecContext(context.Background(), "CREATE TABLE t(x INTEGER)"); err != nil {
		t.Fatalf("create table: %v", err)
	}
	protectTestInstallerLockFile(t, realDBPath)
	if _, err := conn.ExecContext(context.Background(), "BEGIN EXCLUSIVE"); err != nil {
		t.Fatalf("begin exclusive: %v", err)
	}
	defer func() { _, _ = conn.ExecContext(context.Background(), "ROLLBACK") }()

	// Baseline sanity: the clean owned single-link regular file IS detected as busy.
	if !installerLockFileBusy(context.Background(), realDBPath) {
		t.Fatalf("expected locked regular SQLite file to report busy")
	}

	// Untrusted directory, symlink, hardlink (Unix), and group/world-writable parent (Unix).
	dirAsLock := filepath.Join(safeParent, "dir-lock")
	if err := os.MkdirAll(dirAsLock, 0o700); err != nil {
		t.Fatal(err)
	}
	symLock := filepath.Join(safeParent, "sym-lock.sqlite")
	hasSymlink := os.Symlink(realDBPath, symLock) == nil

	var hardDir, hardLock, writableDir, writableDB string
	if runtime.GOOS != "windows" {
		hardDir = filepath.Join(root, "hard")
		if err := os.MkdirAll(hardDir, 0o700); err != nil {
			t.Fatal(err)
		}
		hardDB1 := filepath.Join(hardDir, "orig.sqlite")
		hardLock = filepath.Join(hardDir, "linked.sqlite")
		if err := os.WriteFile(hardDB1, []byte("not-empty"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(hardDB1, hardLock); err != nil {
			t.Fatal(err)
		}

		writableDir = filepath.Join(root, "writable")
		if err := os.MkdirAll(writableDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writableDB = filepath.Join(writableDir, "operation.sqlite")
		wdb, err := sql.Open("sqlite", "file:"+filepath.ToSlash(writableDB)+"?mode=rwc")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = wdb.Close() }()
		wconn, err := wdb.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = wconn.Close() }()
		_, _ = wconn.ExecContext(context.Background(), "CREATE TABLE t(x INTEGER)")
		_, _ = wconn.ExecContext(context.Background(), "BEGIN EXCLUSIVE")
		defer func() { _, _ = wconn.ExecContext(context.Background(), "ROLLBACK") }()
		if err := os.Chmod(writableDir, 0o722); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(writableDir, 0o700) }()
	}

	rapid.Check(t, func(t *rapid.T) {
		if installerLockFileBusy(context.Background(), dirAsLock) {
			t.Fatalf("directory reported as busy lock")
		}
		if hasSymlink && installerLockFileBusy(context.Background(), symLock) {
			t.Fatalf("symlink to locked DB reported as busy lock")
		}
		if runtime.GOOS != "windows" {
			if installerLockFileBusy(context.Background(), hardLock) {
				t.Fatalf("hard-linked file reported as busy lock")
			}
			if installerLockFileBusy(context.Background(), writableDB) {
				t.Fatalf("locked DB inside group/world-writable dir reported as busy lock")
			}
		}

		// Cancelled contexts always return ctx.Err() from waitForExistingInstallerLock / WaitForExistingInstallerLock.
		useDeadline := rapid.Bool().Draw(t, "useDeadline")
		var ctx context.Context
		var cancel context.CancelFunc
		var wantErr error
		if useDeadline {
			ctx, cancel = context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
			wantErr = context.DeadlineExceeded
		} else {
			ctx, cancel = context.WithCancel(context.Background())
			cancel()
			wantErr = context.Canceled
		}
		defer cancel()

		stateDir := filepath.Join(safeParent, "state-"+rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, "st"))
		if err := waitForExistingInstallerLock(ctx, stateDir, time.Second, 10*time.Millisecond); !errors.Is(err, wantErr) {
			t.Fatalf("waitForExistingInstallerLock(cancelled) err=%v want %v", err, wantErr)
		}
		if err := WaitForExistingInstallerLock(ctx, stateDir); !errors.Is(err, wantErr) {
			t.Fatalf("WaitForExistingInstallerLock(cancelled) err=%v want %v", err, wantErr)
		}
	})
}

// Regression property test for commit 6ea5049d3 (bug class: go-tool-handle-atomic-origin-preservation).
func TestPropertyToolHandle6ea5049d3AtomicOriginPreservation(t *testing.T) {
	t.Parallel()
	origins := []KitOrigin{"", KitOriginBundled, KitOriginActive, KitOriginDev}

	t.Run("SequentialOriginAndGenerationInvariants", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			initOrigin := rapid.SampledFrom(origins).Draw(t, "initOrigin")
			h := NewToolHandleWithOrigin(&Tool{Python: "p0"}, initOrigin)
			wantOrigin := initOrigin
			if wantOrigin == "" {
				wantOrigin = KitOriginBundled
			}
			wantGen := uint64(1)
			if h.ActiveOrigin() != wantOrigin || h.Generation() != wantGen {
				t.Fatalf("initial state (%q, %d) want (%q, %d)", h.ActiveOrigin(), h.Generation(), wantOrigin, wantGen)
			}

			steps := rapid.IntRange(1, 20).Draw(t, "steps")
			for i := range steps {
				tool := &Tool{Python: "p-" + strconv.Itoa(i)}
				if rapid.Bool().Draw(t, "useSwapWithOrigin_"+strconv.Itoa(i)) {
					nextOrig := rapid.SampledFrom(origins).Draw(t, "orig_"+strconv.Itoa(i))
					h.SwapWithOrigin(tool, nextOrig)
					wantOrigin = nextOrig
					if wantOrigin == "" {
						wantOrigin = KitOriginBundled
					}
				} else {
					h.Swap(tool)
					// Swap must preserve previous origin exactly.
				}
				wantGen++
				if h.Generation() != wantGen {
					t.Fatalf("step %d: Generation=%d want %d", i, h.Generation(), wantGen)
				}
				if h.ActiveOrigin() != wantOrigin {
					t.Fatalf("step %d: ActiveOrigin=%q want %q", i, h.ActiveOrigin(), wantOrigin)
				}
			}
		})
	})

	t.Run("ConcurrentSwapsPreserveAtomicOriginAndExactGeneration", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			workers := rapid.IntRange(2, 6).Draw(t, "workers")
			opsPerWorker := rapid.IntRange(5, 20).Draw(t, "opsPerWorker")
			targetOrigin := rapid.SampledFrom([]KitOrigin{KitOriginActive, KitOriginDev, KitOriginBundled}).Draw(t, "targetOrigin")

			h := NewToolHandleWithOrigin(&Tool{Python: "init"}, KitOriginBundled)
			h.SwapWithOrigin(&Tool{Python: "base"}, targetOrigin)
			startGen := h.Generation()

			// Concurrent Swap() calls must never lose targetOrigin and must increment Generation by exact call count.
			var wg sync.WaitGroup
			var badOrigin atomic.Bool
			for w := range workers {
				wg.Add(1)
				go func(wid int) {
					defer wg.Done()
					for op := range opsPerWorker {
						h.Swap(&Tool{Python: fmt.Sprintf("w%d-op%d", wid, op)})
						if h.ActiveOrigin() != targetOrigin {
							badOrigin.Store(true)
						}
					}
				}(w)
			}
			wg.Wait()

			if badOrigin.Load() {
				t.Fatalf("concurrent Swap() clobbered origin %q", targetOrigin)
			}
			wantGen := startGen + uint64(workers*opsPerWorker)
			if gotGen := h.Generation(); gotGen != wantGen {
				t.Fatalf("Generation=%d want %d", gotGen, wantGen)
			}

			// Concurrent mix of Swap and SwapWithOrigin still increments Generation by exact call count
			// and never yields an empty ActiveOrigin.
			var emptyOrigin atomic.Bool
			for w := range workers {
				wg.Add(1)
				go func(wid int) {
					defer wg.Done()
					for op := range opsPerWorker {
						if (wid+op)%2 == 0 {
							h.Swap(&Tool{Python: "m"})
						} else {
							h.SwapWithOrigin(&Tool{Python: "m"}, origins[(wid+op)%len(origins)])
						}
						if h.ActiveOrigin() == "" {
							emptyOrigin.Store(true)
						}
					}
				}(w)
			}
			wg.Wait()

			if emptyOrigin.Load() {
				t.Fatalf("concurrent SwapWithOrigin produced empty ActiveOrigin")
			}
			wantGen += uint64(workers * opsPerWorker)
			if gotGen := h.Generation(); gotGen != wantGen {
				t.Fatalf("mixed concurrent Generation=%d want %d", gotGen, wantGen)
			}
		})
	})
}

type propRoundTripFunc func(*http.Request) (*http.Response, error)

func (f propRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Regression property test for commit 6ea5049d3 (bug class: go-speech-runtime-and-response-bounds).
func TestPropertySpeech6ea5049d3RuntimeAndResponseBounds(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	keyPath := filepath.Join(tmpDir, "speech.key")
	if err := os.WriteFile(keyPath, []byte("speech-secret-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("ParseSpeechRuntimeStartValidation", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			port := rapid.IntRange(1, 65535).Draw(t, "port")
			nested := rapid.Bool().Draw(t, "nested")
			dirtyKey := tmpDir + string(filepath.Separator) + "." + string(filepath.Separator) + "speech.key"

			var validPayload map[string]any
			if nested {
				validPayload = map[string]any{
					"schema": speechRuntimeSchema,
					"runtime": map[string]any{
						"base_url": fmt.Sprintf("http://127.0.0.1:%d/", port),
						"key_file": "  " + dirtyKey + "  ",
					},
				}
			} else {
				validPayload = map[string]any{
					"base_url": fmt.Sprintf("http://127.0.0.1:%d", port),
					"key_file": dirtyKey,
				}
			}
			rawValid, _ := json.Marshal(validPayload)
			gotURL, gotKey, err := parseSpeechRuntimeStart(string(rawValid))
			if err != nil {
				t.Fatalf("expected valid speech runtime start to pass, got %v", err)
			}
			if gotURL != fmt.Sprintf("http://127.0.0.1:%d", port) || gotKey != filepath.Clean(dirtyKey) {
				t.Fatalf("got (%q, %q), want (%q, %q)", gotURL, gotKey, fmt.Sprintf("http://127.0.0.1:%d", port), filepath.Clean(dirtyKey))
			}

			// Reject non-loopback base_url.
			badURL := rapid.SampledFrom([]string{
				"https://127.0.0.1:8000", "http://example.com:8000", "http://127.0.0.1", "http://10.0.0.1:8000", "http://127.0.0.1:8000?a=1",
			}).Draw(t, "badURL")
			rawBadURL, _ := json.Marshal(map[string]any{"base_url": badURL, "key_file": keyPath})
			if _, _, err := parseSpeechRuntimeStart(string(rawBadURL)); err == nil {
				t.Fatalf("accepted invalid speech base_url %q", badURL)
			}

			// Reject unsafe / relative / '..'-containing key_file.
			badKey := rapid.SampledFrom([]string{
				"", "   ", "relative/speech.key", tmpDir + "/a/../b", tmpDir + `\a\..\b`, "/tmp/foo\x00bar",
			}).Draw(t, "badKey")
			rawBadKey, _ := json.Marshal(map[string]any{"base_url": fmt.Sprintf("http://127.0.0.1:%d", port), "key_file": badKey})
			if _, _, err := parseSpeechRuntimeStart(string(rawBadKey)); err == nil {
				t.Fatalf("accepted unsafe speech key_file %q", badKey)
			}
		})
	})

	t.Run("ClientRefusesRedirectsAndResponseSizeBounds", func(t *testing.T) {
		client := newLoopbackSpeechHTTPClient()
		if client.CheckRedirect == nil || !errors.Is(client.CheckRedirect(nil, nil), http.ErrUseLastResponse) {
			t.Fatalf("newLoopbackSpeechHTTPClient must refuse redirects with http.ErrUseLastResponse")
		}
		if tr, ok := client.Transport.(*http.Transport); !ok || tr.Proxy != nil {
			t.Fatalf("newLoopbackSpeechHTTPClient must disable Proxy")
		}

		// Preallocate oversized body once so rapid avoids per-iteration allocations.
		maxExcess := 4096
		oversizedBuf := bytes.Repeat([]byte("a"), maxSpeechResponseBytes+maxExcess)

		rapid.Check(t, func(t *rapid.T) {
			oversized := rapid.IntRange(0, 9).Draw(t, "oversizedRoll") == 0
			if oversized {
				excess := rapid.IntRange(1, maxExcess).Draw(t, "excessBytes")
				s := &SpeechLibrary{
					audioTransport: audioTransport{
						httpClient: &http.Client{
							Transport: propRoundTripFunc(func(*http.Request) (*http.Response, error) {
								return &http.Response{
									StatusCode: http.StatusOK,
									Header:     make(http.Header),
									Body:       io.NopCloser(bytes.NewReader(oversizedBuf[:maxSpeechResponseBytes+excess])),
								}, nil
							}),
						},
					},
				}
				_, err := s.postTranscription(context.Background(), "http://127.0.0.1:8080", keyPath, []byte("RIFF"), SpeechTranscribeRequest{})
				var stErr *SpeechTranscribeError
				if !errors.As(err, &stErr) || stErr.Code != "TRANSCRIBE_RESPONSE_TOO_LARGE" {
					t.Fatalf("expected TRANSCRIBE_RESPONSE_TOO_LARGE for excess=%d, got %v", excess, err)
				}
				return
			}
			// Bounded valid JSON response within maxSpeechResponseBytes succeeds.
			transcript := rapid.StringMatching(`[a-zA-Z0-9 .,]{1,64}`).Draw(t, "transcript")
			validBody, _ := json.Marshal(map[string]any{"text": transcript, "model": "whisper"})
			s := &SpeechLibrary{
				audioTransport: audioTransport{
					httpClient: &http.Client{
						Transport: propRoundTripFunc(func(*http.Request) (*http.Response, error) {
							return &http.Response{
								StatusCode: http.StatusOK,
								Header:     make(http.Header),
								Body:       io.NopCloser(bytes.NewReader(validBody)),
							}, nil
						}),
					},
				},
			}
			res, err := s.postTranscription(context.Background(), "http://127.0.0.1:8080", keyPath, []byte("RIFF"), SpeechTranscribeRequest{})
			if err != nil || res.Text != transcript {
				t.Fatalf("valid bounded transcription failed: res=%+v err=%v", res, err)
			}
		})
	})
}

// Regression property test for commit 6ea5049d3 (bug class: go-tts-runtime-redirect-and-duration-header-hardening).
func TestPropertyTts6ea5049d3RuntimeRedirectAndDurationHeader(t *testing.T) {
	t.Parallel()
	tmpDir := t.TempDir()
	keyPath := filepath.Join(tmpDir, "tts.key")
	if err := os.WriteFile(keyPath, []byte("tts-secret-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	t.Run("ParseTtsRuntimeStartValidation", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			port := rapid.IntRange(1, 65535).Draw(t, "port")
			dirtyKey := tmpDir + string(filepath.Separator) + "." + string(filepath.Separator) + "tts.key"
			rawValid, _ := json.Marshal(map[string]any{
				"schema": ttsRuntimeSchema,
				"runtime": map[string]any{
					"base_url": fmt.Sprintf("http://127.0.0.1:%d/", port),
					"key_file": dirtyKey,
				},
			})
			gotURL, gotKey, err := parseTtsRuntimeStart(string(rawValid))
			if err != nil {
				t.Fatalf("expected valid tts runtime start to pass, got %v", err)
			}
			if gotURL != fmt.Sprintf("http://127.0.0.1:%d", port) || gotKey != filepath.Clean(dirtyKey) {
				t.Fatalf("got (%q, %q)", gotURL, gotKey)
			}

			badURL := rapid.SampledFrom([]string{
				"https://127.0.0.1:8000", "http://example.com:8000", "http://127.0.0.1", "http://127.0.0.1:8000#x",
			}).Draw(t, "badURL")
			rawBadURL, _ := json.Marshal(map[string]any{"base_url": badURL, "key_file": keyPath})
			if _, _, err := parseTtsRuntimeStart(string(rawBadURL)); err == nil {
				t.Fatalf("accepted invalid tts base_url %q", badURL)
			}

			badKey := rapid.SampledFrom([]string{
				"", "   ", "relative/tts.key", tmpDir + "/x/../tts.key", tmpDir + `\x\..\tts.key`, "/tmp/a\x00b",
			}).Draw(t, "badKey")
			rawBadKey, _ := json.Marshal(map[string]any{"base_url": fmt.Sprintf("http://127.0.0.1:%d", port), "key_file": badKey})
			if _, _, err := parseTtsRuntimeStart(string(rawBadKey)); err == nil {
				t.Fatalf("accepted unsafe tts key_file %q", badKey)
			}
		})
	})

	t.Run("StreamingHTTPClientAndAudioSecondsHeaderSanitization", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			var lib *TtsLibrary
			if rapid.Bool().Draw(t, "nilHTTPClient") {
				lib = &TtsLibrary{}
			} else {
				lib = &TtsLibrary{audioTransport: audioTransport{httpClient: &http.Client{}}}
			}
			sc := lib.streamingHTTPClient()
			if sc == nil || sc.CheckRedirect == nil || !errors.Is(sc.CheckRedirect(nil, nil), http.ErrUseLastResponse) {
				t.Fatalf("streamingHTTPClient must set CheckRedirect returning http.ErrUseLastResponse")
			}

			headerVal := rapid.OneOf(
				rapid.SampledFrom([]string{"", "NaN", "nan", "+Inf", "-Inf", "Inf", "infinity", "-1", "-0.001", "-1e9", "not-a-number", "1.2.3"}),
				rapid.Custom(func(t *rapid.T) string {
					return strconv.FormatFloat(rapid.Float64Range(-100, 1000).Draw(t, "f"), 'f', 4, 64)
				}),
			).Draw(t, "audioSecondsHdr")

			// Minimal 48-byte audio payload.
			audioPayload := make([]byte, 48)
			ttsLib := &TtsLibrary{
				audioTransport: audioTransport{
					httpClient: &http.Client{
						Transport: propRoundTripFunc(func(*http.Request) (*http.Response, error) {
							hdr := make(http.Header)
							hdr.Set("Content-Type", "audio/wav")
							if headerVal != "" {
								hdr.Set("X-Audio-Seconds", headerVal)
							}
							return &http.Response{
								StatusCode: http.StatusOK,
								Header:     hdr,
								Body:       io.NopCloser(bytes.NewReader(audioPayload)),
							}, nil
						}),
					},
				},
			}
			res, err := ttsLib.postSynthesis(context.Background(), "http://127.0.0.1:8081", keyPath, TtsSynthesizeRequest{Input: "hello"})
			if err != nil {
				t.Fatalf("postSynthesis failed for X-Audio-Seconds=%q: %v", headerVal, err)
			}
			if math.IsNaN(res.DurationSeconds) || math.IsInf(res.DurationSeconds, 0) || res.DurationSeconds < 0 {
				t.Fatalf("invalid DurationSeconds=%v for X-Audio-Seconds=%q", res.DurationSeconds, headerVal)
			}
		})
	})
}

// Regression property test for commit 87bc233a7 (bug class: setup-cli-bounded-jsonl-stream-and-terminal-events).
func TestPropertySetupCLI87bc233a7BoundedJSONLStreamAndTerminalEvents(t *testing.T) {
	t.Run("ForwardPrepareLineAndWritePrepareCancelled", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Arbitrary bytes never panic.
			raw := rapid.SliceOfN(rapid.Byte(), 0, 256).Draw(t, "raw")
			var buf bytes.Buffer
			_, _ = forwardPrepareLine(&buf, raw)

			// Valid progress line forwards JSONL to w.
			done := rapid.Int64Range(0, 1000).Draw(t, "done")
			total := rapid.Int64Range(0, 2000).Draw(t, "total")
			progLine, _ := json.Marshal(map[string]any{
				"event": "progress",
				"phase": "download",
				"done":  done,
				"total": total,
			})
			buf.Reset()
			ev, ok := forwardPrepareLine(&buf, progLine)
			if !ok || ev.Event != "progress" || buf.Len() == 0 {
				t.Fatalf("progress line not forwarded: ev=%+v ok=%v buf=%q", ev, ok, buf.String())
			}

			// writePrepareCancelled always emits valid PrepareEvent with Code == "CANCELLED" and returns ctx.Err().
			useDeadline := rapid.Bool().Draw(t, "useDeadline")
			var ctx context.Context
			var cancel context.CancelFunc
			var wantErr error
			if useDeadline {
				ctx, cancel = context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
				wantErr = context.DeadlineExceeded
			} else {
				ctx, cancel = context.WithCancel(context.Background())
				cancel()
				wantErr = context.Canceled
			}
			defer cancel()

			buf.Reset()
			err := writePrepareCancelled(ctx, &buf)
			if !errors.Is(err, wantErr) {
				t.Fatalf("writePrepareCancelled err=%v want %v", err, wantErr)
			}
			var decoded PrepareEvent
			if uErr := json.Unmarshal(bytes.TrimSpace(buf.Bytes()), &decoded); uErr != nil {
				t.Fatalf("writePrepareCancelled emitted invalid JSON %q: %v", buf.String(), uErr)
			}
			if decoded.Code != "CANCELLED" || decoded.Event != "error" {
				t.Fatalf("writePrepareCancelled event=%+v want error/CANCELLED", decoded)
			}

			// streamLibraryAction with already-cancelled context returns ctx.Err() and emits CANCELLED without spawning.
			buf.Reset()
			cancelSession := oneShotLibrary(&Tool{}, nil, "")
			defer cancelSession.Close()
			evPtr, sErr := streamLibraryAction(ctx, cancelSession, Action{Name: ActionDownload, Model: "m1"}, &buf)
			if !errors.Is(sErr, wantErr) || evPtr == nil || evPtr.Code != "CANCELLED" {
				t.Fatalf("streamLibraryAction(cancelled) = (%+v, %v), want CANCELLED/%v", evPtr, sErr, wantErr)
			}
		})
	})

	t.Run("StreamLibraryActionBoundedLinesAndTerminalPreservation", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX shell stream emitter used for fast high-iteration subprocess property test")
		}
		dir := t.TempDir()
		stateDir := filepath.Join(dir, "state")
		modDir := filepath.Join(dir, "mod")
		if err := os.MkdirAll(stateDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(modDir, 0o700); err != nil {
			t.Fatal(err)
		}
		emitter := filepath.Join(dir, "emit.sh")
		script := "#!/bin/sh\nif [ \"${PROP_EXIT_CODE:-0}\" = \"0\" ]; then exec /bin/cat \"$PROP_STREAM_FILE\"; fi\n/bin/cat \"$PROP_STREAM_FILE\"\nexit \"$PROP_EXIT_CODE\"\n"
		if err := os.WriteFile(emitter, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		tool := Tool{
			Python:          emitter,
			ModuleDirectory: modDir,
			StateDirectory:  stateDir,
			BaseDirectory:   dir,
		}
		// Preallocate oversized line once to keep iterations fast.
		oversizedPrefix := bytes.Repeat([]byte("x"), maxEventLine+512)
		var seq atomic.Int64

		rapid.Check(t, func(t *rapid.T) {
			streamFile := filepath.Join(dir, "stream-"+strconv.FormatInt(seq.Add(1), 10)+".jsonl")
			var streamBuf bytes.Buffer

			// Periodically prepend an oversized line (> maxEventLine) to prove discarding without corrupting subsequent lines.
			includeOversized := rapid.IntRange(0, 3).Draw(t, "includeOversized") == 0
			if includeOversized {
				extra := rapid.IntRange(1, 512).Draw(t, "oversizedExtra")
				streamBuf.Write(oversizedPrefix[:maxEventLine+extra])
				streamBuf.WriteByte('\n')
			}

			// Interleave non-JSON noise lines (even huge total noise > 4000 bytes).
			nNoise := rapid.IntRange(0, 6).Draw(t, "nNoise")
			for range nNoise {
				streamBuf.WriteString("stderr noise " + strings.Repeat("z", 600) + "\n")
			}

			// Pre-terminal progress lines.
			nPreProg := rapid.IntRange(0, 3).Draw(t, "nPreProg")
			for i := range nPreProg {
				fmt.Fprintf(&streamBuf, `{"event":"progress","phase":"download","done":%d,"total":100}`+"\n", i+1)
			}

			// Scenario: 0=terminal result, 1=terminal error, 2=crash with no terminal event.
			scenario := rapid.IntRange(0, 2).Draw(t, "scenario")
			exitCode := "0"
			switch scenario {
			case 0:
				streamBuf.WriteString(`{"event":"result","ok":true,"model":{"id":"m1","state":"loaded","pi_model":"localmodels-lib-m1/m1"}}` + "\n")
			case 1:
				exitCode = "1"
				streamBuf.WriteString(`{"event":"error","ok":false,"code":"LOAD_NO_ROOM","detail":"not enough memory"}` + "\n")
			case 2:
				exitCode = "1"
				streamBuf.WriteString("fatal traceback line " + strings.Repeat("e", 800) + "\n")
			}

			// Trailing progress lines after terminal event must NEVER overwrite earlier result/error.
			nPostProg := rapid.IntRange(0, 3).Draw(t, "nPostProg")
			for i := range nPostProg {
				fmt.Fprintf(&streamBuf, `{"event":"progress","phase":"verify","done":%d,"total":100}`+"\n", i+50)
			}

			if err := os.WriteFile(streamFile, streamBuf.Bytes(), 0o600); err != nil {
				t.Fatalf("write stream file: %v", err)
			}
			defer func() { _ = os.Remove(streamFile) }()

			var out bytes.Buffer
			env := map[string]string{
				"PROP_STREAM_FILE": streamFile,
				"PROP_EXIT_CODE":   exitCode,
			}
			session := oneShotLibrary(&tool, env, "")
			ev, err := streamLibraryAction(context.Background(), session, Action{Name: ActionDownload, Model: "m1"}, &out)
			session.Close()

			switch scenario {
			case 0:
				if err != nil || ev == nil || ev.Event != "result" || !ev.OK || ev.Model != "m1" {
					t.Fatalf("result lost (oversized=%v postProg=%d): ev=%+v err=%v", includeOversized, nPostProg, ev, err)
				}
			case 1:
				if err != nil || ev == nil || ev.Event != "error" || ev.Code != "LOAD_NO_ROOM" {
					t.Fatalf("error event lost (oversized=%v postProg=%d): ev=%+v err=%v", includeOversized, nPostProg, ev, err)
				}
			case 2:
				if err == nil || ev == nil || ev.Event != "error" || ev.Code != CodeToolFailed {
					t.Fatalf("crash without terminal event did not synthesize TOOL_FAILED: ev=%+v err=%v", ev, err)
				}
				if utf8.RuneCountInString(ev.Detail) > 300 {
					t.Fatalf("failure detail exceeded 300 runes: len=%d", utf8.RuneCountInString(ev.Detail))
				}
			}
		})
	})
}
