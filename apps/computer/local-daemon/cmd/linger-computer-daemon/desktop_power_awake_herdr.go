package main

// The local working-agent predicate is inspired by yetone/alma (MIT License,
// Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import (
	"slices"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
)

// herdrCoreAwakeTracker keeps the small, structured subset of herdr-core
// terminal state needed by Desktop's power-awake guard. It deliberately holds
// no terminal output or transport state.
type herdrCoreAwakeTracker struct {
	mu      sync.Mutex
	online  bool
	working map[string]struct{}
	notify  func()
}

func newHerdrCoreAwakeTracker() *herdrCoreAwakeTracker {
	return &herdrCoreAwakeTracker{working: make(map[string]struct{})}
}

func (t *herdrCoreAwakeTracker) SetNotify(notify func()) {
	t.mu.Lock()
	t.notify = notify
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) notifyIfChanged(previousOnline bool, previous map[string]struct{}) {
	if previousOnline == t.online && slices.Equal(sortedKeys(previous), sortedKeys(t.working)) {
		return
	}
	if t.notify != nil {
		t.notify()
	}
}

func (t *herdrCoreAwakeTracker) ResetSnapshot(terminals []herdrcore.Terminal) {
	working := make(map[string]struct{})
	for _, terminal := range terminals {
		if isLocalWorkingCodingAgent(terminal) {
			working[terminal.Address] = struct{}{}
		}
	}
	t.mu.Lock()
	previousOnline, previous := t.online, t.working
	t.online = true
	t.working = working
	t.notifyIfChanged(previousOnline, previous)
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) Upsert(terminal herdrcore.Terminal) {
	t.mu.Lock()
	previousOnline, previous := t.online, cloneSet(t.working)
	if isLocalWorkingCodingAgent(terminal) {
		t.working[terminal.Address] = struct{}{}
	} else {
		delete(t.working, terminal.Address)
	}
	t.notifyIfChanged(previousOnline, previous)
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) Remove(address string) {
	t.mu.Lock()
	previousOnline, previous := t.online, cloneSet(t.working)
	delete(t.working, strings.TrimSpace(address))
	t.notifyIfChanged(previousOnline, previous)
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) MarkOffline() {
	t.mu.Lock()
	previousOnline, previous := t.online, cloneSet(t.working)
	t.online = false
	clear(t.working)
	t.notifyIfChanged(previousOnline, previous)
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) Reset() { t.MarkOffline() }

func (t *herdrCoreAwakeTracker) Snapshot() (ids []string, online bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return sortedKeys(t.working), t.online
}

func sortedKeys(values map[string]struct{}) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

func cloneSet(values map[string]struct{}) map[string]struct{} {
	cloned := make(map[string]struct{}, len(values))
	for key := range values {
		cloned[key] = struct{}{}
	}
	return cloned
}

func isLocalWorkingCodingAgent(terminal herdrcore.Terminal) bool {
	if terminal.State != herdrcore.TerminalStateLive || terminal.Status == nil {
		return false
	}
	machine, _, ok := strings.Cut(strings.TrimSpace(terminal.Address), "/")
	if !ok || !strings.EqualFold(strings.TrimSpace(machine), "local") {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(terminal.Status.State), herdrcore.StatusWorking) &&
		herdrcore.ReportsCodingAssistant(terminal)
}
