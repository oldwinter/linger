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
	health  *herdrcore.PaneHealthEvaluator
}

func newHerdrCoreAwakeTracker() *herdrCoreAwakeTracker {
	return &herdrCoreAwakeTracker{working: make(map[string]struct{})}
}

func (t *herdrCoreAwakeTracker) SetNotify(notify func()) {
	t.mu.Lock()
	t.notify = notify
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) SetPaneHealth(health *herdrcore.PaneHealthEvaluator) {
	t.mu.Lock()
	t.health = health
	t.mu.Unlock()
}

func (t *herdrCoreAwakeTracker) changedLocked(previousOnline bool, previous map[string]struct{}) bool {
	return previousOnline != t.online || !slices.Equal(sortedKeys(previous), sortedKeys(t.working))
}

func (t *herdrCoreAwakeTracker) ResetSnapshot(terminals []herdrcore.Terminal) {
	working := make(map[string]struct{})
	for _, terminal := range terminals {
		terminal = t.applyCachedHealth(terminal)
		if isLocalWorkingCodingAgent(terminal) {
			working[strings.TrimSpace(terminal.Address)] = struct{}{}
		}
	}
	t.mu.Lock()
	previousOnline, previous, notify := t.online, t.working, t.notify
	t.online = true
	t.working = working
	changed := t.changedLocked(previousOnline, previous)
	t.mu.Unlock()
	if changed && notify != nil {
		notify()
	}
}

func (t *herdrCoreAwakeTracker) Upsert(terminal herdrcore.Terminal) {
	terminal = t.applyCachedHealth(terminal)
	address := strings.TrimSpace(terminal.Address)
	if address == "" {
		return
	}
	terminal.Address = address
	t.mu.Lock()
	previousOnline, previous, notify := t.online, cloneSet(t.working), t.notify
	if isLocalWorkingCodingAgent(terminal) {
		t.working[address] = struct{}{}
	} else {
		delete(t.working, address)
	}
	changed := t.changedLocked(previousOnline, previous)
	t.mu.Unlock()
	if changed && notify != nil {
		notify()
	}
}

func (t *herdrCoreAwakeTracker) Remove(address string) {
	t.mu.Lock()
	previousOnline, previous, notify := t.online, cloneSet(t.working), t.notify
	delete(t.working, strings.TrimSpace(address))
	changed := t.changedLocked(previousOnline, previous)
	t.mu.Unlock()
	if changed && notify != nil {
		notify()
	}
}

func (t *herdrCoreAwakeTracker) MarkOffline() {
	t.mu.Lock()
	previousOnline, previous, notify := t.online, cloneSet(t.working), t.notify
	t.online = false
	clear(t.working)
	changed := t.changedLocked(previousOnline, previous)
	t.mu.Unlock()
	if changed && notify != nil {
		notify()
	}
}

func (t *herdrCoreAwakeTracker) Reset() { t.MarkOffline() }

func (t *herdrCoreAwakeTracker) Snapshot() (ids []string, online bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return sortedKeys(t.working), t.online
}

func (t *herdrCoreAwakeTracker) applyCachedHealth(terminal herdrcore.Terminal) herdrcore.Terminal {
	t.mu.Lock()
	health := t.health
	t.mu.Unlock()
	if health == nil {
		return terminal
	}
	return health.ApplyCached(terminal)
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
	if terminal.Health != nil && terminal.Health.Kind != "" && terminal.Health.Kind != herdrcore.PaneHealthOK {
		return false
	}
	address := strings.TrimSpace(terminal.Address)
	if address == "" {
		return false
	}
	if machine, name, ok := strings.Cut(address, "/"); ok {
		if !strings.EqualFold(strings.TrimSpace(machine), "local") || strings.TrimSpace(name) == "" {
			return false
		}
	}
	return strings.EqualFold(strings.TrimSpace(terminal.Status.State), herdrcore.StatusWorking) &&
		herdrcore.ReportsCodingAssistant(terminal)
}
