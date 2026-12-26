package ux

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

// MutesPinsSnapshot captures the full persisted mute and pin configuration.
type MutesPinsSnapshot struct {
	MutedPanes      []string `json:"muted_panes"`
	MutedWorkspaces []string `json:"muted_workspaces"`
	PinnedPanes     []string `json:"pinned_panes"`
	UpdatedAt       string   `json:"updated_at"`
}

// MutesUpdateRequest mutates per-pane or per-workspace mute flags.
type MutesUpdateRequest struct {
	Address   string `json:"address,omitempty"`
	Workspace string `json:"workspace,omitempty"`
	Muted     bool   `json:"muted"`
}

// PinsUpdateRequest mutates cross-device synced pin state for a pane.
type PinsUpdateRequest struct {
	Address string `json:"address"`
	Pinned  bool   `json:"pinned"`
}

// MutesPinsStore persists per-pane/workspace mutes and cross-device synced pins
// atomically (0600) under $XDG_STATE_HOME/linger/herdr-core/mutes-pins.json.
type MutesPinsStore struct {
	mu              sync.RWMutex
	filePath        string
	now             func() time.Time
	mutedPanes      map[string]struct{}
	mutedWorkspaces map[string]struct{}
	pinnedPanes     map[string]int64
	updatedAt       time.Time
}

// NewMutesPinsStore creates a MutesPinsStore and loads persisted state if present.
func NewMutesPinsStore(stateDir string, now func() time.Time) *MutesPinsStore {
	if now == nil {
		now = time.Now
	}
	filePath := ""
	if strings.TrimSpace(stateDir) != "" {
		filePath = filepath.Join(stateDir, "mutes-pins.json")
	}
	s := &MutesPinsStore{
		filePath:        filePath,
		now:             now,
		mutedPanes:      make(map[string]struct{}),
		mutedWorkspaces: make(map[string]struct{}),
		pinnedPanes:     make(map[string]int64),
	}
	s.loadLocked()
	return s
}

func (s *MutesPinsStore) loadLocked() {
	if s.filePath == "" {
		return
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		return
	}
	var snap MutesPinsSnapshot
	if json.Unmarshal(raw, &snap) != nil {
		return
	}
	for _, p := range snap.MutedPanes {
		if p = strings.TrimSpace(p); p != "" {
			s.mutedPanes[p] = struct{}{}
		}
	}
	for _, w := range snap.MutedWorkspaces {
		if w = strings.TrimSpace(w); w != "" {
			s.mutedWorkspaces[w] = struct{}{}
		}
	}
	for i, p := range snap.PinnedPanes {
		if p = strings.TrimSpace(p); p != "" {
			s.pinnedPanes[p] = int64(i + 1)
		}
	}
	if ts, err := time.Parse(time.RFC3339, snap.UpdatedAt); err == nil {
		s.updatedAt = ts
	}
}

func (s *MutesPinsStore) snapshotLocked() MutesPinsSnapshot {
	mutedPanes := make([]string, 0, len(s.mutedPanes))
	for p := range s.mutedPanes {
		mutedPanes = append(mutedPanes, p)
	}
	sort.Strings(mutedPanes)

	mutedWorkspaces := make([]string, 0, len(s.mutedWorkspaces))
	for w := range s.mutedWorkspaces {
		mutedWorkspaces = append(mutedWorkspaces, w)
	}
	sort.Strings(mutedWorkspaces)

	type pinOrder struct {
		addr  string
		order int64
	}
	pins := make([]pinOrder, 0, len(s.pinnedPanes))
	for p, ord := range s.pinnedPanes {
		pins = append(pins, pinOrder{addr: p, order: ord})
	}
	sort.Slice(pins, func(i, j int) bool {
		if pins[i].order != pins[j].order {
			return pins[i].order < pins[j].order
		}
		return pins[i].addr < pins[j].addr
	})
	pinnedPanes := make([]string, 0, len(pins))
	for _, p := range pins {
		pinnedPanes = append(pinnedPanes, p.addr)
	}

	ts := s.updatedAt
	if ts.IsZero() {
		ts = s.now().UTC()
	}
	return MutesPinsSnapshot{
		MutedPanes:      mutedPanes,
		MutedWorkspaces: mutedWorkspaces,
		PinnedPanes:     pinnedPanes,
		UpdatedAt:       ts.UTC().Format(time.RFC3339),
	}
}

func (s *MutesPinsStore) saveLocked() error {
	if s.filePath == "" {
		return nil
	}
	snap := s.snapshotLocked()
	encoded, err := json.MarshalIndent(snap, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(s.filePath, append(encoded, '\n'))
}

// SetMute updates per-pane and/or per-workspace mute state and persists atomically.
func (s *MutesPinsStore) SetMute(req MutesUpdateRequest) (MutesPinsSnapshot, error) {
	if s == nil {
		return MutesPinsSnapshot{}, errors.New("mutes store is nil")
	}
	addr := strings.TrimSpace(req.Address)
	ws := strings.TrimSpace(req.Workspace)
	if addr == "" && ws == "" {
		return MutesPinsSnapshot{}, errors.New("address or workspace is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if addr != "" {
		if req.Muted {
			s.mutedPanes[addr] = struct{}{}
		} else {
			delete(s.mutedPanes, addr)
		}
	}
	if ws != "" {
		if req.Muted {
			s.mutedWorkspaces[ws] = struct{}{}
		} else {
			delete(s.mutedWorkspaces, ws)
		}
	}
	s.updatedAt = s.now().UTC()
	if err := s.saveLocked(); err != nil {
		return MutesPinsSnapshot{}, err
	}
	return s.snapshotLocked(), nil
}

// SetPin updates cross-device synced pin state for address and persists atomically.
func (s *MutesPinsStore) SetPin(req PinsUpdateRequest) (MutesPinsSnapshot, error) {
	if s == nil {
		return MutesPinsSnapshot{}, errors.New("pins store is nil")
	}
	addr := strings.TrimSpace(req.Address)
	if addr == "" {
		return MutesPinsSnapshot{}, errors.New("address is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if req.Pinned {
		if _, exists := s.pinnedPanes[addr]; !exists {
			s.pinnedPanes[addr] = s.now().UnixNano()
		}
	} else {
		delete(s.pinnedPanes, addr)
	}
	s.updatedAt = s.now().UTC()
	if err := s.saveLocked(); err != nil {
		return MutesPinsSnapshot{}, err
	}
	return s.snapshotLocked(), nil
}

// IsMuted reports whether address or its workspace is muted.
// Integrates cleanly with proactive.PhoneAlertGate to suppress phone pushes
// without dropping TeamHub state updates.
func (s *MutesPinsStore) IsMuted(address, workspace string) bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if addr := strings.TrimSpace(address); addr != "" {
		if _, ok := s.mutedPanes[addr]; ok {
			return true
		}
	}
	if ws := strings.TrimSpace(workspace); ws != "" {
		if _, ok := s.mutedWorkspaces[ws]; ok {
			return true
		}
	}
	return false
}

// IsPinned reports whether address is pinned.
func (s *MutesPinsStore) IsPinned(address string) bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.pinnedPanes[strings.TrimSpace(address)]
	return ok
}

// Snapshot returns the current mutes and pins snapshot.
func (s *MutesPinsStore) Snapshot() MutesPinsSnapshot {
	if s == nil {
		return MutesPinsSnapshot{
			MutedPanes:      []string{},
			MutedWorkspaces: []string{},
			PinnedPanes:     []string{},
		}
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.snapshotLocked()
}
