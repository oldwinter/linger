package workspace

import (
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestWaitRuntimeHomeIdleWaitsForInFlightTouch(t *testing.T) {
	home := filepath.Join(t.TempDir(), "runtime-homes", "codex", "home")
	started := make(chan struct{})
	release := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		beginRuntimeHomeTouch(home)
		close(started)
		<-release
		endRuntimeHomeTouch(home)
	}()
	<-started
	done := make(chan struct{})
	go func() {
		WaitRuntimeHomeIdle(home)
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("WaitRuntimeHomeIdle returned while a touch was still in flight")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("WaitRuntimeHomeIdle did not return after the touch finished")
	}
	wg.Wait()
	WaitRuntimeHomeIdle(home)
}

func TestWaitRuntimeHomeIdleIgnoresTouchesThatStartLater(t *testing.T) {
	home := filepath.Join(t.TempDir(), "runtime-homes", "codex", "later")
	beginRuntimeHomeTouch(home)
	endRuntimeHomeTouch(home)
	done := make(chan struct{})
	go func() {
		WaitRuntimeHomeIdle(home)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("idle wait blocked when no touch was in flight")
	}
	beginRuntimeHomeTouch(home)
	select {
	case <-done:
	default:
		t.Fatal("a later touch reopened a wait that had already observed idle")
	}
	endRuntimeHomeTouch(home)
}
