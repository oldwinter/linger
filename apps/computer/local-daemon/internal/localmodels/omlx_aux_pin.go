package localmodels

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

// AuxiliaryPinnedModelBackend is an optional interface implemented by pluggable
// backends that resolve pin state in the auxiliary (embedding, reranker,
// decision) namespace without falling through to colliding chat wire IDs.
type AuxiliaryPinnedModelBackend interface {
	IsAuxiliaryModelPinned(modelID string) bool
}

// AuxiliaryUnloadableBackend is an optional interface implemented by pluggable
// backends that unload an auxiliary model in the auxiliary role namespace
// without resolving colliding identifiers to a chat model.
type AuxiliaryUnloadableBackend interface {
	UnloadAuxiliaryModel(ctx context.Context, modelID string) error
}

// AuxiliaryLoadableBackend is an optional interface implemented by pluggable
// backends that load an auxiliary model in the auxiliary role namespace
// without resolving colliding identifiers to a chat model.
type AuxiliaryLoadableBackend interface {
	LoadAuxiliaryModel(ctx context.Context, modelID string) error
}

type omlxAuxPinStatus uint8

const (
	omlxAuxPinUnattempted omlxAuxPinStatus = iota
	omlxAuxPinRetryable
	omlxAuxPinSucceeded
	omlxAuxPinUnsupported
	omlxAuxPinExhausted
)

type omlxAuxPinOutcome uint8

const (
	omlxAuxPinOutcomeSucceeded omlxAuxPinOutcome = iota
	omlxAuxPinOutcomeRetryable
	omlxAuxPinOutcomeUnsupported
	omlxAuxPinOutcomeCanceled
)

type omlxAuxPinState struct {
	status         omlxAuxPinStatus
	inFlight       bool
	attempts       int
	nextRetryAt    time.Time
	lastAttemptSeq uint64
}

type omlxAuxPinCandidate struct {
	servedID string
}

type omlxRankedAuxPinCandidate struct {
	cand       omlxAuxPinCandidate
	attemptSeq uint64
	catalogIdx int
}

const maxOMLXDisambiguatedAuxIDBytes = 148

func omlxAuxPinBackoff(attempts int) time.Duration {
	if attempts <= 1 {
		return omlxAuxPinBaseBackoff
	}
	shift := min(attempts-1, 16)
	backoff := omlxAuxPinBaseBackoff << shift
	if backoff <= 0 || backoff > omlxAuxPinMaxBackoff {
		return omlxAuxPinMaxBackoff
	}
	return backoff
}

func (b *OMLXBackend) auxPinNow() time.Time {
	if b != nil && b.now != nil {
		return b.now()
	}
	return time.Now()
}

func (b *OMLXBackend) syncAuxPinGenerationLocked() {
	if b.auxPinStates == nil {
		b.auxPinStates = make(map[string]*omlxAuxPinState)
		b.auxPinGeneration = b.processGeneration
		b.auxPinSeq = 0
		return
	}
	if b.auxPinGeneration != b.processGeneration {
		clear(b.auxPinStates)
		b.auxPinSeq = 0
		b.auxPinGeneration = b.processGeneration
	}
}

func (b *OMLXBackend) canAuxPinInGenerationLocked(snapGen uint64, snapExited chan struct{}, baseURL string) bool {
	if b.terminationCauseLocked(snapGen, snapExited) != nil {
		return false
	}
	if baseURL != "" && b.baseURL != baseURL {
		return false
	}
	return true
}

func (b *OMLXBackend) orderAuxPinCandidates(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	candidates []omlxAuxPinCandidate,
	now time.Time,
) []omlxAuxPinCandidate {
	b.mu.Lock()
	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		b.mu.Unlock()
		return nil
	}
	seen := make(map[string]struct{}, len(candidates))
	ranked := make([]omlxRankedAuxPinCandidate, 0, len(candidates))
	for idx, cand := range candidates {
		if cand.servedID == "" {
			continue
		}
		if _, dup := seen[cand.servedID]; dup {
			continue
		}
		seen[cand.servedID] = struct{}{}

		var attemptSeq uint64
		if st := b.auxPinStates[cand.servedID]; st != nil {
			if st.inFlight {
				continue
			}
			switch st.status {
			case omlxAuxPinSucceeded, omlxAuxPinUnsupported, omlxAuxPinExhausted:
				continue
			case omlxAuxPinRetryable:
				if st.attempts >= omlxAuxPinMaxAttempts {
					continue
				}
				if !st.nextRetryAt.IsZero() && now.Before(st.nextRetryAt) {
					continue
				}
				attemptSeq = st.lastAttemptSeq
			default:
				attemptSeq = st.lastAttemptSeq
			}
		}
		ranked = append(ranked, omlxRankedAuxPinCandidate{
			cand:       cand,
			attemptSeq: attemptSeq,
			catalogIdx: idx,
		})
	}
	b.mu.Unlock()

	sort.SliceStable(ranked, func(i, j int) bool {
		if ranked[i].attemptSeq != ranked[j].attemptSeq {
			return ranked[i].attemptSeq < ranked[j].attemptSeq
		}
		return ranked[i].catalogIdx < ranked[j].catalogIdx
	})

	ordered := make([]omlxAuxPinCandidate, len(ranked))
	for i, item := range ranked {
		ordered[i] = item.cand
	}
	return ordered
}

func (b *OMLXBackend) beginAuxPinAttempt(
	ctx context.Context,
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	servedID string,
	now time.Time,
) (context.Context, uint64, uint64, func(), bool, bool) {
	if b == nil || servedID == "" {
		return nil, 0, 0, nil, false, false
	}
	if ctx != nil && ctx.Err() != nil {
		return nil, 0, 0, nil, false, false
	}
	b.mu.Lock()
	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		b.mu.Unlock()
		return nil, 0, 0, nil, false, false
	}
	if ctx != nil && ctx.Err() != nil {
		b.mu.Unlock()
		return nil, 0, 0, nil, false, true
	}
	st := b.auxPinStates[servedID]
	if st != nil {
		if st.inFlight {
			b.mu.Unlock()
			return nil, 0, 0, nil, false, true
		}
		switch st.status {
		case omlxAuxPinSucceeded, omlxAuxPinUnsupported, omlxAuxPinExhausted:
			b.mu.Unlock()
			return nil, 0, 0, nil, false, true
		case omlxAuxPinRetryable:
			if st.attempts >= omlxAuxPinMaxAttempts || (!st.nextRetryAt.IsZero() && now.Before(st.nextRetryAt)) {
				b.mu.Unlock()
				return nil, 0, 0, nil, false, true
			}
		}
	} else {
		st = &omlxAuxPinState{status: omlxAuxPinUnattempted}
		b.auxPinStates[servedID] = st
	}

	prevSeq := st.lastAttemptSeq
	b.auxPinSeq++
	claimSeq := b.auxPinSeq
	st.lastAttemptSeq = claimSeq
	st.inFlight = true

	if b.inflightCancels == nil {
		b.inflightCancels = make(map[uint64]omlxInflightCancel)
	}
	b.nextInflightID++
	inflightID := b.nextInflightID
	parentCtx := ctx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	reqCtx, cancel := context.WithCancel(parentCtx)
	reqCtx = withManagedRequestCancelGuard(reqCtx)
	b.inflightCancels[inflightID] = omlxInflightCancel{gen: snapGen, cancel: cancel}
	b.mu.Unlock()

	var once sync.Once
	done := func() {
		once.Do(func() {
			b.mu.Lock()
			delete(b.inflightCancels, inflightID)
			b.mu.Unlock()
			cancel()
		})
	}
	return reqCtx, prevSeq, claimSeq, done, true, true
}

func (b *OMLXBackend) releaseUnusedAuxPinClaim(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	servedID string,
	prevSeq uint64,
	claimSeq uint64,
) {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		return
	}
	st := b.auxPinStates[servedID]
	if st == nil || !st.inFlight || st.lastAttemptSeq != claimSeq {
		return
	}
	st.inFlight = false
	st.lastAttemptSeq = prevSeq
	if b.auxPinSeq == claimSeq {
		b.auxPinSeq--
	}
	if st.status == omlxAuxPinUnattempted && st.attempts == 0 && st.lastAttemptSeq == 0 {
		delete(b.auxPinStates, servedID)
	}
}

func classifyOMLXAuxPinHTTPStatus(statusCode int) omlxAuxPinOutcome {
	switch {
	case statusCode >= http.StatusOK && statusCode < http.StatusMultipleChoices:
		return omlxAuxPinOutcomeSucceeded
	case statusCode == http.StatusRequestTimeout,
		statusCode == http.StatusTooManyRequests:
		return omlxAuxPinOutcomeRetryable
	case statusCode == http.StatusNotImplemented:
		return omlxAuxPinOutcomeUnsupported
	case statusCode >= http.StatusInternalServerError && statusCode < 600:
		return omlxAuxPinOutcomeRetryable
	default:
		return omlxAuxPinOutcomeUnsupported
	}
}

func (b *OMLXBackend) classifyAuxPinOutcome(
	ctx context.Context,
	reqCancelErr error,
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	err error,
) omlxAuxPinOutcome {
	if b.terminationCauseForBaseURL(snapGen, snapExited, baseURL) != nil {
		return omlxAuxPinOutcomeCanceled
	}
	if err == nil {
		return omlxAuxPinOutcomeSucceeded
	}
	var statusErr *omlxHTTPStatusError
	if errors.As(err, &statusErr) {
		if outcome := classifyOMLXAuxPinHTTPStatus(statusErr.statusCode); outcome != omlxAuxPinOutcomeRetryable {
			return outcome
		}
	}
	// Caller cancellation or caller deadline expiry before a definitive
	// permanent response never consumes retry budget. Internal per-snapshot
	// budget timeouts expire attemptCtx while ctx.Err() and reqCancelErr
	// remain nil.
	if ctx != nil && ctx.Err() != nil {
		return omlxAuxPinOutcomeCanceled
	}
	if reqCancelErr != nil {
		return omlxAuxPinOutcomeCanceled
	}
	if statusErr != nil {
		return classifyOMLXAuxPinHTTPStatus(statusErr.statusCode)
	}
	if errors.Is(err, errOMLXSettingsRequestFailed) {
		return omlxAuxPinOutcomeRetryable
	}
	return omlxAuxPinOutcomeUnsupported
}

func (b *OMLXBackend) finishAuxPinAttempt(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	servedID string,
	claimSeq uint64,
	outcome omlxAuxPinOutcome,
	completedAt time.Time,
) bool {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		return false
	}
	st := b.auxPinStates[servedID]
	if st == nil || st.lastAttemptSeq != claimSeq {
		return false
	}
	st.inFlight = false
	if st.status == omlxAuxPinSucceeded {
		st.nextRetryAt = time.Time{}
		return outcome == omlxAuxPinOutcomeSucceeded
	}
	switch outcome {
	case omlxAuxPinOutcomeSucceeded:
		st.status = omlxAuxPinSucceeded
		st.nextRetryAt = time.Time{}
		return true
	case omlxAuxPinOutcomeUnsupported:
		st.status = omlxAuxPinUnsupported
		st.nextRetryAt = time.Time{}
		return false
	case omlxAuxPinOutcomeRetryable:
		st.attempts++
		if st.attempts >= omlxAuxPinMaxAttempts {
			st.status = omlxAuxPinExhausted
			st.nextRetryAt = time.Time{}
		} else {
			st.status = omlxAuxPinRetryable
			st.nextRetryAt = completedAt.Add(omlxAuxPinBackoff(st.attempts))
		}
		return false
	case omlxAuxPinOutcomeCanceled:
		// Preserve lastAttemptSeq for a dispatched request so short caller
		// deadlines rotate fairly across candidates without burning retries.
		return false
	default:
		return false
	}
}

func (b *OMLXBackend) noteCatalogObservedAuxPins(
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	observedPinnedAuxIDs []string,
	pinnedByID map[string]bool,
) {
	if b == nil || (len(observedPinnedAuxIDs) == 0 && len(pinnedByID) == 0) {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	b.syncAuxPinGenerationLocked()
	if !b.canAuxPinInGenerationLocked(snapGen, snapExited, baseURL) || b.auxPinGeneration != snapGen {
		return
	}
	for _, servedID := range observedPinnedAuxIDs {
		if servedID == "" {
			continue
		}
		st := b.auxPinStates[servedID]
		if st == nil {
			st = &omlxAuxPinState{}
			b.auxPinStates[servedID] = st
		}
		st.status = omlxAuxPinSucceeded
		st.nextRetryAt = time.Time{}
	}
	for servedID, st := range b.auxPinStates {
		if st != nil && pinnedByID[servedID] {
			st.status = omlxAuxPinSucceeded
			st.nextRetryAt = time.Time{}
		}
	}
}

func (b *OMLXBackend) pinAuxiliaryModelsForSnapshot(
	ctx context.Context,
	snapGen uint64,
	snapExited chan struct{},
	baseURL string,
	candidates []omlxAuxPinCandidate,
	pinnedByID map[string]bool,
) {
	if b == nil || len(candidates) == 0 {
		return
	}
	if ctx != nil && ctx.Err() != nil {
		return
	}
	pinStart := b.auxPinNow()
	pinDeadline := pinStart.Add(defaultOMLXAuxPinSnapshotBudget)
	ordered := b.orderAuxPinCandidates(snapGen, snapExited, baseURL, candidates, pinStart)
	for _, cand := range ordered {
		if ctx != nil && ctx.Err() != nil {
			return
		}
		now := b.auxPinNow()
		if !now.Before(pinDeadline) {
			return
		}
		reqCtx, prevSeq, claimSeq, reqDone, claimed, genCurrent := b.beginAuxPinAttempt(ctx, snapGen, snapExited, baseURL, cand.servedID, now)
		if !genCurrent {
			return
		}
		if !claimed {
			continue
		}
		remaining := pinDeadline.Sub(b.auxPinNow())
		if remaining <= 0 || (ctx != nil && ctx.Err() != nil) || reqCtx.Err() != nil {
			reqDone()
			b.releaseUnusedAuxPinClaim(snapGen, snapExited, baseURL, cand.servedID, prevSeq, claimSeq)
			if remaining <= 0 || (ctx != nil && ctx.Err() != nil) {
				return
			}
			if b.terminationCauseForBaseURL(snapGen, snapExited, baseURL) != nil {
				return
			}
			continue
		}
		attemptTimeout := min(remaining, defaultOMLXSettingsTimeout)
		attemptCtx, attemptCancel := context.WithTimeout(reqCtx, attemptTimeout)
		err := b.configureServedModelSettingsAt(attemptCtx, baseURL, cand.servedID, map[string]any{"is_pinned": true})
		reqCancelErr := reqCtx.Err()
		outcome := b.classifyAuxPinOutcome(ctx, reqCancelErr, snapGen, snapExited, baseURL, err)
		attemptCancel()
		reqDone()
		if b.finishAuxPinAttempt(snapGen, snapExited, baseURL, cand.servedID, claimSeq, outcome, b.auxPinNow()) && pinnedByID != nil {
			pinnedByID[cand.servedID] = true
		}
	}
}

// PinLightweightAuxiliaryModel pins lightweight (<= 2 GiB) embedding/reranker
// models in oMLX via {"is_pinned": true} (CD-09) so LLM prefill never evicts
// retrieval models into cold reloads. HTTP 401/403/404/422 are skipped cleanly.
func (b *OMLXBackend) PinLightweightAuxiliaryModel(ctx context.Context, modelID string, sizeBytes uint64) error {
	if sizeBytes > omlxMaxPinnedAuxModelBytes {
		return nil
	}
	err := b.ConfigureModelSettings(ctx, modelID, map[string]any{"is_pinned": true})
	if err != nil && isOMLXIgnorableSettingsStatus(err) {
		return nil
	}
	return err
}

func (b *OMLXBackend) isAuxModelPinnedLocked(trimmed string) bool {
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		return b.pinnedModels[auxServed]
	}
	if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return false
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return b.pinnedModels[auxServed]
		}
		return false
	}
	return false
}

func (b *OMLXBackend) isModelPinnedLocked(trimmed string) bool {
	if served, ok := b.resolveChatServedLocked(trimmed); ok {
		return b.pinnedModels[served]
	}
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		return b.pinnedModels[auxServed]
	}
	if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return false
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return b.pinnedModels[auxServed]
		}
		return false
	}
	return b.pinnedModels[trimmed]
}

// IsAuxiliaryServedModelPinned reports whether an exact resolved auxiliary
// served model ID was observed pinned in the latest oMLX snapshot without
// stripping or re-parsing any selector prefix.
func (b *OMLXBackend) IsAuxiliaryServedModelPinned(servedID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(servedID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.currentAuxServedIDs[trimmed] || b.auxServedModels[trimmed] {
		return b.pinnedModels[trimmed]
	}
	if auxServed := b.auxPinAliases[trimmed]; auxServed != "" {
		return b.pinnedModels[auxServed]
	}
	return false
}

// IsAuxiliaryModelPinned reports whether the last oMLX snapshot observed an
// auxiliary (embedding, reranker, decision) model matching modelID with
// pinned / is_pinned enabled, strictly within the auxiliary role namespace.
func (b *OMLXBackend) IsAuxiliaryModelPinned(modelID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	pinned := b.isAuxModelPinnedLocked(trimmed)
	b.mu.Unlock()
	return pinned
}

// IsModelPinned reports whether the last oMLX snapshot observed modelID (chat
// wire ID, exact served ID, unambiguous auxiliary wire alias, or auxiliary
// selector) with pinned / is_pinned enabled, preserving literal and wire chat
// precedence before falling back to auxiliary aliases or "omlx-embed:" selectors.
func (b *OMLXBackend) IsModelPinned(modelID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	pinned := b.isModelPinnedLocked(trimmed)
	b.mu.Unlock()
	return pinned
}

func disambiguateOMLXAuxWireID(servedID, baseWireID string, forceHash bool, reserved map[string]struct{}) string {
	const prefix = "omlx-aux--"
	stem := strings.TrimSpace(baseWireID)
	if stem == "" {
		stem = "model"
	}
	if !forceHash {
		plain := prefix + stem
		if len(plain) <= maxOMLXDisambiguatedAuxIDBytes && ValidModelID(plain) {
			if _, exists := reserved[plain]; !exists {
				return plain
			}
		}
	}
	sum := sha256.Sum256([]byte(servedID))
	hashSuffix := "--" + hex.EncodeToString(sum[:4])
	maxStem := maxOMLXDisambiguatedAuxIDBytes - len(prefix) - len(hashSuffix)
	clippedStem := strings.TrimRight(clip(stem, maxStem), "._:-")
	if clippedStem == "" {
		clippedStem = "model"
	}
	cand := prefix + clippedStem + hashSuffix
	if _, exists := reserved[cand]; !exists && ValidModelID(cand) {
		return cand
	}
	for seq := 2; ; seq++ {
		seqSuffix := fmt.Sprintf("%s-%d", hashSuffix, seq)
		seqStemMax := maxOMLXDisambiguatedAuxIDBytes - len(prefix) - len(seqSuffix)
		seqStem := strings.TrimRight(clip(stem, max(seqStemMax, 1)), "._:-")
		if seqStem == "" {
			seqStem = "m"
		}
		next := prefix + seqStem + seqSuffix
		if _, exists := reserved[next]; !exists && ValidModelID(next) {
			return next
		}
	}
}

func finalizeOMLXSnapshotAuxCatalog(
	exactCatalogIDs map[string]bool,
	seenServedByWireID map[string]string,
	servedByWireID map[string]string,
	ambiguousWireIDs map[string]struct{},
	seenAuxServedByWireID map[string]string,
	ambiguousAuxWireIDs map[string]struct{},
	auxServedByID map[string]bool,
	embeddingModels []OMLXEmbeddingModel,
) (map[string]string, map[string]string, map[string]bool) {
	ambiguousAuxIDs := make(map[string]bool, len(ambiguousAuxWireIDs))
	for wireID := range ambiguousAuxWireIDs {
		ambiguousAuxIDs[wireID] = true
	}

	auxUniqueWireModels := make(map[string]string, len(seenAuxServedByWireID))
	for wireID, auxServed := range seenAuxServedByWireID {
		if _, amb := ambiguousAuxWireIDs[wireID]; amb {
			continue
		}
		if auxServedByID[wireID] && wireID != auxServed {
			ambiguousAuxIDs[wireID] = true
			continue
		}
		auxUniqueWireModels[wireID] = auxServed
	}

	auxPinAliases := make(map[string]string, len(auxServedByID)+len(embeddingModels))
	for wireID, servedID := range seenServedByWireID {
		if _, amb := ambiguousWireIDs[wireID]; amb {
			continue
		}
		if servedByWireID[wireID] != "" || !auxServedByID[servedID] {
			continue
		}
		if exactCatalogIDs[wireID] && wireID != servedID {
			continue
		}
		auxPinAliases[wireID] = servedID
	}

	if len(embeddingModels) > 0 {
		embBaseWireCounts := make(map[string]int, len(embeddingModels))
		for i := range embeddingModels {
			embBaseWireCounts[embeddingModels[i].ID]++
		}
		reservedIDs := make(map[string]struct{}, len(exactCatalogIDs)+len(seenServedByWireID)+len(embeddingModels))
		for exactID := range exactCatalogIDs {
			reservedIDs[exactID] = struct{}{}
		}
		for wireID := range seenServedByWireID {
			reservedIDs[wireID] = struct{}{}
		}
		claimedEmbIDs := make(map[string]struct{}, len(embeddingModels))
		for i := range embeddingModels {
			em := &embeddingModels[i]
			baseID := em.ID
			_, chatCollision := servedByWireID[baseID]
			_, wireAmbiguous := ambiguousWireIDs[baseID]
			exactOtherCollision := exactCatalogIDs[baseID] && baseID != em.ServedModel
			_, dupEmbID := claimedEmbIDs[baseID]
			if chatCollision || wireAmbiguous || exactOtherCollision || dupEmbID {
				aliasID := disambiguateOMLXAuxWireID(em.ServedModel, baseID, embBaseWireCounts[baseID] > 1, reservedIDs)
				em.ID = aliasID
				auxPinAliases[aliasID] = em.ServedModel
			}
			reservedIDs[em.ID] = struct{}{}
			claimedEmbIDs[em.ID] = struct{}{}
		}
	}
	return auxUniqueWireModels, auxPinAliases, ambiguousAuxIDs
}
