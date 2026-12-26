package main

import (
	"context"
	"encoding/json"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

type fakePowerAwakeStatusSource struct {
	mu           sync.Mutex
	activeOps    int
	executingOps int
	modelInvokes int
	gatewayReqs  int
	busyModelIDs []string
	herdrIDs     []string
	herdrOnline  *bool
	notifyCh     chan struct{}
}

func (f *fakePowerAwakeStatusSource) GatewayState() string { return "connected" }
func (f *fakePowerAwakeStatusSource) ActiveOperationCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.activeOps
}
func (f *fakePowerAwakeStatusSource) ActiveExecutingOperationCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.executingOps
}
func (f *fakePowerAwakeStatusSource) ActiveModelInvokeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.modelInvokes
}
func (f *fakePowerAwakeStatusSource) ActiveComputerUseApps() []localtools.ComputerUseApp {
	return nil
}
func (f *fakePowerAwakeStatusSource) ActiveGatewayRequestCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.gatewayReqs
}
func (f *fakePowerAwakeStatusSource) LocalModelBusyIDs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.busyModelIDs)
}
func (f *fakePowerAwakeStatusSource) HerdrCoreWorkingIDs() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.herdrIDs)
}
func (f *fakePowerAwakeStatusSource) HerdrCoreWatchOnline() *bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.herdrOnline == nil {
		return nil
	}
	online := *f.herdrOnline
	return &online
}
func (f *fakePowerAwakeStatusSource) StatusNotify() <-chan struct{} {
	return f.notifyCh
}

func TestDesktopStatusCopiesAndComparesHerdrCoreFields(t *testing.T) {
	online := true
	src := &fakePowerAwakeStatusSource{
		herdrIDs:    []string{"local/z", "local/a", "local/a"},
		herdrOnline: &online,
	}
	status := buildDesktopStatus(src, desktopIdentity{})
	if !slices.Equal(status.HerdrCoreWorkingIDs, []string{"local/a", "local/z"}) {
		t.Fatalf("working IDs = %v", status.HerdrCoreWorkingIDs)
	}
	clone := cloneDesktopStatus(status)
	if !desktopStatusEqual(status, clone) || clone.HerdrCoreWatchOnline == status.HerdrCoreWatchOnline {
		t.Fatal("clone did not preserve independent herdr fields")
	}
	clone.HerdrCoreWorkingIDs[0] = "mutated"
	if status.HerdrCoreWorkingIDs[0] != "local/a" {
		t.Fatal("clone shared working IDs")
	}
	clone.HerdrCoreWatchOnline = nil
	if desktopStatusEqual(status, clone) {
		t.Fatal("desktopStatusEqual ignored herdr online change")
	}
}

func TestDesktopStatusReportsExecutingSplitAndImmediateGatewayPush(t *testing.T) {
	t.Parallel()

	src := &fakePowerAwakeStatusSource{
		activeOps:    1,
		executingOps: 0, // waiting for approval
		notifyCh:     make(chan struct{}, 1),
	}

	frames := make(chan desktopStatus, 8)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Use a long ticker interval (10s) to prove StatusNotify pushes immediately.
	go reportDesktopStatus(ctx, func(v any) error {
		raw, err := json.Marshal(v)
		if err != nil {
			return err
		}
		var st desktopStatus
		if err := json.Unmarshal(raw, &st); err != nil {
			return err
		}
		frames <- st
		return nil
	}, src, 10*time.Second)

	readFrame := func() desktopStatus {
		t.Helper()
		select {
		case st := <-frames:
			return st
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for desktopStatus frame")
			return desktopStatus{}
		}
	}

	// Initial frame carries active_operations=1, executing_operations=0.
	first := readFrame()
	if first.ActiveOperations != 1 {
		t.Fatalf("first.ActiveOperations = %d, want 1", first.ActiveOperations)
	}
	if first.ExecutingOperations == nil || *first.ExecutingOperations != 0 {
		t.Fatalf("first.ExecutingOperations = %v, want 0", first.ExecutingOperations)
	}
	if first.ActiveGatewayRequests == nil || *first.ActiveGatewayRequests != 0 {
		t.Fatalf("first.ActiveGatewayRequests = %v, want 0", first.ActiveGatewayRequests)
	}

	// Simulate an immediate Unified Gateway request + local model download and trigger notifyCh.
	src.mu.Lock()
	src.gatewayReqs = 1
	src.busyModelIDs = []string{"qwen3-8b", "speech:sensevoice"}
	src.mu.Unlock()
	src.notifyCh <- struct{}{}

	second := readFrame()
	if second.ActiveGatewayRequests == nil || *second.ActiveGatewayRequests != 1 {
		t.Fatalf("second.ActiveGatewayRequests = %v, want 1", second.ActiveGatewayRequests)
	}
	if !slices.Equal(second.LocalModelBusyIDs, []string{"qwen3-8b", "speech:sensevoice"}) {
		t.Fatalf("second.LocalModelBusyIDs = %v, want [qwen3-8b speech:sensevoice]", second.LocalModelBusyIDs)
	}

	// Request finishes -> immediate push clears gateway count while busy model stays.
	src.mu.Lock()
	src.gatewayReqs = 0
	src.mu.Unlock()
	src.notifyCh <- struct{}{}

	third := readFrame()
	if third.ActiveGatewayRequests == nil || *third.ActiveGatewayRequests != 0 {
		t.Fatalf("third.ActiveGatewayRequests = %v, want 0", third.ActiveGatewayRequests)
	}
}
