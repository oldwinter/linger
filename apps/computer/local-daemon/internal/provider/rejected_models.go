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
type rejectedSwitchLineage struct {
	fromGen     uint64
	toGen       uint64
	fingerprint string
}

type RejectedModels struct {
	mu                  sync.Mutex
	now                 func() time.Time
	fingerprint         func(runtimeType string) string
	customFingerprints  map[string]func() string
	checkedFingerprints map[string]func() (string, bool)
	generations         map[string]uint64
	switchLineages      map[string]rejectedSwitchLineage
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
		switchLineages:      make(map[string]rejectedSwitchLineage),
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

// readFingerprintUnlocked invokes any registered fingerprint callback strictly
// outside r.mu so slow Keychain / Orca IPC probes for one runtime never block
// admission, filtering, or rejection checks for unrelated runtimes (e.g. Codex
// or Claude). It returns the generation captured before the probe so callers
// can validate atomicity under r.mu before mutating state.
func (r *RejectedModels) readFingerprintUnlocked(runtimeType string) (fp string, inconclusive bool, genBefore uint64) {
	r.mu.Lock()
	checkedFn := r.checkedFingerprints[runtimeType]
	customFn := r.customFingerprints[runtimeType]
	defaultFn := r.fingerprint
	genBefore = r.generations[runtimeType]
	r.mu.Unlock()

	if checkedFn != nil {
		fp, inconclusive = checkedFn()
		return fp, inconclusive, genBefore
	}
	if customFn != nil {
		return customFn(), false, genBefore
	}
	if defaultFn != nil {
		return defaultFn(runtimeType), false, genBefore
	}
	return "", false, genBefore
}

func (r *RejectedModels) generationMatchesStartLocked(runtimeType string, start RejectionSnapshot) bool {
	currGen := r.generations[runtimeType]
	if currGen == start.Generation {
		return true
	}
	lin, ok := r.switchLineages[runtimeType]
	if !ok {
		return false
	}
	return currGen == lin.toGen &&
		start.Generation >= lin.fromGen &&
		start.Generation < lin.toGen &&
		lin.fingerprint != "" &&
		start.Fingerprint == lin.fingerprint
}

// Snapshot captures the Runtime's credential fingerprint and generation at
// operation start without holding r.mu across fingerprint IPC.
func (r *RejectedModels) Snapshot(runtimeType string) RejectionSnapshot {
	if r == nil || runtimeType == "" {
		return RejectionSnapshot{}
	}
	for range 2 {
		fp, inc, genBefore := r.readFingerprintUnlocked(runtimeType)
		r.mu.Lock()
		genAfter := r.generations[runtimeType]
		r.mu.Unlock()
		if genAfter == genBefore {
			return RejectionSnapshot{
				Fingerprint:  fp,
				Inconclusive: inc,
				Generation:   genBefore,
			}
		}
	}
	r.mu.Lock()
	gen := r.generations[runtimeType]
	r.mu.Unlock()
	return RejectionSnapshot{
		Inconclusive: true,
		Generation:   gen,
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
	delete(r.switchLineages, runtimeType)
	entries := r.rejected[runtimeType]
	if len(entries) == 0 {
		return false
	}
	delete(r.rejected, runtimeType)
	return true
}

// InvalidateRuntimeForCredentialSwitch advances the Runtime's rejection
// generation and evicts refusals belonging to older credentials while
// preserving refusals and in-flight operations already pinned to
// currentFingerprint.
func (r *RejectedModels) InvalidateRuntimeForCredentialSwitch(runtimeType, previousFingerprint, currentFingerprint string) bool {
	if r == nil || runtimeType == "" {
		return false
	}
	currFP := strings.TrimSpace(currentFingerprint)
	prevFP := strings.TrimSpace(previousFingerprint)
	if currFP == "" || prevFP == "" || prevFP == currFP {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.generations == nil {
		r.generations = make(map[string]uint64)
	}
	prevGen := r.generations[runtimeType]
	nextGen := prevGen + 1
	r.generations[runtimeType] = nextGen
	if r.switchLineages == nil {
		r.switchLineages = make(map[string]rejectedSwitchLineage)
	}
	fromGen := prevGen
	if existing, ok := r.switchLineages[runtimeType]; ok && existing.toGen == prevGen && existing.fingerprint == currFP {
		fromGen = existing.fromGen
	}
	r.switchLineages[runtimeType] = rejectedSwitchLineage{
		fromGen:     fromGen,
		toGen:       nextGen,
		fingerprint: currFP,
	}
	entries := r.rejected[runtimeType]
	if len(entries) == 0 {
		return false
	}
	removed := false
	for modelID, rejection := range entries {
		if rejection.fingerprint == prevFP {
			delete(entries, modelID)
			removed = true
		}
	}
	if len(entries) == 0 {
		delete(r.rejected, runtimeType)
	}
	return removed
}

// Reject records a model rejection for the currently verified runtime fingerprint.
func (r *RejectedModels) Reject(runtimeType, modelID string) {
	if r == nil || runtimeType == "" || modelID == "" {
		return
	}
	fp, inc, genBefore := r.readFingerprintUnlocked(runtimeType)
	if inc {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.generations[runtimeType] != genBefore {
		return
	}
	if r.rejected[runtimeType] == nil {
		r.rejected[runtimeType] = make(map[string]modelRejection)
	}
	r.rejected[runtimeType][modelID] = modelRejection{at: r.now(), fingerprint: fp}
}

// RejectIfCurrent records a model refusal using the operation's start-time
// snapshot only if neither the Runtime's invalidation generation nor its
// credential fingerprint changed while the operation was in flight. Fingerprint
// resolution runs outside r.mu and validates generation atomically on commit.
func (r *RejectedModels) RejectIfCurrent(runtimeType, modelID string, start RejectionSnapshot) bool {
	if r == nil || runtimeType == "" || modelID == "" || start.Inconclusive {
		return false
	}
	r.mu.Lock()
	matchedBefore := r.generationMatchesStartLocked(runtimeType, start)
	r.mu.Unlock()
	if !matchedBefore {
		return false
	}
	currFP, currInc, genBefore := r.readFingerprintUnlocked(runtimeType)
	if currInc || currFP != start.Fingerprint {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.generations[runtimeType] != genBefore || !r.generationMatchesStartLocked(runtimeType, start) {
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

type observedRuntimeFingerprint struct {
	fingerprint  string
	inconclusive bool
	genBefore    uint64
}

// Filter returns the diagnostics without models the current login refused. A
// known empty catalog remains empty; Agent Service must not refill it.
// Fingerprint probes run strictly outside r.mu so one slow runtime never
// stalls concurrent operations on unrelated runtimes.
func (r *RejectedModels) Filter(diagnostics []RuntimeDiagnostic) []RuntimeDiagnostic {
	filtered := append([]RuntimeDiagnostic(nil), diagnostics...)
	if r == nil || len(filtered) == 0 {
		return filtered
	}
	r.mu.Lock()
	var runtimeTypes []string
	seen := make(map[string]struct{}, len(filtered))
	for _, diagnostic := range filtered {
		if _, dup := seen[diagnostic.Type]; dup {
			continue
		}
		if len(r.rejected[diagnostic.Type]) > 0 {
			seen[diagnostic.Type] = struct{}{}
			runtimeTypes = append(runtimeTypes, diagnostic.Type)
		}
	}
	r.mu.Unlock()
	if len(runtimeTypes) == 0 {
		return filtered
	}
	observed := make(map[string]observedRuntimeFingerprint, len(runtimeTypes))
	for _, rt := range runtimeTypes {
		fp, inc, genBefore := r.readFingerprintUnlocked(rt)
		observed[rt] = observedRuntimeFingerprint{
			fingerprint:  fp,
			inconclusive: inc,
			genBefore:    genBefore,
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for index, diagnostic := range filtered {
		obs, hasObs := observed[diagnostic.Type]
		if !hasObs {
			continue
		}
		rejected := r.currentWithFingerprintLocked(diagnostic.Type, obs)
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
	if r == nil {
		return false
	}
	r.mu.Lock()
	runtimeTypes := make([]string, 0, len(r.rejected))
	for runtimeType, entries := range r.rejected {
		if len(entries) > 0 {
			runtimeTypes = append(runtimeTypes, runtimeType)
		}
	}
	r.mu.Unlock()
	if len(runtimeTypes) == 0 {
		return false
	}
	observed := make(map[string]observedRuntimeFingerprint, len(runtimeTypes))
	for _, rt := range runtimeTypes {
		fp, inc, genBefore := r.readFingerprintUnlocked(rt)
		observed[rt] = observedRuntimeFingerprint{
			fingerprint:  fp,
			inconclusive: inc,
			genBefore:    genBefore,
		}
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	expired := false
	for _, runtimeType := range runtimeTypes {
		entries := r.rejected[runtimeType]
		before := len(entries)
		if before == 0 {
			continue
		}
		expired = len(r.currentWithFingerprintLocked(runtimeType, observed[runtimeType])) < before || expired
	}
	return expired
}

func (r *RejectedModels) currentWithFingerprintLocked(runtimeType string, obs observedRuntimeFingerprint) map[string]bool {
	entries := r.rejected[runtimeType]
	if len(entries) == 0 {
		return nil
	}
	// If generation advanced while reading the fingerprint off-lock, treat
	// the off-lock fingerprint as inconclusive so we never expire entries
	// belonging to the newer generation; TTL expiry still applies.
	inconclusive := obs.inconclusive || r.generations[runtimeType] != obs.genBefore
	now := r.now()
	current := make(map[string]bool, len(entries))
	for modelID, rejection := range entries {
		if (!inconclusive && rejection.fingerprint != obs.fingerprint) || now.Sub(rejection.at) >= rejectedModelTTL {
			delete(entries, modelID)
			continue
		}
		current[modelID] = true
	}
	if len(entries) == 0 {
		delete(r.rejected, runtimeType)
	}
	return current
}
