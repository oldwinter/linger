package localmodels

import (
	"context"
	"errors"
	"slices"
	"strings"
)

// LocalModelRole distinguishes primary chat/VLM models from auxiliary
// non-chat models (embedding, reranker, decision) so colliding raw or wire
// identifiers never alias across roles.
type LocalModelRole uint8

// LocalModelRole values classify a local model target as unspecified (any role),
// primary chat/VLM, or auxiliary non-chat.
const (
	LocalModelRoleUnspecified LocalModelRole = iota
	LocalModelRoleChat
	LocalModelRoleAuxiliary
)

type omlxTargetRole = LocalModelRole

const (
	omlxTargetRoleAny  = LocalModelRoleUnspecified
	omlxTargetRoleChat = LocalModelRoleChat
	omlxTargetRoleAux  = LocalModelRoleAuxiliary
)

// AuxiliaryRoleLeasePrefix prefixes role-qualified auxiliary lease and unload
// keys. Because ValidModelID and NormalizeOMLXModelID strictly require a
// leading ASCII alphanumeric character, "@aux:" can never collide with any
// primary chat model ID or normalized wire ID.
const (
	AuxiliaryRoleLeasePrefix = "@aux:"
	ChatRoleLeasePrefix      = "@chat:"
)

// AuxiliaryLeaseKey builds a role-qualified auxiliary lease/unload key that
// cannot collide with any primary chat model identifier.
func AuxiliaryLeaseKey(id string) string {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return ""
	}
	return AuxiliaryRoleLeasePrefix + trimmed
}

// IsRoleQualifiedLeaseKey reports whether key already carries an explicit role
// namespace prefix ("@aux:" or "@chat:") and therefore must not be collapsed
// by wire-ID normalization.
func IsRoleQualifiedLeaseKey(key string) bool {
	trimmed := strings.TrimSpace(key)
	return strings.HasPrefix(trimmed, AuxiliaryRoleLeasePrefix) ||
		strings.HasPrefix(trimmed, ChatRoleLeasePrefix)
}

// AuxiliaryOwnershipBackend exposes role ownership and ambiguity checks used
// when resolving auxiliary embeddings and constructing collision-free lease keys.
type AuxiliaryOwnershipBackend interface {
	IsChatOwnedModelID(modelID string) bool
	IsAmbiguousAuxiliaryID(modelID string) bool
}

// BuildAuxiliaryLeaseKeys constructs the shared lease and unload barrier key
// set for an auxiliary model across Library, MemoryArbiter, and the Unified
// Gateway adapter. Role-qualified "@aux:" keys are always included; raw IDs
// are included only when neither the raw ID nor its normalized wire ID is
// owned by a primary chat model.
func BuildAuxiliaryLeaseKeys(backend any, canonID, servedID string, chatExists func(string) bool) []string {
	canon := strings.TrimSpace(canonID)
	served := strings.TrimSpace(servedID)
	var owner AuxiliaryOwnershipBackend
	if backend != nil {
		owner, _ = backend.(AuxiliaryOwnershipBackend)
	}
	isChat := func(candidate string) bool {
		c := strings.TrimSpace(candidate)
		if c == "" {
			return false
		}
		if owner != nil && owner.IsChatOwnedModelID(c) {
			return true
		}
		if chatExists != nil && chatExists(c) {
			return true
		}
		return false
	}
	rawCollidesWithChat := func(candidate string) bool {
		c := strings.TrimSpace(candidate)
		if c == "" {
			return true
		}
		if isChat(c) {
			return true
		}
		if norm := NormalizeOMLXModelID(c); norm != "" && isChat(norm) {
			return true
		}
		return false
	}

	keys := make([]string, 0, 4)
	addKey := func(k string) {
		if k == "" || slices.Contains(keys, k) {
			return
		}
		keys = append(keys, k)
	}
	addKey(AuxiliaryLeaseKey(canon))
	addKey(AuxiliaryLeaseKey(served))
	if canon != "" && !rawCollidesWithChat(canon) {
		addKey(canon)
	}
	if served != "" && !rawCollidesWithChat(served) {
		addKey(served)
	}
	return keys
}

// omlxAsyncOpKey uniquely identifies an oMLX async load, cancel-unload, status
// poll, or unconfirmed-timeout slot by separate (role, key) struct fields so
// no valid chat model ID can ever join or collide with an auxiliary operation.
type omlxAsyncOpKey struct {
	role omlxTargetRole
	key  string
}

func (k omlxAsyncOpKey) isZero() bool {
	return k.key == ""
}

func (k omlxAsyncOpKey) logValue() string {
	if k.role == omlxTargetRoleAux {
		return "aux:" + k.key
	}
	return k.key
}

func omlxAsyncWireKey(served string) string {
	if wireID := normalizeOMLXWireModelID(served); wireID != "" {
		return wireID
	}
	return strings.TrimSpace(served)
}

func omlxAsyncModelKey(served string) omlxAsyncOpKey {
	key := omlxAsyncWireKey(served)
	if key == "" {
		return omlxAsyncOpKey{}
	}
	return omlxAsyncOpKey{role: omlxTargetRoleChat, key: key}
}

func omlxAsyncRoleKey(served string, role omlxTargetRole) omlxAsyncOpKey {
	if role == omlxTargetRoleAux {
		trimmed := strings.TrimSpace(served)
		if trimmed == "" {
			return omlxAsyncOpKey{}
		}
		return omlxAsyncOpKey{role: omlxTargetRoleAux, key: trimmed}
	}
	return omlxAsyncModelKey(served)
}

func omlxChatOpKey(raw string) omlxAsyncOpKey {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return omlxAsyncOpKey{}
	}
	return omlxAsyncOpKey{role: omlxTargetRoleChat, key: trimmed}
}

// IsChatOwnedModelID reports whether modelID matches a known primary chat
// wire ID or served chat ID on this backend.
func (b *OMLXBackend) IsChatOwnedModelID(modelID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.isChatOwnedIDLocked(trimmed)
}

func (b *OMLXBackend) isChatOwnedIDLocked(trimmed string) bool {
	if trimmed == "" {
		return false
	}
	if b.chatWireModels[trimmed] != "" || b.currentChatServedIDs[trimmed] {
		return true
	}
	if b.currentAuxServedIDs[trimmed] || b.auxPinAliases[trimmed] != "" {
		return false
	}
	if b.servedModels[trimmed] != "" {
		return true
	}
	for _, mapped := range b.servedModels {
		if mapped == trimmed {
			return true
		}
	}
	return false
}

// IsAmbiguousAuxiliaryID reports whether modelID collided across multiple
// auxiliary catalog entries in the latest oMLX snapshot and therefore cannot
// be used as an unambiguous auxiliary alias.
func (b *OMLXBackend) IsAmbiguousAuxiliaryID(modelID string) bool {
	if b == nil {
		return false
	}
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.currentAmbiguousAuxIDs[trimmed]
}

func (b *OMLXBackend) resolveServedModelID(modelID string) string {
	served, _ := b.resolveModelTargetForRole(modelID, omlxTargetRoleAny)
	return served
}

func (b *OMLXBackend) resolveChatServedLocked(target string) (string, bool) {
	if served := b.chatWireModels[target]; served != "" {
		return served, true
	}
	if b.currentChatServedIDs[target] {
		return target, true
	}
	if b.currentAuxServedIDs[target] || b.auxPinAliases[target] != "" {
		return "", false
	}
	if served := b.servedModels[target]; served != "" {
		return served, true
	}
	if len(b.modelAliases) > 0 {
		if aliased := b.modelAliases[strings.ToLower(target)]; aliased != "" && !b.currentAuxServedIDs[aliased] && !b.auxServedModels[aliased] {
			return aliased, true
		}
	}
	wireID := normalizeOMLXWireModelID(target)
	if wireID != "" {
		if mapped := b.servedModels[wireID]; mapped == target {
			return target, true
		}
	}
	for _, mapped := range b.servedModels {
		if mapped == target {
			return target, true
		}
	}
	return "", false
}

func (b *OMLXBackend) resolveAuxServedLocked(target string) (string, bool) {
	if auxServed := b.auxPinAliases[target]; auxServed != "" {
		return auxServed, true
	}
	if b.currentAuxServedIDs[target] {
		return target, true
	}
	if auxServed := b.auxUniqueWireModels[target]; auxServed != "" {
		return auxServed, true
	}
	if b.auxServedModels[target] {
		return target, true
	}
	if len(b.modelAliases) > 0 {
		if aliased := b.modelAliases[strings.ToLower(target)]; aliased != "" && (b.currentAuxServedIDs[aliased] || b.auxServedModels[aliased]) {
			return aliased, true
		}
	}
	return "", false
}

func (b *OMLXBackend) resolveAuxTargetLocked(trimmed string) string {
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		return auxServed
	}
	if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return ""
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return auxServed
		}
		return auxTarget
	}
	return trimmed
}

func (b *OMLXBackend) resolveModelTargetForRole(modelID string, requestedRole omlxTargetRole) (string, omlxTargetRole) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || b == nil {
		return trimmed, requestedRole
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	switch requestedRole {
	case omlxTargetRoleAux:
		return b.resolveAuxTargetLocked(trimmed), omlxTargetRoleAux
	case omlxTargetRoleChat:
		if served, ok := b.resolveChatServedLocked(trimmed); ok {
			return served, omlxTargetRoleChat
		}
		return trimmed, omlxTargetRoleChat
	default:
		// Literal and normalized chat catalog IDs always take precedence over
		// auxiliary aliases and the "omlx-embed:" selector prefix so valid
		// chat IDs containing a colon never redirect to an auxiliary row.
		if served, ok := b.resolveChatServedLocked(trimmed); ok {
			return served, omlxTargetRoleChat
		}
		if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
			return auxServed, omlxTargetRoleAux
		}
		if auxTarget, hasAuxPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasAuxPrefix {
			auxTarget = strings.TrimSpace(auxTarget)
			if auxTarget == "" {
				return "", omlxTargetRoleAux
			}
			if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
				return auxServed, omlxTargetRoleAux
			}
			return auxTarget, omlxTargetRoleAux
		}
		return trimmed, omlxTargetRoleAny
	}
}

// LoadAuxiliaryModel loads an auxiliary (embedding, reranker, decision) oMLX
// model in the auxiliary role namespace without colliding with any chat wire ID.
func (b *OMLXBackend) LoadAuxiliaryModel(ctx context.Context, modelID string) error {
	return b.loadModelWithRole(ctx, modelID, omlxTargetRoleAux)
}

// UnloadAuxiliaryModel unloads an auxiliary (embedding, reranker, decision)
// oMLX model strictly within the auxiliary role namespace so colliding raw
// served names never target a primary chat model.
func (b *OMLXBackend) UnloadAuxiliaryModel(ctx context.Context, modelID string) error {
	if b == nil {
		return errors.New("omlx backend is nil")
	}
	b.mu.Lock()
	expectGen := b.processGeneration
	exitedAtEntry := b.exited
	b.mu.Unlock()
	return b.unloadModelForGenerationWithRole(ctx, modelID, omlxTargetRoleAux, expectGen, exitedAtEntry)
}

func (b *OMLXBackend) modelCandidateKeysLocked(modelID, served string) []omlxAsyncOpKey {
	var out []omlxAsyncOpKey
	add := func(k omlxAsyncOpKey) {
		if !k.isZero() && !slices.Contains(out, k) {
			out = append(out, k)
		}
	}
	add(omlxAsyncModelKey(served))
	add(omlxAsyncModelKey(modelID))
	add(omlxChatOpKey(modelID))
	add(omlxChatOpKey(served))
	if mapped, ok := b.servedModels[strings.TrimSpace(modelID)]; ok && mapped != "" {
		add(omlxAsyncModelKey(mapped))
		add(omlxChatOpKey(mapped))
	}
	return out
}

func (b *OMLXBackend) modelCandidateKeysForRoleLocked(modelID, served string, role omlxTargetRole) []omlxAsyncOpKey {
	if role == omlxTargetRoleAux {
		key := omlxAsyncRoleKey(served, omlxTargetRoleAux)
		if key.isZero() {
			return nil
		}
		return []omlxAsyncOpKey{key}
	}
	return b.modelCandidateKeysLocked(modelID, served)
}

func (b *OMLXBackend) candidateAsyncOpKeysForLookupLocked(modelID string) []omlxAsyncOpKey {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return nil
	}
	if served, ok := b.resolveChatServedLocked(trimmed); ok {
		return b.modelCandidateKeysLocked(trimmed, served)
	}
	if auxServed, ok := b.resolveAuxServedLocked(trimmed); ok {
		out := []omlxAsyncOpKey{omlxAsyncRoleKey(auxServed, omlxTargetRoleAux)}
		if !b.isChatOwnedIDLocked(trimmed) && !b.isChatOwnedIDLocked(auxServed) {
			if legacyKey := omlxAsyncModelKey(auxServed); !legacyKey.isZero() {
				out = append(out, legacyKey)
			}
		}
		return out
	}
	if auxTarget, hasPrefix := strings.CutPrefix(trimmed, "omlx-embed:"); hasPrefix {
		auxTarget = strings.TrimSpace(auxTarget)
		if auxTarget == "" {
			return nil
		}
		if auxServed, ok := b.resolveAuxServedLocked(auxTarget); ok {
			return []omlxAsyncOpKey{omlxAsyncRoleKey(auxServed, omlxTargetRoleAux)}
		}
		return []omlxAsyncOpKey{omlxAsyncRoleKey(auxTarget, omlxTargetRoleAux)}
	}
	out := b.modelCandidateKeysLocked(trimmed, trimmed)
	if auxKey := omlxAsyncRoleKey(trimmed, omlxTargetRoleAux); !auxKey.isZero() {
		out = append(out, auxKey)
	}
	return out
}

func (b *OMLXBackend) recordUnconfirmedAsyncTimeoutLocked(served string, gen uint64, exited chan struct{}) uint64 {
	return b.recordUnconfirmedAsyncTimeoutForRoleLocked(served, omlxTargetRoleAny, gen, exited)
}

func (b *OMLXBackend) recordUnconfirmedAsyncTimeoutForRoleLocked(served string, role omlxTargetRole, gen uint64, exited chan struct{}) uint64 {
	key := omlxAsyncRoleKey(served, role)
	if key.isZero() {
		return 0
	}
	if b.unconfirmedAsyncTimeouts == nil {
		b.unconfirmedAsyncTimeouts = make(map[omlxAsyncOpKey]omlxUnconfirmedAsyncTimeout)
	}
	if b.unconfirmedModelSeqs == nil {
		b.unconfirmedModelSeqs = make(map[omlxAsyncOpKey]uint64)
	}
	b.unconfirmedAsyncTimeoutSeq++
	seq := b.unconfirmedAsyncTimeoutSeq
	b.unconfirmedAsyncTimeouts[key] = omlxUnconfirmedAsyncTimeout{
		gen:    gen,
		seq:    seq,
		exited: exited,
	}
	b.unconfirmedModelSeqs[key] = seq
	return seq
}

func (b *OMLXBackend) hasInflightCancelUnloadForCurrentEndpointLocked(candidates []omlxAsyncOpKey) bool {
	if len(b.inflightCancelUnloads) == 0 {
		return false
	}
	endpoint := b.canonicalEndpointLocked()
	for _, opKey := range candidates {
		if opKey.isZero() {
			continue
		}
		if b.inflightCancelUnloads[omlxCancelUnloadEndpointKey{endpoint: endpoint, opKey: opKey}] > 0 {
			return true
		}
	}
	return false
}

func (b *OMLXBackend) hasPendingCancelUnloadForCandidatesLocked(candidates []omlxAsyncOpKey, expectGen uint64) bool {
	if b.backendClosedLocked() || len(candidates) == 0 {
		return false
	}
	if b.hasInflightCancelUnloadForCurrentEndpointLocked(candidates) {
		return true
	}
	if len(b.cancelUnloads) == 0 {
		return false
	}
	managed := b.isManagedLocked()
	currentEndpoint := b.canonicalEndpointLocked()
	for key, st := range b.cancelUnloads {
		if st == nil {
			delete(b.cancelUnloads, key)
			continue
		}
		if managed {
			if b.managedProcessDeadLocked(st.gen, st.exited) {
				if st.inflight == 0 {
					delete(b.cancelUnloads, key)
				}
				continue
			}
			if expectGen != 0 && st.gen != expectGen {
				continue
			}
		}
		if st.inflight == 0 && !st.unconfirmed {
			delete(b.cancelUnloads, key)
			continue
		}
		if st.endpoint != "" && st.endpoint != currentEndpoint {
			continue
		}
		if slices.Contains(candidates, st.opKey) {
			return true
		}
	}
	return false
}

func (b *OMLXBackend) hasPendingCancelUnloadLocked(modelID, served string, expectGen uint64) bool {
	return b.hasPendingCancelUnloadForRoleLocked(modelID, served, omlxTargetRoleAny, expectGen)
}

func (b *OMLXBackend) hasPendingCancelUnloadForRoleLocked(modelID, served string, role omlxTargetRole, expectGen uint64) bool {
	return b.hasPendingCancelUnloadForCandidatesLocked(b.modelCandidateKeysForRoleLocked(modelID, served, role), expectGen)
}

func (b *OMLXBackend) latestCancelUnloadSeqLocked(modelID, served string) uint64 {
	return b.latestCancelUnloadSeqForRoleLocked(modelID, served, omlxTargetRoleAny)
}

func (b *OMLXBackend) latestCancelUnloadSeqForRoleLocked(modelID, served string, role omlxTargetRole) uint64 {
	if len(b.cancelModelSeqs) == 0 {
		return 0
	}
	var latest uint64
	for _, key := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if key.isZero() {
			continue
		}
		if seq := b.cancelModelSeqs[key]; seq > latest {
			latest = seq
		}
	}
	return latest
}

func (b *OMLXBackend) latestUnconfirmedModelSeqForRoleLocked(modelID, served string, role omlxTargetRole) uint64 {
	if len(b.unconfirmedModelSeqs) == 0 {
		return 0
	}
	var latest uint64
	for _, key := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if key.isZero() {
			continue
		}
		if seq := b.unconfirmedModelSeqs[key]; seq > latest {
			latest = seq
		}
	}
	return latest
}

func (b *OMLXBackend) lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served string, role omlxTargetRole, expectGen uint64) (omlxAsyncOpKey, omlxUnconfirmedAsyncTimeout, bool) {
	if len(b.unconfirmedAsyncTimeouts) == 0 || b.backendClosedLocked() {
		return omlxAsyncOpKey{}, omlxUnconfirmedAsyncTimeout{}, false
	}
	managed := b.isManagedLocked()
	for _, key := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if key.isZero() {
			continue
		}
		rec, ok := b.unconfirmedAsyncTimeouts[key]
		if !ok {
			continue
		}
		if managed {
			if rec.gen != b.processGeneration || exitedClosed(rec.exited) || b.deliberateStop {
				delete(b.unconfirmedAsyncTimeouts, key)
				continue
			}
			if expectGen != 0 && rec.gen != expectGen {
				continue
			}
		}
		return key, rec, true
	}
	return omlxAsyncOpKey{}, omlxUnconfirmedAsyncTimeout{}, false
}

func (b *OMLXBackend) snapshotUnconfirmedSeqsLocked(expectGen uint64) map[omlxAsyncOpKey]uint64 {
	if len(b.unconfirmedAsyncTimeouts) == 0 || b.backendClosedLocked() {
		return nil
	}
	managed := b.isManagedLocked()
	if managed && (b.processGeneration != expectGen || b.deliberateStop) {
		return nil
	}
	var out map[omlxAsyncOpKey]uint64
	for key, rec := range b.unconfirmedAsyncTimeouts {
		if managed && (rec.gen != expectGen || exitedClosed(rec.exited)) {
			continue
		}
		if b.hasPendingCancelUnloadForCandidatesLocked([]omlxAsyncOpKey{key}, expectGen) {
			continue
		}
		if out == nil {
			out = make(map[omlxAsyncOpKey]uint64, len(b.unconfirmedAsyncTimeouts))
		}
		out[key] = rec.seq
	}
	return out
}

func (b *OMLXBackend) clearUnconfirmedAsyncTimeoutIfSeqLocked(modelOrServed string, role omlxTargetRole, expectGen uint64, observedSeqs map[omlxAsyncOpKey]uint64) {
	if len(b.unconfirmedAsyncTimeouts) == 0 || len(observedSeqs) == 0 {
		return
	}
	managed := b.isManagedLocked()
	var keys []omlxAsyncOpKey
	if role == omlxTargetRoleAux {
		keys = []omlxAsyncOpKey{omlxAsyncRoleKey(modelOrServed, omlxTargetRoleAux)}
	} else {
		keys = []omlxAsyncOpKey{omlxAsyncModelKey(modelOrServed), omlxChatOpKey(modelOrServed)}
	}
	for _, key := range keys {
		if key.isZero() {
			continue
		}
		if b.hasPendingCancelUnloadForCandidatesLocked([]omlxAsyncOpKey{key}, expectGen) {
			continue
		}
		observedSeq, existedBeforeProbe := observedSeqs[key]
		if !existedBeforeProbe || observedSeq == 0 {
			continue
		}
		if cur, ok := b.unconfirmedAsyncTimeouts[key]; ok {
			if cur.seq != observedSeq {
				continue
			}
			if managed && cur.gen != expectGen {
				continue
			}
			delete(b.unconfirmedAsyncTimeouts, key)
		}
	}
}

func (b *OMLXBackend) hasUnconfirmedAsyncLoadTimeout(modelID string, expectGen uint64) bool {
	if b == nil {
		return false
	}
	served, role := b.resolveModelTargetForRole(modelID, omlxTargetRoleAny)
	b.mu.Lock()
	defer b.mu.Unlock()
	_, _, ok := b.lookupUnconfirmedAsyncTimeoutForRoleLocked(modelID, served, role, expectGen)
	return ok
}

func (b *OMLXBackend) lookupAsyncLoadLocked(modelID string) *omlxAsyncLoadOp {
	if len(b.asyncLoads) == 0 {
		return nil
	}
	for _, cand := range b.candidateAsyncOpKeysForLookupLocked(modelID) {
		if op := b.asyncLoads[cand]; op != nil {
			if cand.role == omlxTargetRoleChat && b.currentAuxServedIDs[op.served] && op.role == omlxTargetRoleAux {
				continue
			}
			return op
		}
	}
	return nil
}

func (b *OMLXBackend) lookupAsyncLoadForRoleLocked(modelID, served string, role omlxTargetRole) *omlxAsyncLoadOp {
	if len(b.asyncLoads) == 0 {
		return nil
	}
	for _, cand := range b.modelCandidateKeysForRoleLocked(modelID, served, role) {
		if op := b.asyncLoads[cand]; op != nil {
			return op
		}
	}
	return nil
}

func (b *OMLXBackend) hasPendingAsyncLoadForRole(modelID, served string, role omlxTargetRole) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lookupAsyncLoadForRoleLocked(modelID, served, role) != nil
}

func (b *OMLXBackend) confirmedAsyncLoadLoaded(modelID string, expectGen uint64, expectDone chan struct{}) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	checkOp := func(op *omlxAsyncLoadOp) bool {
		if op == nil || (!op.loaded && !op.settledLoaded) {
			return false
		}
		if expectGen != 0 && op.gen != expectGen {
			return false
		}
		if expectDone != nil && op.done != expectDone {
			return false
		}
		return true
	}
	if op := b.lookupAsyncLoadLocked(modelID); checkOp(op) {
		return true
	}
	for _, cand := range b.candidateAsyncOpKeysForLookupLocked(modelID) {
		if checkOp(b.lastAsyncOps[cand]) {
			return true
		}
	}
	if expectDone != nil {
		for _, op := range b.lastAsyncOps {
			if checkOp(op) {
				return true
			}
		}
	}
	return false
}

// AsyncLoadBinding returns the (generation, exited) captured by the
// model's pending or most recently settled async load operation.
func (b *OMLXBackend) AsyncLoadBinding(modelID string) (uint64, chan struct{}, bool) {
	if b == nil {
		return 0, nil, false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if op := b.lookupAsyncLoadLocked(modelID); op != nil {
		return op.gen, op.exited, true
	}
	for _, cand := range b.candidateAsyncOpKeysForLookupLocked(modelID) {
		if op, ok := b.lastAsyncOps[cand]; ok && op != nil {
			return op.gen, op.exited, true
		}
	}
	return 0, nil, false
}

// PendingAsyncLoad reports whether an async load operation is currently
// admitted/accepted for modelID.
func (b *OMLXBackend) PendingAsyncLoad(modelID string) bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lookupAsyncLoadLocked(modelID) != nil
}
