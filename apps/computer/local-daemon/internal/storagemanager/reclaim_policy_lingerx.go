package storagemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	historyReclaimPolicyFileName = "storage-history-reclaim-policy.json"
	maxHistoryReclaimPolicyBytes = 64 * 1024
	defaultAutoHygieneInterval   = 6 * time.Hour
	defaultAutoHygieneStartDelay = 2 * time.Minute
)

func defaultHistoryReclaimPolicy() HistoryReclaimPolicy {
	return HistoryReclaimPolicy{
		Enabled:  false,
		IdleDays: DefaultHistoryReclaimIdleDays,
	}
}

// HistoryReclaimPolicy returns the persisted opt-in auto-hygiene policy.
// When no policy file exists yet, it returns strictly Enabled=false, IdleDays=14.
func (s *Service) HistoryReclaimPolicy() (HistoryReclaimPolicy, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return defaultHistoryReclaimPolicy(), ErrStateDirectoryMissing
	}
	s.historyPolicyMu.Lock()
	defer s.historyPolicyMu.Unlock()
	return s.loadHistoryReclaimPolicyLocked(filepath.Clean(stateDir))
}

// UpdateHistoryReclaimPolicy persists user changes to the opt-in stale-cache
// auto-hygiene policy using an atomic privatefs write.
func (s *Service) UpdateHistoryReclaimPolicy(req HistoryReclaimPolicyUpdateRequest) (HistoryReclaimPolicy, error) {
	stateDir := strings.TrimSpace(s.deps.StateDirectory)
	if stateDir == "" {
		return HistoryReclaimPolicy{}, ErrStateDirectoryMissing
	}
	if req.Enabled == nil && req.IdleDays == nil {
		return HistoryReclaimPolicy{}, fmt.Errorf("%w: at least one policy field must be provided", ErrInvalidRequest)
	}
	if req.IdleDays != nil && !IsValidHistoryReclaimIdleDays(*req.IdleDays) {
		return HistoryReclaimPolicy{}, fmt.Errorf("%w: %w", ErrInvalidRequest, ErrInvalidIdleDays)
	}

	s.historyPolicyMu.Lock()
	defer s.historyPolicyMu.Unlock()

	cleanState := filepath.Clean(stateDir)
	policy, err := s.loadHistoryReclaimPolicyLocked(cleanState)
	if err != nil {
		return HistoryReclaimPolicy{}, err
	}
	if req.Enabled != nil {
		policy.Enabled = *req.Enabled
	}
	if req.IdleDays != nil {
		policy.IdleDays = *req.IdleDays
	}
	policy.UpdatedAtMs = s.deps.Now().UnixMilli()
	if err := s.saveHistoryReclaimPolicyLocked(cleanState, policy); err != nil {
		return HistoryReclaimPolicy{}, err
	}
	return policy, nil
}

type rawHistoryReclaimPolicy struct {
	Enabled     *bool                         `json:"enabled"`
	IdleDays    *int                          `json:"idle_days"`
	UpdatedAtMs int64                         `json:"updated_at_ms,omitempty"`
	LastAutoRun *HistoryReclaimAutoRunSummary `json:"last_auto_run,omitempty"`
}

func (s *Service) loadHistoryReclaimPolicyLocked(stateDir string) (HistoryReclaimPolicy, error) {
	policy := defaultHistoryReclaimPolicy()
	policyPath := filepath.Join(stateDir, historyReclaimPolicyFileName)
	raw, err := privatefs.ReadFile(policyPath, maxHistoryReclaimPolicyBytes)
	if errors.Is(err, os.ErrNotExist) {
		return policy, nil
	}
	if err != nil {
		return policy, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return policy, nil
	}
	var decoded rawHistoryReclaimPolicy
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&decoded); err != nil {
		// Corrupted or malformed policy fails closed to disabled default.
		return policy, nil //nolint:nilerr // fail closed to safe disabled default on corrupt policy JSON
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		// Trailing garbage fails closed to disabled default.
		return policy, nil
	}
	if decoded.Enabled == nil || decoded.IdleDays == nil || !IsValidHistoryReclaimIdleDays(*decoded.IdleDays) {
		// Missing required fields or out-of-contract idle_days MUST fail closed
		// (never coerce idle_days while preserving Enabled=true).
		return policy, nil
	}
	return HistoryReclaimPolicy{
		Enabled:     *decoded.Enabled,
		IdleDays:    *decoded.IdleDays,
		UpdatedAtMs: decoded.UpdatedAtMs,
		LastAutoRun: decoded.LastAutoRun,
	}, nil
}

func (s *Service) saveHistoryReclaimPolicyLocked(stateDir string, policy HistoryReclaimPolicy) error {
	if !IsValidHistoryReclaimIdleDays(policy.IdleDays) {
		policy.IdleDays = DefaultHistoryReclaimIdleDays
	}
	encoded, err := json.MarshalIndent(policy, "", "  ")
	if err != nil {
		return err
	}
	policyPath := filepath.Join(stateDir, historyReclaimPolicyFileName)
	return privatefs.WriteFile(policyPath, encoded, false)
}

func (s *Service) recordHistoryReclaimAutoRun(stateDir string, summary HistoryReclaimAutoRunSummary) {
	s.historyPolicyMu.Lock()
	defer s.historyPolicyMu.Unlock()
	policy, err := s.loadHistoryReclaimPolicyLocked(stateDir)
	if err != nil {
		return
	}
	copied := summary
	policy.LastAutoRun = &copied
	_ = s.saveHistoryReclaimPolicyLocked(stateDir, policy)
}

// RunHistoryReclaimAutoHygienePass runs one bounded auto-hygiene pass ONLY when
// the user explicitly enabled opt-in stale-cache auto-hygiene. It strictly runs
// CategoryTaskWorkspacesStaleCaches and NEVER touches archived tasks or context views.
func (s *Service) RunHistoryReclaimAutoHygienePass(ctx context.Context) (*HistoryReclaimAutoRunSummary, error) {
	policy, err := s.HistoryReclaimPolicy()
	if err != nil {
		return nil, err
	}
	if !policy.Enabled {
		return nil, nil
	}
	res, err := s.ExecuteHistoryReclaim(ctx, HistoryReclaimExecuteRequest{
		Categories: []CleanupCategory{CategoryTaskWorkspacesStaleCaches},
		IdleDays:   policy.IdleDays,
		Mode:       HistoryReclaimModeTrash,
	})
	if err != nil {
		return nil, err
	}
	summary := HistoryReclaimAutoRunSummary{
		RanAtMs:               s.deps.Now().UnixMilli(),
		IdleDays:              policy.IdleDays,
		ReclaimedBytes:        res.FreedBytes + res.TrashedBytes + res.QuarantinedBytes,
		CleanedItems:          res.CleanedItems + res.TrashedItems + res.QuarantinedItems,
		SkippedDirtyWorktrees: res.SkippedDirtyWorktrees,
		SkippedActiveItems:    res.SkippedActiveItems,
		UnlinkedSymlinks:      res.UnlinkedSymlinks,
	}
	s.recordHistoryReclaimAutoRun(filepath.Clean(s.deps.StateDirectory), summary)
	return &summary, nil
}

type autoHygieneRun struct {
	cancel   context.CancelFunc
	stopping <-chan struct{}
	wg       sync.WaitGroup
}

func (r *autoHygieneRun) isStopping() bool {
	select {
	case <-r.stopping:
		return true
	default:
		return false
	}
}

// StartHistoryReclaimAutoHygiene starts the periodic background goroutine for
// opt-in stale-cache hygiene. Because Enabled defaults to false, it performs
// zero filesystem mutations unless the user explicitly opts in. Calling it
// while a non-canceled loop is already active is a safe no-op.
func (s *Service) StartHistoryReclaimAutoHygiene(ctx context.Context) {
	if s == nil || ctx == nil || ctx.Err() != nil {
		return
	}
	for {
		s.autoHygieneMu.Lock()
		if prev := s.autoHygieneCurrent; prev != nil {
			if !prev.isStopping() {
				s.autoHygieneMu.Unlock()
				return
			}
			// Wait for a canceled prior run to drain before launching a fresh
			// goroutine so passes never overlap and each run owns its WaitGroup.
			s.autoHygieneMu.Unlock()
			prev.wg.Wait()
			if ctx.Err() != nil {
				return
			}
			continue
		}
		if ctx.Err() != nil {
			s.autoHygieneMu.Unlock()
			return
		}
		loopCtx, cancel := context.WithCancel(ctx)
		run := &autoHygieneRun{
			cancel:   cancel,
			stopping: loopCtx.Done(),
		}
		run.wg.Add(1)
		s.autoHygieneCurrent = run
		startDelay := s.autoHygieneStartDelay
		if startDelay <= 0 {
			startDelay = defaultAutoHygieneStartDelay
		}
		interval := s.autoHygieneInterval
		if interval <= 0 {
			interval = defaultAutoHygieneInterval
		}
		s.autoHygieneMu.Unlock()

		go func() {
			defer func() {
				cancel()
				s.autoHygieneMu.Lock()
				if s.autoHygieneCurrent == run {
					s.autoHygieneCurrent = nil
				}
				s.autoHygieneMu.Unlock()
				run.wg.Done()
			}()

			startTimer := time.NewTimer(startDelay)
			defer startTimer.Stop()
			select {
			case <-loopCtx.Done():
				return
			case <-startTimer.C:
			}
			if loopCtx.Err() != nil {
				return
			}
			s.runAutoHygieneLogged(loopCtx)
			if loopCtx.Err() != nil {
				return
			}

			ticker := time.NewTicker(interval)
			defer ticker.Stop()
			for {
				select {
				case <-loopCtx.Done():
					return
				case <-ticker.C:
					if loopCtx.Err() != nil {
						return
					}
					s.runAutoHygieneLogged(loopCtx)
				}
			}
		}()
		return
	}
}

// StopHistoryReclaimAutoHygiene cancels the background auto-hygiene loop and
// blocks until any in-flight reclaim pass completes. It is safe before start
// and idempotent on repeated calls.
func (s *Service) StopHistoryReclaimAutoHygiene() {
	if s == nil {
		return
	}
	s.autoHygieneMu.Lock()
	run := s.autoHygieneCurrent
	s.autoHygieneMu.Unlock()
	if run == nil {
		return
	}
	run.cancel()
	run.wg.Wait()
}

func (s *Service) isHistoryReclaimAutoHygieneRunning() bool {
	if s == nil {
		return false
	}
	s.autoHygieneMu.Lock()
	defer s.autoHygieneMu.Unlock()
	return s.autoHygieneCurrent != nil
}

func (s *Service) runAutoHygieneLogged(ctx context.Context) {
	summary, err := s.RunHistoryReclaimAutoHygienePass(ctx)
	if err != nil {
		if errors.Is(err, context.Canceled) && ctx.Err() != nil {
			return
		}
		if s.deps.Logger != nil {
			s.deps.Logger.Warn("storage.history_reclaim.auto_hygiene_failed", "error", err)
		}
		return
	}
	if summary != nil && s.deps.Logger != nil {
		s.deps.Logger.Info("storage.history_reclaim.auto_hygiene_completed",
			"idle_days", summary.IdleDays,
			"reclaimed_bytes", summary.ReclaimedBytes,
			"cleaned_items", summary.CleanedItems,
			"skipped_dirty_worktrees", summary.SkippedDirtyWorktrees,
			"skipped_active_items", summary.SkippedActiveItems,
			"unlinked_symlinks", summary.UnlinkedSymlinks,
		)
	}
}
