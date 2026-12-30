package localmodels

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestE01ModelPresetIdleTTLPresentModifyAndClear(t *testing.T) {
	var req putModelPresetRequest
	if err := json.Unmarshal([]byte(`{"idle_ttl_seconds":30}`), &req); err != nil {
		t.Fatal(err)
	}
	incoming, presence, _, err := parsePutModelPresetPatch([]byte(`{"idle_ttl_seconds":30}`), req)
	if err != nil || !presence.IdleTTLSeconds || incoming.IdleTTLSeconds == nil || *incoming.IdleTTLSeconds != 30 {
		t.Fatalf("set idle ttl parse=%+v presence=%+v err=%v", incoming, presence, err)
	}
	merged := mergeModelPresetPatch(ModelPreset{}, incoming, presence)
	if merged.IdleTTLSeconds == nil || *merged.IdleTTLSeconds != 30 {
		t.Fatal("idle ttl was not persisted")
	}
	var clearReq putModelPresetRequest
	incoming, presence, _, err = parsePutModelPresetPatch([]byte(`{"idle_ttl_seconds":null}`), clearReq)
	if err != nil || !presence.IdleTTLSeconds {
		t.Fatalf("clear idle ttl parse presence=%+v err=%v", presence, err)
	}
	merged = mergeModelPresetPatch(merged, incoming, presence)
	if merged.IdleTTLSeconds != nil {
		t.Fatal("explicit null did not clear idle ttl")
	}
	for _, test := range []struct {
		body string
		want *int64
	}{
		{body: `{"preset":{"idle_ttl_seconds":null},"idle_ttl_seconds":30}`},
		{body: `{"preset":{"idle_ttl_seconds":30}}`, want: ptrInt64(30)},
		{body: `{"idle_ttl_seconds":30}`, want: ptrInt64(30)},
		{body: `{"idle_ttl_seconds":null}`},
	} {
		var request putModelPresetRequest
		if err := json.Unmarshal([]byte(test.body), &request); err != nil {
			t.Fatal(err)
		}
		got, gotPresence, _, err := parsePutModelPresetPatch([]byte(test.body), request)
		if err != nil || !gotPresence.IdleTTLSeconds || !equalInt64Ptr(got.IdleTTLSeconds, test.want) {
			t.Fatalf("body=%s got=%v presence=%v err=%v", test.body, got.IdleTTLSeconds, gotPresence, err)
		}
	}
}

func ptrInt64(value int64) *int64 { return &value }

func TestE01IndependentIdleTTLByModelAndOrigin(t *testing.T) {
	clock := time.Unix(1_000, 0)
	lib := &Library{
		now:                 func() time.Time { return clock },
		idleUnloadTTL:       5 * time.Minute,
		activity:            map[string]*modelActivity{},
		activeLoadedPresets: map[string]*ModelPreset{},
		current:             &wire.LocalModelsSnapshot{Available: true},
	}
	for _, id := range []string{"A", "B", "C", "D"} {
		lib.current.Models = append(lib.current.Models, wire.LocalModel{ID: id, State: "loaded"})
		lib.activity[id] = &modelActivity{lastUsedAt: clock}
	}
	ttlA := int64(30)
	lib.activeLoadedPresets["A"] = &ModelPreset{IdleTTLSeconds: &ttlA}
	lib.setJITModelOriginLocked("B", true)
	lib.setJITModelOriginLocked("C", false)
	lib.setJITModelOriginLocked("D", false)
	lib.activity["D"].activeLeases = 1

	clock = clock.Add(35 * time.Second)
	for id, want := range map[string]bool{"A": true, "B": false, "C": false, "D": false} {
		if got := lib.idlePolicyExpiredLocked(id, clock); got != want {
			t.Fatalf("t=35 %s expired=%v, want %v", id, got, want)
		}
	}
	clock = clock.Add(30 * time.Second)
	for id, want := range map[string]bool{"A": true, "B": true, "C": false, "D": false} {
		if got := lib.idlePolicyExpiredLocked(id, clock); got != want {
			t.Fatalf("t=65 %s expired=%v, want %v", id, got, want)
		}
	}
	lib.idleUnloadTTL = 15 * time.Minute
	if got := lib.idleTTLForModelLocked("A"); got != 30*time.Second {
		t.Fatalf("global reset changed explicit A TTL to %s", got)
	}
	if got := lib.idleTTLForModelLocked("B"); got != defaultJITIdleUnloadTTL {
		t.Fatalf("global reset changed JIT B TTL to %s", got)
	}
	if got := lib.idleTTLForModelLocked("C"); got != 15*time.Minute {
		t.Fatalf("global reset did not change manual C fallback to %s", got)
	}
	lib.activity["D"].activeLeases = 0
	lib.activity["D"].lastUsedAt = clock
	clock = clock.Add(15 * time.Minute)
	if !lib.idlePolicyExpiredLocked("D", clock) {
		t.Fatal("D did not expire at its manual fallback TTL after lease release")
	}
}

func TestE02JITReplacementKeepsManualAndBusyModels(t *testing.T) {
	now := time.Unix(2_000, 0)
	lib := &Library{
		now:       func() time.Time { return now },
		activity:  map[string]*modelActivity{},
		jobs:      map[string]*job{},
		probes:    map[string]*activeProbe{},
		unloading: map[string]int{},
		current: &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{
			{ID: "ManualPinned", State: "loaded"},
			{ID: "JITOlder", State: "loaded"},
			{ID: "JITNewer", State: "loaded"},
			{ID: "JITBusy", State: "loaded"},
		}},
	}
	for _, id := range []string{"ManualPinned", "JITOlder", "JITNewer", "JITBusy"} {
		lib.activity[id] = &modelActivity{lastUsedAt: now}
	}
	lib.activity["JITOlder"].lastUsedAt = now.Add(-2 * time.Minute)
	lib.activity["JITNewer"].lastUsedAt = now.Add(-time.Minute)
	lib.activity["JITBusy"].activeLeases = 1
	lib.setJITModelOriginLocked("ManualPinned", false)
	lib.setJITModelOriginLocked("JITOlder", true)
	lib.setJITModelOriginLocked("JITNewer", true)
	lib.setJITModelOriginLocked("JITBusy", true)

	got := lib.jitIdleReplacementCandidatesLocked("JITNew")
	if !reflect.DeepEqual(got, []string{"JITOlder"}) {
		t.Fatalf("replacement candidates=%v, want [JITOlder]", got)
	}
	lib.setJITModelOriginLocked("JITOlder", false)
	if got := lib.jitIdleReplacementCandidatesLocked("JITNew"); len(got) != 1 || got[0] != "JITNewer" {
		t.Fatalf("manual model became an eviction candidate: %v", got)
	}
	lib.activity["JITNewer"].activeLeases = 1
	if got := lib.jitIdleReplacementCandidatesLocked("JITNew"); len(got) != 0 {
		t.Fatalf("busy JIT model became an eviction candidate: %v", got)
	}
}

func TestE02FastPathReplacementAndIdleHealthThrottle(t *testing.T) {
	now := time.Unix(3_000, 0)
	lib := &Library{
		current: &wire.LocalModelsSnapshot{Available: true, Models: []wire.LocalModel{
			{ID: "ManualResident", State: "loaded"}, {ID: "JITOld", State: "loaded"},
		}},
		activity: map[string]*modelActivity{
			"ManualResident": {lastUsedAt: now}, "JITOld": {lastUsedAt: now.Add(-time.Minute)},
		},
		jitOrigins: map[string]jitModelOrigin{"JITOld": jitModelOriginAuto, "ManualResident": jitModelOriginManual},
		jobs:       map[string]*job{}, probes: map[string]*activeProbe{}, prefixWarmups: map[string]*activePrefixWarmup{}, unloading: map[string]int{},
		idleSweepInterval: 500 * time.Millisecond,
	}
	action, replacements := lib.prepareJITLoadAction(Action{Name: ActionLoad, Model: "JITNew"}, true)
	if action.Name != ActionLoad || len(replacements) != 1 || replacements[0] != "JITOld" {
		t.Fatalf("fast path replacements=%v action=%+v", replacements, action)
	}
	firstDue, firstAt := lib.idleHealthCheckDue(time.Time{})
	secondDue, _ := lib.idleHealthCheckDue(firstAt)
	if !firstDue || secondDue {
		t.Fatalf("health check throttle due=%v then=%v", firstDue, secondDue)
	}
}

func TestE01IdleSweeperStartsOnDemandWhenTTLIsDisabled(t *testing.T) {
	fake := newFakeTool(t)
	lib := New(Options{Tool: &fake.tool, IdleUnloadTTL: -1})
	defer lib.Close()
	state := lib.tuningState()
	state.mu.Lock()
	started := state.sweeperStarted
	state.mu.Unlock()
	if started {
		t.Fatal("idle sweeper started without a global or per-model TTL policy")
	}
	done := make(chan struct{})
	go func() {
		lib.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		lib.Close()
		t.Fatal("library wait remained blocked without an idle sweeper demand")
	}
}
