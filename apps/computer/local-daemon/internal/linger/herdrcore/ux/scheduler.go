package ux

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

const (
	// ScheduledSendRecheckInterval waits 3 seconds whenever a target terminal
	// is busy or blocked so scheduled sends never answer an approval prompt.
	ScheduledSendRecheckInterval = 3 * time.Second
	// ResumeResetBuffer adds 30 seconds after provider quota reset_at before
	// sending the auto-resume command.
	ResumeResetBuffer = 30 * time.Second
	// ResumeAntiBounceWindow prevents repeated auto-resume fires within 60s.
	ResumeAntiBounceWindow = 60 * time.Second
	// MaxScheduledSends bounds stored scheduled send records.
	MaxScheduledSends = 256
)

// ScheduledSend represents one queued message scheduled for delivery when a
// terminal becomes idle (never while blocked on an approval prompt).
type ScheduledSend struct {
	ID            string `json:"id"`
	Address       string `json:"address"`
	Text          string `json:"text"`
	ScheduledFor  string `json:"scheduled_for"`
	NextCheckAt   string `json:"next_check_at"`
	Status        string `json:"status"` // "pending" | "deferred_busy" | "deferred_blocked" | "sent"
	Attempts      int    `json:"attempts"`
	CreatedAt     string `json:"created_at"`
	LastCheckedAt string `json:"last_checked_at,omitempty"`
}

// ScheduledResume represents a quota auto-resume timer for one terminal.
type ScheduledResume struct {
	Address      string `json:"address"`
	ResumeCmd    string `json:"resume_cmd"`
	WindowKind   string `json:"window_kind,omitempty"`
	ResetAt      string `json:"reset_at,omitempty"`
	ResumeAt     string `json:"resume_at"`
	SnoozedUntil string `json:"snoozed_until,omitempty"`
	LastFiredAt  string `json:"last_fired_at,omitempty"`
	Status       string `json:"status"` // "scheduled" | "snoozed" | "resumed"
	CreatedAt    string `json:"created_at"`
}

// SchedulerStore manages scheduled sends (3s busy/blocked recheck guard) and
// quota auto-resume timers (reset_at + 30s / window backoff, 60s anti-bounce,
// snooze) with atomic 0600 persistence under $XDG_STATE_HOME/linger/herdr-core/.
type SchedulerStore struct {
	mu                   sync.Mutex
	sendTick, resumeTick sync.Mutex
	sendsPath            string
	resumesPath          string
	now                  func() time.Time
	sends                map[string]ScheduledSend
	resumes              map[string]ScheduledResume
	lastResume           map[string]time.Time
}

// NewSchedulerStore constructs a SchedulerStore and loads persisted state.
func NewSchedulerStore(stateDir string, now func() time.Time) *SchedulerStore {
	if now == nil {
		now = time.Now
	}
	sendsPath := ""
	resumesPath := ""
	if strings.TrimSpace(stateDir) != "" {
		sendsPath = filepath.Join(stateDir, "scheduled-sends.json")
		resumesPath = filepath.Join(stateDir, "scheduled-resumes.json")
	}
	s := &SchedulerStore{
		sendsPath:   sendsPath,
		resumesPath: resumesPath,
		now:         now,
		sends:       make(map[string]ScheduledSend),
		resumes:     make(map[string]ScheduledResume),
		lastResume:  make(map[string]time.Time),
	}
	s.loadLocked()
	return s
}

func (s *SchedulerStore) loadLocked() {
	if s.sendsPath != "" {
		if raw, err := os.ReadFile(s.sendsPath); err == nil {
			var list []ScheduledSend
			if json.Unmarshal(raw, &list) == nil {
				for _, item := range list {
					if item.ID != "" {
						s.sends[item.ID] = item
					}
				}
			}
		}
	}
	if s.resumesPath != "" {
		if raw, err := os.ReadFile(s.resumesPath); err == nil {
			var list []ScheduledResume
			if json.Unmarshal(raw, &list) == nil {
				for _, item := range list {
					if item.Address != "" {
						s.resumes[item.Address] = item
						if last, err := time.Parse(time.RFC3339, item.LastFiredAt); err == nil {
							s.lastResume[item.Address] = last
						}
					}
				}
			}
		}
	}
}

func (s *SchedulerStore) saveSendsLocked() error {
	if s.sendsPath == "" {
		return nil
	}
	list := make([]ScheduledSend, 0, len(s.sends))
	for _, item := range s.sends {
		list = append(list, item)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].ScheduledFor < list[j].ScheduledFor
	})
	encoded, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(s.sendsPath, append(encoded, '\n'))
}

func (s *SchedulerStore) saveResumesLocked() error {
	if s.resumesPath == "" {
		return nil
	}
	list := make([]ScheduledResume, 0, len(s.resumes))
	for _, item := range s.resumes {
		list = append(list, item)
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].Address < list[j].Address
	})
	encoded, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(s.resumesPath, append(encoded, '\n'))
}

// ListScheduledSends lists scheduled sends, optionally filtered by address.
func (s *SchedulerStore) ListScheduledSends(address string) []ScheduledSend {
	if s == nil {
		return []ScheduledSend{}
	}
	addr := strings.TrimSpace(address)
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]ScheduledSend, 0, len(s.sends))
	for _, item := range s.sends {
		if addr != "" && item.Address != addr {
			continue
		}
		out = append(out, item)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].ScheduledFor != out[j].ScheduledFor {
			return out[i].ScheduledFor < out[j].ScheduledFor
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// PutScheduledSend creates or updates a scheduled send for address.
func (s *SchedulerStore) PutScheduledSend(id, address, text string, sendAt time.Time) (ScheduledSend, error) {
	if s == nil {
		return ScheduledSend{}, errors.New("scheduler store is nil")
	}
	addr := strings.TrimSpace(address)
	if addr == "" || strings.TrimSpace(text) == "" {
		return ScheduledSend{}, errors.New("address and text are required")
	}
	now := s.now().UTC()
	immediate := sendAt.IsZero()
	if immediate {
		sendAt = now
	}
	id = strings.TrimSpace(id)
	if id == "" {
		sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%s|%d", addr, text, now.UnixNano())))
		id = "ss-" + hex.EncodeToString(sum[:8])
	}
	item := ScheduledSend{
		ID:           id,
		Address:      addr,
		Text:         text,
		ScheduledFor: sendAt.UTC().Format(time.RFC3339),
		NextCheckAt:  sendAt.UTC().Format(time.RFC3339),
		Status:       "pending",
		CreatedAt:    now.Format(time.RFC3339),
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.sends[id]; ok && old.Address == addr && old.Text == text && (immediate || old.ScheduledFor == item.ScheduledFor) {
		return old, nil
	}
	if _, exists := s.sends[id]; !exists && len(s.sends) >= MaxScheduledSends {
		// Evict oldest single entry.
		oldestID := ""
		oldestAt := ""
		for existingID, existing := range s.sends {
			if oldestID == "" || existing.CreatedAt < oldestAt {
				oldestID = existingID
				oldestAt = existing.CreatedAt
			}
		}
		if oldestID != "" {
			delete(s.sends, oldestID)
		}
	}
	s.sends[id] = item
	if err := s.saveSendsLocked(); err != nil {
		return ScheduledSend{}, err
	}
	return item, nil
}

// DeleteScheduledSend removes a scheduled send by ID or clears all sends for address.
func (s *SchedulerStore) DeleteScheduledSend(id, address string) (int, error) {
	if s == nil {
		return 0, errors.New("scheduler store is nil")
	}
	id = strings.TrimSpace(id)
	addr := strings.TrimSpace(address)
	if id == "" && addr == "" {
		return 0, errors.New("id or address is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	removed := 0
	if id != "" {
		if _, ok := s.sends[id]; ok {
			delete(s.sends, id)
			removed = 1
		}
	} else {
		for k, item := range s.sends {
			if item.Address == addr {
				delete(s.sends, k)
				removed++
			}
		}
	}
	if removed > 0 {
		if err := s.saveSendsLocked(); err != nil {
			return removed, err
		}
	}
	return removed, nil
}

// TickScheduledSends inspects due scheduled sends. If the target terminal is
// busy (working) or blocked (approval prompt), it defers NextCheckAt by 3s and
// NEVER dispatches so it can never accidentally answer a permission prompt.
func (s *SchedulerStore) TickScheduledSends(
	ctx context.Context,
	getStatus func(ctx context.Context, address string) (state string, ok bool),
	dispatch func(ctx context.Context, address, text string) error,
) []ScheduledSend {
	if s == nil || getStatus == nil || dispatch == nil {
		return nil
	}
	if !s.sendTick.TryLock() {
		return nil
	}
	defer s.sendTick.Unlock()
	now := s.now().UTC()
	s.mu.Lock()
	due := make([]ScheduledSend, 0)
	for _, item := range s.sends {
		if item.Status == "sent" {
			continue
		}
		nextAt, err := time.Parse(time.RFC3339, item.NextCheckAt)
		if err != nil {
			nextAt = now
		}
		if !now.Before(nextAt) {
			due = append(due, item)
		}
	}
	s.mu.Unlock()

	var dispatched []ScheduledSend
	for _, item := range due {
		if ctx.Err() != nil {
			break
		}
		status, ok := getStatus(ctx, item.Address)
		// The status RPC can outlive cancellation, deletion, or replacement.
		s.mu.Lock()
		current := s.sends[item.ID]
		s.mu.Unlock()
		if !ok || current != item || ctx.Err() != nil {
			continue
		}
		switch status {
		case herdrcore.StatusBlocked:
			s.deferSend(item, "deferred_blocked", now.Add(ScheduledSendRecheckInterval))
		case herdrcore.StatusWorking:
			s.deferSend(item, "deferred_busy", now.Add(ScheduledSendRecheckInterval))
		case herdrcore.StatusIdle, herdrcore.StatusDone, "":
			if err := dispatch(ctx, item.Address, item.Text); err != nil {
				s.deferSend(item, "deferred_busy", now.Add(ScheduledSendRecheckInterval))
				continue
			}
			s.mu.Lock()
			if cur := s.sends[item.ID]; cur == item {
				cur.Status = "sent"
				cur.Attempts++
				cur.LastCheckedAt = now.Format(time.RFC3339)
				s.sends[item.ID] = cur
				_ = s.saveSendsLocked()
				dispatched = append(dispatched, cur)
			}
			s.mu.Unlock()
		}
	}
	return dispatched
}

func (s *SchedulerStore) deferSend(item ScheduledSend, status string, nextCheck time.Time) {
	id := item.ID
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.sends[id]
	if cur != item {
		return
	}
	cur.Status = status
	cur.Attempts++
	cur.LastCheckedAt = s.now().UTC().Format(time.RFC3339)
	cur.NextCheckAt = nextCheck.UTC().Format(time.RFC3339)
	s.sends[id] = cur
	_ = s.saveSendsLocked()
}

// ScheduleResume schedules an auto-resume for address at reset_at + 30s (or
// window backoff when reset_at is omitted), supporting optional snoozeSeconds.
func (s *SchedulerStore) ScheduleResume(
	address, resumeCmd, resetAtRaw, windowKind string,
	snoozeSeconds int,
) (ScheduledResume, error) {
	if s == nil {
		return ScheduledResume{}, errors.New("scheduler store is nil")
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return ScheduledResume{}, errors.New("address is required")
	}
	now := s.now().UTC()
	var resumeAt time.Time
	status := "scheduled"
	snoozedUntil := ""

	if snoozeSeconds > 0 {
		resumeAt = now.Add(time.Duration(snoozeSeconds) * time.Second)
		snoozedUntil = resumeAt.Format(time.RFC3339)
		status = "snoozed"
	} else if trimmed := strings.TrimSpace(resetAtRaw); trimmed != "" {
		parsed, err := time.Parse(time.RFC3339, trimmed)
		if err != nil {
			return ScheduledResume{}, errors.New("reset_at must be an RFC3339 timestamp")
		}
		resumeAt = parsed.UTC().Add(ResumeResetBuffer)
	} else {
		resumeAt = now.Add(windowBackoffDuration(windowKind))
	}

	if resumeCmd = strings.TrimSpace(resumeCmd); resumeCmd == "" {
		resumeCmd = "continue"
	}

	entry := ScheduledResume{
		Address:      addr,
		ResumeCmd:    resumeCmd,
		WindowKind:   strings.TrimSpace(windowKind),
		ResetAt:      strings.TrimSpace(resetAtRaw),
		ResumeAt:     resumeAt.UTC().Format(time.RFC3339),
		SnoozedUntil: snoozedUntil,
		Status:       status,
		CreatedAt:    now.Format(time.RFC3339),
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if last, ok := s.lastResume[addr]; ok {
		entry.LastFiredAt = last.UTC().Format(time.RFC3339)
	}
	s.resumes[addr] = entry
	if err := s.saveResumesLocked(); err != nil {
		return ScheduledResume{}, err
	}
	return entry, nil
}

// DeleteScheduledResume cancels any pending auto-resume for address.
func (s *SchedulerStore) DeleteScheduledResume(address string) (bool, error) {
	if s == nil {
		return false, errors.New("scheduler store is nil")
	}
	addr := strings.TrimSpace(address)
	if addr == "" {
		return false, errors.New("address is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.resumes[addr]; !ok {
		return false, nil
	}
	delete(s.resumes, addr)
	return true, s.saveResumesLocked()
}

// TickScheduledResumes fires due quota auto-resumes while enforcing the 60s
// anti-bounce guard per terminal.
func (s *SchedulerStore) TickScheduledResumes(
	ctx context.Context,
	dispatch func(ctx context.Context, address, resumeCmd string) error,
) []ScheduledResume {
	if s == nil || dispatch == nil {
		return nil
	}
	if !s.resumeTick.TryLock() {
		return nil
	}
	defer s.resumeTick.Unlock()
	now := s.now().UTC()
	s.mu.Lock()
	due := make([]ScheduledResume, 0)
	for _, item := range s.resumes {
		if item.Status == "resumed" {
			continue
		}
		targetAt, err := time.Parse(time.RFC3339, item.ResumeAt)
		if err != nil || now.Before(targetAt) {
			continue
		}
		if last, ok := s.lastResume[item.Address]; ok && now.Sub(last) < ResumeAntiBounceWindow {
			continue
		}
		due = append(due, item)
	}
	s.mu.Unlock()

	var fired []ScheduledResume
	for _, item := range due {
		s.mu.Lock()
		current := s.resumes[item.Address]
		s.mu.Unlock()
		if current != item || ctx.Err() != nil {
			continue
		}
		if err := dispatch(ctx, item.Address, item.ResumeCmd); err != nil {
			continue
		}
		s.mu.Lock()
		s.lastResume[item.Address] = now
		if cur := s.resumes[item.Address]; cur == item {
			cur.Status = "resumed"
			cur.LastFiredAt = now.Format(time.RFC3339)
			s.resumes[item.Address] = cur
			_ = s.saveResumesLocked()
			fired = append(fired, cur)
		}
		s.mu.Unlock()
	}
	return fired
}

func windowBackoffDuration(windowKind string) time.Duration {
	switch strings.ToLower(strings.TrimSpace(windowKind)) {
	case "session":
		return 5 * time.Minute
	case "5h":
		return 15 * time.Minute
	case "daily":
		return 30 * time.Minute
	case "weekly":
		return 60 * time.Minute
	default:
		return 10 * time.Minute
	}
}
