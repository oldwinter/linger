package provider

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// rejectedModelTTL bounds how long a refusal hides a model when the login
// cannot be fingerprinted, for example a Claude login kept in the macOS
// keychain.
const rejectedModelTTL = 24 * time.Hour

// RejectedModels remembers the models a Runtime's current login refused, so
// the Computer stops offering them. A Run whose Runtime reported a structured
// model-unavailable signal (Claude's model_not_found, Codex's modelNotFound
// codexErrorInfo) marks the model; a Codex CLI that does not send that value
// reports no refusal. A changed login file or the time limit makes the model
// selectable again; a restarted Daemon offers every model again.
type RejectedModels struct {
	mu                  sync.Mutex
	now                 func() time.Time
	fingerprint         func(runtimeType string) string
	customFingerprints  map[string]func() string
	checkedFingerprints map[string]func() (string, bool)
	generations         map[string]uint64
	rejected            map[string]map[string]modelRejection
}

// RejectionSnapshot pins a Runtime's credential fingerprint and invalidation
// generation at operation start so a late model refusal after an account switch
// cannot be recorded under the new account's fingerprint.
type RejectionSnapshot struct {
	Fingerprint  string
	Inconclusive bool
	Generation   uint64
}

type modelRejection struct {
	at          time.Time
	fingerprint string
}

// NewRejectedModels fingerprints each Runtime's login by the metadata of its
// credential file, never its contents.
func NewRejectedModels(credentialFiles map[string]string) *RejectedModels {
	return &RejectedModels{
		now: time.Now,
		fingerprint: func(runtimeType string) string {
			path := credentialFiles[runtimeType]
			if path == "" {
				return ""
			}
			info, err := os.Stat(path)
			if err != nil {
				return ""
			}
			return fmt.Sprintf("%d:%d", info.Size(), info.ModTime().UnixNano())
		},
		rejected:            make(map[string]map[string]modelRejection),
		customFingerprints:  make(map[string]func() string),
		checkedFingerprints: make(map[string]func() (string, bool)),
		generations:         make(map[string]uint64),
	}
}

// SetFingerprint registers a custom credential fingerprint function for
// runtimeType (for example, macOS Keychain zero-prompt metadata revision for
// Antigravity). Passing nil removes the custom override.
func (r *RejectedModels) SetFingerprint(runtimeType string, fn func() string) {
	if r == nil || runtimeType == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.customFingerprints == nil {
		r.customFingerprints = make(map[string]func() string)
	}
	delete(r.checkedFingerprints, runtimeType)
	if fn == nil {
		delete(r.customFingerprints, runtimeType)
		return
	}
	r.customFingerprints[runtimeType] = fn
}

// SetCheckedFingerprint registers an inconclusive-aware credential fingerprint
// function for runtimeType. When fn returns inconclusive=true, existing
// rejections are preserved instead of being falsely expired.
func (r *RejectedModels) SetCheckedFingerprint(runtimeType string, fn func() (string, bool)) {
	if r == nil || runtimeType == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.checkedFingerprints == nil {
		r.checkedFingerprints = make(map[string]func() (string, bool))
	}
	delete(r.customFingerprints, runtimeType)
	if fn == nil {
		delete(r.checkedFingerprints, runtimeType)
		return
	}
	r.checkedFingerprints[runtimeType] = fn
}

func (r *RejectedModels) fingerprintCheckedLocked(runtimeType string) (string, bool) {
	if fn := r.checkedFingerprints[runtimeType]; fn != nil {
		return fn()
	}
	if fn := r.customFingerprints[runtimeType]; fn != nil {
		return fn(), false
	}
	if r.fingerprint != nil {
		return r.fingerprint(runtimeType), false
	}
	return "", false
}

// Snapshot captures the Runtime's credential fingerprint and generation at
// operation start.
func (r *RejectedModels) Snapshot(runtimeType string) RejectionSnapshot {
	if r == nil || runtimeType == "" {
		return RejectionSnapshot{}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	fp, inc := r.fingerprintCheckedLocked(runtimeType)
	return RejectionSnapshot{
		Fingerprint:  fp,
		Inconclusive: inc,
		Generation:   r.generations[runtimeType],
	}
}

// InvalidateRuntime advances the Runtime's rejection generation and clears any
// recorded model refusals for runtimeType, returning true if any refusal was
// removed. Late refusals from operations started before invalidation are
// ignored by RejectIfCurrent.
func (r *RejectedModels) InvalidateRuntime(runtimeType string) bool {
	if r == nil || runtimeType == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.generations == nil {
		r.generations = make(map[string]uint64)
	}
	r.generations[runtimeType]++
	entries := r.rejected[runtimeType]
	if len(entries) == 0 {
		return false
	}
	delete(r.rejected, runtimeType)
	return true
}

func (r *RejectedModels) Reject(runtimeType, modelID string) {
	if r == nil || runtimeType == "" || modelID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	fp, inc := r.fingerprintCheckedLocked(runtimeType)
	if inc {
		return
	}
	if r.rejected[runtimeType] == nil {
		r.rejected[runtimeType] = make(map[string]modelRejection)
	}
	r.rejected[runtimeType][modelID] = modelRejection{at: r.now(), fingerprint: fp}
}

// RejectIfCurrent records a model refusal using the operation's start-time
// snapshot only if neither the Runtime's invalidation generation nor its
// credential fingerprint changed while the operation was in flight.
func (r *RejectedModels) RejectIfCurrent(runtimeType, modelID string, start RejectionSnapshot) bool {
	if r == nil || runtimeType == "" || modelID == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.generations[runtimeType] != start.Generation {
		return false
	}
	if start.Inconclusive {
		return false
	}
	currFP, currInc := r.fingerprintCheckedLocked(runtimeType)
	if currInc || currFP != start.Fingerprint {
		return false
	}
	if r.rejected[runtimeType] == nil {
		r.rejected[runtimeType] = make(map[string]modelRejection)
	}
	r.rejected[runtimeType][modelID] = modelRejection{at: r.now(), fingerprint: start.Fingerprint}
	return true
}

// ReconcileOffered clears refused models for runtimeType that appear in a
// fresh, non-cached ready catalog whose probe started strictly after each
// model's rejection timestamp. It returns the sorted list of cleared model IDs.
func (r *RejectedModels) ReconcileOffered(runtimeType string, observedAt time.Time, offered []RuntimeModel) []string {
	if r == nil || runtimeType == "" || observedAt.IsZero() || len(offered) == 0 {
		return nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	entries := r.rejected[runtimeType]
	if len(entries) == 0 {
		return nil
	}
	offeredIDs := make(map[string]struct{}, len(offered))
	for _, model := range offered {
		if id := strings.TrimSpace(model.ID); id != "" {
			offeredIDs[id] = struct{}{}
		}
	}
	if len(offeredIDs) == 0 {
		return nil
	}
	var reconciled []string
	for modelID, rejection := range entries {
		if !observedAt.After(rejection.at) {
			continue
		}
		if _, ok := offeredIDs[modelID]; !ok {
			continue
		}
		delete(entries, modelID)
		reconciled = append(reconciled, modelID)
	}
	if len(entries) == 0 {
		delete(r.rejected, runtimeType)
	}
	slices.Sort(reconciled)
	return reconciled
}

// Filter returns the diagnostics without models the current login refused. A
// known empty catalog remains empty; Agent Service must not refill it.
func (r *RejectedModels) Filter(diagnostics []RuntimeDiagnostic) []RuntimeDiagnostic {
	r.mu.Lock()
	defer r.mu.Unlock()
	filtered := append([]RuntimeDiagnostic(nil), diagnostics...)
	for index, diagnostic := range filtered {
		rejected := r.current(diagnostic.Type)
		if len(rejected) == 0 {
			continue
		}
		models := make([]RuntimeModel, 0, len(diagnostic.Models))
		for _, model := range diagnostic.Models {
			if !rejected[model.ID] {
				models = append(models, model)
			}
		}
		filtered[index].Models = models
	}
	return filtered
}

// Expire forgets refusals from an earlier login or past the time limit and
// reports whether any model became selectable again.
func (r *RejectedModels) Expire() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	expired := false
	for runtimeType, entries := range r.rejected {
		before := len(entries)
		expired = len(r.current(runtimeType)) < before || expired
	}
	return expired
}

func (r *RejectedModels) current(runtimeType string) map[string]bool {
	entries := r.rejected[runtimeType]
	if len(entries) == 0 {
		return nil
	}
	fingerprint, inconclusive := r.fingerprintCheckedLocked(runtimeType)
	current := make(map[string]bool, len(entries))
	for modelID, rejection := range entries {
		if (!inconclusive && rejection.fingerprint != fingerprint) || r.now().Sub(rejection.at) >= rejectedModelTTL {
			delete(entries, modelID)
			continue
		}
		current[modelID] = true
	}
	return current
}
