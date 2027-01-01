package state

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
)

type pendingScrubEmbed struct {
	scrubCtx context.Context
	msgs     []api.Message
}

type sidecarReconcileEffects struct {
	needsNotify bool
	surviving   []api.Message
	scrubCtx    context.Context
}

type pendingMetaSidecar struct {
	InferredScrubs     map[string][]string `json:"inferred_scrubs,omitempty"`
	ExhaustedOutboxIDs []int64             `json:"exhausted_outbox_ids,omitempty"`
	OutboxMinAttempts  map[int64]int       `json:"outbox_min_attempts,omitempty"`
}

func clonePendingCacheScrubs(src map[string]map[string]bool) map[string]map[string]bool {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]map[string]bool, len(src))
	for rid, ids := range src {
		if len(ids) == 0 {
			continue
		}
		cp := make(map[string]bool, len(ids))
		for id, v := range ids {
			if v {
				cp[id] = true
			}
		}
		if len(cp) > 0 {
			out[rid] = cp
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func mergePendingScrubMaps(dst, src map[string]map[string]bool) map[string]map[string]bool {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string]map[string]bool, len(src))
	}
	for rid, ids := range src {
		if len(ids) == 0 {
			continue
		}
		if dst[rid] == nil {
			dst[rid] = make(map[string]bool, len(ids))
		}
		for id, v := range ids {
			if v {
				dst[rid][id] = true
			}
		}
	}
	return dst
}

func mergeInFlightScrubsInto(dst map[string]map[string]bool, inFlight map[string]map[string]int) map[string]map[string]bool {
	if len(inFlight) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string]map[string]bool, len(inFlight))
	}
	for rid, counts := range inFlight {
		for id, n := range counts {
			if n <= 0 {
				continue
			}
			if dst[rid] == nil {
				dst[rid] = make(map[string]bool)
			}
			dst[rid][id] = true
		}
	}
	return dst
}

func subtractScrubMap(src, exclude map[string]map[string]bool) map[string]map[string]bool {
	if len(src) == 0 {
		return nil
	}
	var out map[string]map[string]bool
	for rid, ids := range src {
		ex := exclude[rid]
		for id, v := range ids {
			if !v || (ex != nil && ex[id]) {
				continue
			}
			if out == nil {
				out = make(map[string]map[string]bool)
			}
			if out[rid] == nil {
				out[rid] = make(map[string]bool)
			}
			out[rid][id] = true
		}
	}
	return out
}

func (s *AppStore) recordPendingCacheScrubWithModeLocked(roomID string, ids []string, confirmed bool) {
	if roomID == "" || len(ids) == 0 {
		return
	}
	if s.pendingCacheScrubs == nil {
		s.pendingCacheScrubs = map[string]map[string]bool{}
	}
	if s.pendingCacheScrubs[roomID] == nil {
		s.pendingCacheScrubs[roomID] = map[string]bool{}
	}
	if confirmed {
		if s.pendingCacheScrubConfirmed == nil {
			s.pendingCacheScrubConfirmed = map[string]map[string]bool{}
		}
		if s.pendingCacheScrubConfirmed[roomID] == nil {
			s.pendingCacheScrubConfirmed[roomID] = map[string]bool{}
		}
	}
	// Never silently evict unflushed pending scrub IDs at a fixed cap; keep
	// every ID until SQLite confirms scrub completion (cache queries chunk by 500).
	for _, id := range ids {
		s.pendingCacheScrubs[roomID][id] = true
		if confirmed {
			s.pendingCacheScrubConfirmed[roomID][id] = true
		}
	}
}

func (s *AppStore) recordInFlightCacheScrubLocked(roomID string, ids []string, confirmed bool) {
	if roomID == "" || len(ids) == 0 {
		return
	}
	if s.inFlightCacheScrubs == nil {
		s.inFlightCacheScrubs = map[string]map[string]int{}
	}
	if s.inFlightCacheScrubs[roomID] == nil {
		s.inFlightCacheScrubs[roomID] = map[string]int{}
	}
	if confirmed {
		if s.inFlightCacheScrubConfirmed == nil {
			s.inFlightCacheScrubConfirmed = map[string]map[string]int{}
		}
		if s.inFlightCacheScrubConfirmed[roomID] == nil {
			s.inFlightCacheScrubConfirmed[roomID] = map[string]int{}
		}
	}
	for _, id := range ids {
		s.inFlightCacheScrubs[roomID][id]++
		if confirmed {
			s.inFlightCacheScrubConfirmed[roomID][id]++
		}
	}
}

func (s *AppStore) completeInFlightCacheScrubLocked(
	scope string,
	tenantID string,
	cs *cache.Store,
	gen uint64,
	roomID string,
	ids []string,
	confirmed bool,
	persistPending bool,
) {
	if s.workspaceScope == scope {
		if s.inFlightCacheScrubs[roomID] != nil {
			for _, id := range ids {
				if n := s.inFlightCacheScrubs[roomID][id]; n <= 1 {
					delete(s.inFlightCacheScrubs[roomID], id)
				} else {
					s.inFlightCacheScrubs[roomID][id] = n - 1
				}
			}
			if len(s.inFlightCacheScrubs[roomID]) == 0 {
				delete(s.inFlightCacheScrubs, roomID)
			}
		}
		if confirmed && s.inFlightCacheScrubConfirmed[roomID] != nil {
			for _, id := range ids {
				if n := s.inFlightCacheScrubConfirmed[roomID][id]; n <= 1 {
					delete(s.inFlightCacheScrubConfirmed[roomID], id)
				} else {
					s.inFlightCacheScrubConfirmed[roomID][id] = n - 1
				}
			}
			if len(s.inFlightCacheScrubConfirmed[roomID]) == 0 {
				delete(s.inFlightCacheScrubConfirmed, roomID)
			}
		}
	}
	if !persistPending {
		return
	}
	if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
		s.recordPendingCacheScrubWithModeLocked(roomID, ids, confirmed)
		return
	}
	if strings.TrimSpace(scope) == "" || roomID == "" || len(ids) == 0 {
		return
	}
	if s.workspacePendingCacheScrubs == nil {
		s.workspacePendingCacheScrubs = make(map[string]map[string]map[string]bool)
	}
	if s.workspacePendingCacheScrubs[scope] == nil {
		s.workspacePendingCacheScrubs[scope] = make(map[string]map[string]bool)
	}
	if s.workspacePendingCacheScrubs[scope][roomID] == nil {
		s.workspacePendingCacheScrubs[scope][roomID] = make(map[string]bool, len(ids))
	}
	for _, id := range ids {
		s.workspacePendingCacheScrubs[scope][roomID][id] = true
	}
	if confirmed {
		if s.workspacePendingScrubConfirmed == nil {
			s.workspacePendingScrubConfirmed = make(map[string]map[string]map[string]bool)
		}
		if s.workspacePendingScrubConfirmed[scope] == nil {
			s.workspacePendingScrubConfirmed[scope] = make(map[string]map[string]bool)
		}
		if s.workspacePendingScrubConfirmed[scope][roomID] == nil {
			s.workspacePendingScrubConfirmed[scope][roomID] = make(map[string]bool, len(ids))
		}
		for _, id := range ids {
			s.workspacePendingScrubConfirmed[scope][roomID][id] = true
		}
	}
}

func (s *AppStore) preservePendingScrubsForScopeLocked(scope string) bool {
	if strings.TrimSpace(scope) == "" {
		return false
	}
	mergedAll := mergePendingScrubMaps(nil, s.pendingCacheScrubs)
	mergedAll = mergeInFlightScrubsInto(mergedAll, s.inFlightCacheScrubs)
	if len(mergedAll) > 0 {
		if s.workspacePendingCacheScrubs == nil {
			s.workspacePendingCacheScrubs = make(map[string]map[string]map[string]bool)
		}
		s.workspacePendingCacheScrubs[scope] = mergePendingScrubMaps(s.workspacePendingCacheScrubs[scope], mergedAll)
	}
	mergedConf := mergePendingScrubMaps(nil, s.pendingCacheScrubConfirmed)
	mergedConf = mergeInFlightScrubsInto(mergedConf, s.inFlightCacheScrubConfirmed)
	if len(mergedConf) > 0 {
		if s.workspacePendingScrubConfirmed == nil {
			s.workspacePendingScrubConfirmed = make(map[string]map[string]map[string]bool)
		}
		s.workspacePendingScrubConfirmed[scope] = mergePendingScrubMaps(s.workspacePendingScrubConfirmed[scope], mergedConf)
	}
	if len(s.exhaustedOutboxItems) > 0 {
		if s.workspaceExhaustedOutboxIDs == nil {
			s.workspaceExhaustedOutboxIDs = make(map[string]map[int64]bool)
		}
		if s.workspaceExhaustedOutboxIDs[scope] == nil {
			s.workspaceExhaustedOutboxIDs[scope] = make(map[int64]bool, len(s.exhaustedOutboxItems))
		}
		for id := range s.exhaustedOutboxItems {
			s.workspaceExhaustedOutboxIDs[scope][id] = true
		}
	}
	if len(s.outboxLaggingMinAttempts) > 0 {
		if s.workspaceOutboxMinAttempts == nil {
			s.workspaceOutboxMinAttempts = make(map[string]map[int64]int)
		}
		if s.workspaceOutboxMinAttempts[scope] == nil {
			s.workspaceOutboxMinAttempts[scope] = make(map[int64]int, len(s.outboxLaggingMinAttempts))
		}
		for id, att := range s.outboxLaggingMinAttempts {
			if att > s.workspaceOutboxMinAttempts[scope][id] {
				s.workspaceOutboxMinAttempts[scope][id] = att
			}
		}
	}
	return len(s.workspacePendingCacheScrubs[scope]) > 0 ||
		len(s.workspaceExhaustedOutboxIDs[scope]) > 0 ||
		len(s.workspaceOutboxMinAttempts[scope]) > 0
}

func (s *AppStore) restorePendingScrubsForScopeLocked(scope string) {
	if strings.TrimSpace(scope) == "" {
		return
	}
	saved := s.workspacePendingCacheScrubs[scope]
	savedConf := s.workspacePendingScrubConfirmed[scope]
	delete(s.workspacePendingCacheScrubs, scope)
	delete(s.workspacePendingScrubConfirmed, scope)
	for rid, idSet := range saved {
		ids := sortedIDsFromSet(idSet)
		if len(ids) == 0 {
			continue
		}
		confSet := savedConf[rid]
		var confIDs, infIDs []string
		for _, id := range ids {
			if confSet != nil && confSet[id] {
				confIDs = append(confIDs, id)
			} else {
				infIDs = append(infIDs, id)
			}
		}
		if len(confIDs) > 0 {
			s.recordPendingCacheScrubWithModeLocked(rid, confIDs, true)
			for _, id := range confIDs {
				s.recordRetractedIDLocked(rid, id)
			}
		}
		if len(infIDs) > 0 {
			// Inferred-only retractions must NEVER be promoted into confirmed
			// s.retractedMessages so a live message on a newer page remains visible.
			s.recordPendingCacheScrubWithModeLocked(rid, infIDs, false)
		}
		allWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(rid), idSet)
		curDraft := s.roomDrafts[rid]
		curMeta := s.roomDraftMeta[rid]
		if curDraft != "" || curMeta.ReplyToID != "" || len(curMeta.InlineQuotes) > 0 || curMeta.TargetComputerID != "" {
			nextDraft, nextMeta, bodyCh, replyCh := CleanDraftForRetracted(curDraft, curMeta, allWithdrawn)
			if bodyCh || replyCh {
				if nextDraft == "" {
					delete(s.roomDrafts, rid)
				} else {
					s.roomDrafts[rid] = nextDraft
				}
				if nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 && nextMeta.TargetComputerID == "" {
					delete(s.roomDraftMeta, rid)
				} else {
					if s.roomDraftMeta == nil {
						s.roomDraftMeta = map[string]RoomDraftMeta{}
					}
					s.roomDraftMeta[rid] = nextMeta
				}
				s.roomDraftSeq[rid]++
			}
		}
	}
	if savedExhausted := s.workspaceExhaustedOutboxIDs[scope]; len(savedExhausted) > 0 {
		delete(s.workspaceExhaustedOutboxIDs, scope)
		for id := range savedExhausted {
			s.recordExhaustedOutboxItemLocked(id, nil)
		}
	}
	if savedMin := s.workspaceOutboxMinAttempts[scope]; len(savedMin) > 0 {
		delete(s.workspaceOutboxMinAttempts, scope)
		for id, att := range savedMin {
			s.recordOutboxLaggingMinAttemptsLocked(id, att)
		}
	}
}

func (s *AppStore) pendingCacheScrubsFilePath(scope string) string {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
}

func (s *AppStore) pendingMetaFilePath(scope string) string {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "cache", "workspaces-v1", scope+".pending-meta.json")
}

func (s *AppStore) readSidecarBytes(path string) ([]byte, error) {
	s.mu.RLock()
	fn := s.testReadSidecarFile
	s.mu.RUnlock()
	if fn != nil {
		return fn(path)
	}
	return os.ReadFile(path)
}

func (s *AppStore) readPendingConfirmedFile(path string) (map[string][]string, error) {
	if path == "" {
		return nil, nil
	}
	raw, err := s.readSidecarBytes(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var loaded map[string][]string
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return nil, err
	}
	return loaded, nil
}

func (s *AppStore) readPendingMetaFile(path string) (pendingMetaSidecar, error) {
	if path == "" {
		return pendingMetaSidecar{}, nil
	}
	raw, err := s.readSidecarBytes(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return pendingMetaSidecar{}, nil
		}
		return pendingMetaSidecar{}, err
	}
	var loaded pendingMetaSidecar
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return pendingMetaSidecar{}, err
	}
	return loaded, nil
}

func serializeScrubMap(m map[string]map[string]bool) map[string][]string {
	if len(m) == 0 {
		return nil
	}
	out := make(map[string][]string, len(m))
	for rid, idSet := range m {
		if ids := sortedIDsFromSet(idSet); len(ids) > 0 {
			out[rid] = ids
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func mergeStringSliceMapIntoSet(dst map[string]map[string]bool, src map[string][]string) map[string]map[string]bool {
	if len(src) == 0 {
		return dst
	}
	if dst == nil {
		dst = make(map[string]map[string]bool, len(src))
	}
	for rid, ids := range src {
		if len(ids) == 0 {
			continue
		}
		if dst[rid] == nil {
			dst[rid] = make(map[string]bool, len(ids))
		}
		for _, id := range ids {
			if id != "" {
				dst[rid][id] = true
			}
		}
	}
	return dst
}

// snapshotAndSyncPendingCacheScrubsFile mirrors confirmed tombstone IDs into
// <scope>.pending-scrubs.json (pure map[string][]string for compatibility) and
// inferred scrub IDs + outbox exhaustion/attempt floors into
// <scope>.pending-meta.json under leaf mutex pendingScrubFileMu. When scope has
// not yet been loaded from disk into RAM, existing unread disk entries are
// preserved and merged rather than overwritten or deleted.
func (s *AppStore) snapshotAndSyncPendingCacheScrubsFile(scope string) {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return
	}
	scrubPath := s.pendingCacheScrubsFilePath(scope)
	metaPath := s.pendingMetaFilePath(scope)
	if scrubPath == "" {
		return
	}
	s.pendingScrubFileMu.Lock()
	defer s.pendingScrubFileMu.Unlock()

	s.mu.RLock()
	snapCache := s.cacheStore
	syncEpoch := s.sidecarReadEpoch
	scrubLoaded := s.isSidecarLoadedLocked(s.pendingScrubsLoadedCache, scope, snapCache)
	metaLoaded := s.isSidecarLoadedLocked(s.pendingMetaLoadedCache, scope, snapCache)
	var (
		allSnap       map[string]map[string]bool
		confSnap      map[string]map[string]bool
		exhaustedSnap map[int64]bool
		minAttSnap    map[int64]int
	)
	if s.workspaceScope == scope {
		allSnap = mergePendingScrubMaps(allSnap, s.pendingCacheScrubs)
		allSnap = mergeInFlightScrubsInto(allSnap, s.inFlightCacheScrubs)
		confSnap = mergePendingScrubMaps(confSnap, s.pendingCacheScrubConfirmed)
		confSnap = mergeInFlightScrubsInto(confSnap, s.inFlightCacheScrubConfirmed)
		for id := range s.exhaustedOutboxItems {
			if exhaustedSnap == nil {
				exhaustedSnap = map[int64]bool{}
			}
			exhaustedSnap[id] = true
		}
		for id, att := range s.outboxLaggingMinAttempts {
			if minAttSnap == nil {
				minAttSnap = map[int64]int{}
			}
			minAttSnap[id] = att
		}
	}
	if saved := s.workspacePendingCacheScrubs[scope]; len(saved) > 0 {
		allSnap = mergePendingScrubMaps(allSnap, saved)
	}
	if savedConf := s.workspacePendingScrubConfirmed[scope]; len(savedConf) > 0 {
		confSnap = mergePendingScrubMaps(confSnap, savedConf)
	}
	for id := range s.workspaceExhaustedOutboxIDs[scope] {
		if exhaustedSnap == nil {
			exhaustedSnap = map[int64]bool{}
		}
		exhaustedSnap[id] = true
	}
	for id, att := range s.workspaceOutboxMinAttempts[scope] {
		if minAttSnap == nil {
			minAttSnap = map[int64]int{}
		}
		if att > minAttSnap[id] {
			minAttSnap[id] = att
		}
	}
	s.mu.RUnlock()

	infSnap := subtractScrubMap(allSnap, confSnap)

	// Sync confirmed scrubs sidecar without ever deleting or overwriting an
	// unread/unreadable <scope>.pending-scrubs.json file.
	writeScrub := true
	if !scrubLoaded {
		if len(confSnap) == 0 {
			writeScrub = false
		} else if diskConf, err := s.readPendingConfirmedFile(scrubPath); err != nil {
			writeScrub = false
		} else {
			confSnap = mergeStringSliceMapIntoSet(confSnap, diskConf)
		}
	}
	if writeScrub {
		if serialized := serializeScrubMap(confSnap); len(serialized) > 0 {
			if !scrubLoaded || s.canDeleteSidecarAtEpoch(scope, snapCache, syncEpoch, false) {
				if raw, err := json.Marshal(serialized); err == nil {
					_ = os.MkdirAll(filepath.Dir(scrubPath), 0o700)
					_ = os.WriteFile(scrubPath, raw, 0o600)
				}
			}
		} else if scrubLoaded && s.canDeleteSidecarAtEpoch(scope, snapCache, syncEpoch, false) {
			_ = os.Remove(scrubPath)
		}
	}

	// Sync metadata sidecar without ever deleting or overwriting an
	// unread/unreadable <scope>.pending-meta.json file.
	writeMeta := true
	if !metaLoaded {
		if len(infSnap) == 0 && len(exhaustedSnap) == 0 && len(minAttSnap) == 0 {
			writeMeta = false
		} else if diskMeta, err := s.readPendingMetaFile(metaPath); err != nil {
			writeMeta = false
		} else {
			infSnap = mergeStringSliceMapIntoSet(infSnap, diskMeta.InferredScrubs)
			infSnap = subtractScrubMap(infSnap, confSnap)
			for _, id := range diskMeta.ExhaustedOutboxIDs {
				if exhaustedSnap == nil {
					exhaustedSnap = map[int64]bool{}
				}
				exhaustedSnap[id] = true
			}
			for id, att := range diskMeta.OutboxMinAttempts {
				if minAttSnap == nil {
					minAttSnap = map[int64]int{}
				}
				if att > minAttSnap[id] {
					minAttSnap[id] = att
				}
			}
		}
	}
	if writeMeta {
		var meta pendingMetaSidecar
		meta.InferredScrubs = serializeScrubMap(infSnap)
		if len(exhaustedSnap) > 0 {
			meta.ExhaustedOutboxIDs = make([]int64, 0, len(exhaustedSnap))
			for id := range exhaustedSnap {
				meta.ExhaustedOutboxIDs = append(meta.ExhaustedOutboxIDs, id)
			}
			slices.Sort(meta.ExhaustedOutboxIDs)
		}
		if len(minAttSnap) > 0 {
			meta.OutboxMinAttempts = minAttSnap
		}
		if len(meta.InferredScrubs) > 0 || len(meta.ExhaustedOutboxIDs) > 0 || len(meta.OutboxMinAttempts) > 0 {
			if !metaLoaded || s.canDeleteSidecarAtEpoch(scope, snapCache, syncEpoch, true) {
				if raw, err := json.Marshal(meta); err == nil {
					_ = os.MkdirAll(filepath.Dir(metaPath), 0o700)
					_ = os.WriteFile(metaPath, raw, 0o600)
				}
			}
		} else if metaLoaded && s.canDeleteSidecarAtEpoch(scope, snapCache, syncEpoch, true) {
			_ = os.Remove(metaPath)
		}
	}
}

func (s *AppStore) scrubLiveRoomStateForPendingIDsLocked(roomID string, ids []string, confirmed bool) bool {
	if roomID == "" || len(ids) == 0 {
		return false
	}
	idSet := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id != "" {
			idSet[id] = true
		}
	}
	if len(idSet) == 0 {
		return false
	}
	changed := false
	allWithdrawn := mergeRetractedSets(s.retractedSetForRoomLocked(roomID), idSet)
	curDraft := s.roomDrafts[roomID]
	curMeta := s.roomDraftMeta[roomID]
	if curDraft != "" || curMeta.ReplyToID != "" || len(curMeta.InlineQuotes) > 0 || curMeta.TargetComputerID != "" {
		nextDraft, nextMeta, bodyCh, replyCh := CleanDraftForRetracted(curDraft, curMeta, allWithdrawn)
		if bodyCh || replyCh || nextDraft != curDraft || nextMeta.ReplyToID != curMeta.ReplyToID || len(nextMeta.InlineQuotes) != len(curMeta.InlineQuotes) {
			if nextDraft == "" {
				delete(s.roomDrafts, roomID)
			} else {
				s.roomDrafts[roomID] = nextDraft
			}
			if nextMeta.ReplyToID == "" && len(nextMeta.InlineQuotes) == 0 && nextMeta.TargetComputerID == "" {
				delete(s.roomDraftMeta, roomID)
			} else {
				if s.roomDraftMeta == nil {
					s.roomDraftMeta = map[string]RoomDraftMeta{}
				}
				s.roomDraftMeta[roomID] = nextMeta
			}
			s.roomDraftSeq[roomID]++
			changed = true
		}
	}
	if !confirmed {
		return changed
	}
	if existing := s.roomMessages[roomID]; len(existing) > 0 {
		kept := make([]api.Message, 0, len(existing))
		for _, m := range existing {
			if allWithdrawn[m.ID] {
				changed = true
				continue
			}
			scrubbed := scrubMessageQuoteRefs(m, allWithdrawn)
			if messageQuoteRefChanged(m, scrubbed) {
				changed = true
			}
			kept = append(kept, scrubbed)
		}
		s.roomMessages[roomID] = kept
	}
	if pins := s.roomPins[roomID]; len(pins) > 0 {
		keptPins := make([]api.Message, 0, len(pins))
		for _, p := range pins {
			if allWithdrawn[p.ID] {
				changed = true
				continue
			}
			scrubbed := scrubMessageQuoteRefs(p, allWithdrawn)
			if messageQuoteRefChanged(p, scrubbed) {
				changed = true
			}
			keptPins = append(keptPins, scrubbed)
		}
		s.roomPins[roomID] = keptPins
	}
	for i := range s.rooms {
		if s.rooms[i].ID == roomID && s.rooms[i].LatestMessage != nil &&
			(isRetractedMessageKind(s.rooms[i].LatestMessage.MessageKind) || allWithdrawn[strings.TrimSpace(s.rooms[i].LatestMessage.ID)]) {
			s.rooms[i].LatestMessage = s.latestCleanRoomMessageSummaryLocked(roomID, allWithdrawn)
			changed = true
		}
	}
	return changed
}

func (s *AppStore) runSidecarReconcileEffects(session OutboxSession, eff sidecarReconcileEffects) {
	if eff.needsNotify {
		s.notify()
	}
	if len(eff.surviving) > 0 && session.Cache != nil {
		s.refreshScrubbedMessageEmbeddings(eff.scrubCtx, session.Scope, session.TenantID, session.Cache, session.Generation, eff.surviving)
	}
}

// reconcilePendingCacheScrubsCore loads disk sidecars, scrubs live RAM drafts
// (and confirmed room messages/pins), flushes pure-SQLite scrubs under
// cacheWriteMu, and ACK-deletes exhausted outbox rows without invoking
// s.notify() or embedding refresh while any caller lock (including
// messageDrainMu) may be held.
func (s *AppStore) reconcilePendingCacheScrubsCore(ctx context.Context, session OutboxSession, cs *cache.Store) (sidecarReconcileEffects, error) {
	if cs == nil || session.Scope == "" {
		return sidecarReconcileEffects{}, nil
	}
	s.pendingScrubFileMu.Lock()
	s.mu.RLock()
	sameWSBeforeRead := s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation)
	readEpoch := s.sidecarReadEpoch
	s.mu.RUnlock()
	if !sameWSBeforeRead {
		s.pendingScrubFileMu.Unlock()
		return sidecarReconcileEffects{}, errSidecarReadStale
	}
	diskConfirmed, scrubErr := s.readPendingConfirmedFile(s.pendingCacheScrubsFilePath(session.Scope))
	diskMeta, metaErr := s.readPendingMetaFile(s.pendingMetaFilePath(session.Scope))
	s.pendingScrubFileMu.Unlock()

	var (
		exhaustedToAck []int64
		ramChanged     bool
		stampEpoch     uint64
	)
	s.mu.Lock()
	if !s.isSidecarEpochCurrentLocked(session.Scope, session.TenantID, cs, session.Generation, readEpoch) {
		s.mu.Unlock()
		return sidecarReconcileEffects{}, errSidecarReadStale
	}
	if scrubErr != nil || metaErr != nil {
		s.sidecarReadEpoch++
	}
	stampEpoch = s.sidecarReadEpoch
	if scrubErr == nil {
		if s.pendingScrubsLoadedCache == nil {
			s.pendingScrubsLoadedCache = map[string]sidecarMountStamp{}
		}
		s.pendingScrubsLoadedCache[session.Scope] = sidecarMountStamp{cache: cs, epoch: stampEpoch}
		for rid, ids := range diskConfirmed {
			if len(ids) == 0 {
				continue
			}
			s.recordPendingCacheScrubWithModeLocked(rid, ids, true)
			for _, id := range ids {
				s.recordRetractedIDLocked(rid, id)
			}
			if s.scrubLiveRoomStateForPendingIDsLocked(rid, ids, true) {
				ramChanged = true
			}
		}
	} else {
		delete(s.pendingScrubsLoadedCache, session.Scope)
	}
	if metaErr == nil {
		if s.pendingMetaLoadedCache == nil {
			s.pendingMetaLoadedCache = map[string]sidecarMountStamp{}
		}
		s.pendingMetaLoadedCache[session.Scope] = sidecarMountStamp{cache: cs, epoch: stampEpoch}
		for rid, ids := range diskMeta.InferredScrubs {
			if len(ids) == 0 {
				continue
			}
			s.recordPendingCacheScrubWithModeLocked(rid, ids, false)
			if s.scrubLiveRoomStateForPendingIDsLocked(rid, ids, false) {
				ramChanged = true
			}
		}
		for _, id := range diskMeta.ExhaustedOutboxIDs {
			s.recordExhaustedOutboxItemLocked(id, nil)
		}
		for id, att := range diskMeta.OutboxMinAttempts {
			s.recordOutboxLaggingMinAttemptsLocked(id, att)
		}
	} else {
		delete(s.pendingMetaLoadedCache, session.Scope)
	}
	for id := range s.exhaustedOutboxItems {
		exhaustedToAck = append(exhaustedToAck, id)
	}
	for id, att := range s.outboxMinAttempts {
		if att >= cache.MaxOutboxAttempts {
			if _, ok := s.exhaustedOutboxItems[id]; !ok {
				exhaustedToAck = append(exhaustedToAck, id)
			}
		}
	}
	s.mu.Unlock()

	var (
		surviving  []api.Message
		scrubCtx   context.Context
		reconciled bool
	)
	if s.PendingCacheScrubCount() > 0 {
		s.cacheWriteMu.Lock()
		surviving, scrubCtx, reconciled, _ = s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, cs)
		s.cacheWriteMu.Unlock()
	}
	ackedExhausted := 0
	if len(exhaustedToAck) > 0 {
		opCtx := s.closeContext()
		s.outboxMu.Lock()
		for _, id := range exhaustedToAck {
			if ackErr := cs.AckOutbox(opCtx, id); ackErr == nil {
				s.clearExhaustedOutboxItem(id)
				s.clearOutboxMinAttempts(id)
				s.clearPausedTargetOutboxItem(id)
				s.clearCommittedOutboxItem(id)
				ackedExhausted++
			}
		}
		s.outboxMu.Unlock()
	}
	s.mu.RLock()
	stillCurrent := s.isSidecarEpochCurrentLocked(session.Scope, session.TenantID, cs, session.Generation, stampEpoch)
	s.mu.RUnlock()
	if !stillCurrent {
		return sidecarReconcileEffects{
			needsNotify: ramChanged || reconciled || ackedExhausted > 0,
			surviving:   surviving,
			scrubCtx:    scrubCtx,
		}, errSidecarReadStale
	}
	s.snapshotAndSyncPendingCacheScrubsFile(session.Scope)
	if ackedExhausted > 0 {
		s.mu.RLock()
		statsGuard := s.snapshotCacheStatsGuardLocked(cs)
		s.mu.RUnlock()
		if stats, err := cs.Stats(s.closeContext()); err == nil {
			s.mu.Lock()
			s.applyCacheStatsIfCurrentLocked(statsGuard, stats)
			s.mu.Unlock()
		}
	}
	eff := sidecarReconcileEffects{
		needsNotify: ramChanged || reconciled || ackedExhausted > 0,
		surviving:   surviving,
		scrubCtx:    scrubCtx,
	}
	if metaErr != nil {
		return eff, metaErr
	}
	return eff, scrubErr
}

func (s *AppStore) reconcilePendingCacheScrubsOnMount(ctx context.Context, session OutboxSession, cs *cache.Store) (int, error) {
	eff, err := s.reconcilePendingCacheScrubsCore(ctx, session, cs)
	s.runSidecarReconcileEffects(session, eff)
	if eff.needsNotify {
		return 1, err
	}
	return 0, err
}

// ensurePendingSidecarsLoadedCore gates outbox replay on sidecar readiness when
// SetOnline(true) or DrainMessageOutbox races ahead of hydrateFromCache.
// Returns deferred notifier and embedding effects so callers holding
// messageDrainMu execute them strictly after unlocking messageDrainMu.
func (s *AppStore) ensurePendingSidecarsLoadedCore(ctx context.Context, session OutboxSession) (sidecarReconcileEffects, error) {
	if session.Cache == nil || strings.TrimSpace(session.Scope) == "" {
		return sidecarReconcileEffects{}, nil
	}
	s.mu.RLock()
	sameWS := s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation)
	loaded := sameWS &&
		s.isSidecarLoadedLocked(s.pendingScrubsLoadedCache, session.Scope, session.Cache) &&
		s.isSidecarLoadedLocked(s.pendingMetaLoadedCache, session.Scope, session.Cache)
	s.mu.RUnlock()
	if !sameWS {
		return sidecarReconcileEffects{}, cache.ErrStopOutboxDrain
	}
	if !loaded {
		return s.reconcilePendingCacheScrubsCore(s.closeContext(), session, session.Cache)
	}
	if s.PendingCacheScrubCount() > 0 {
		s.cacheWriteMu.Lock()
		surviving, scrubCtx, reconciled, _ := s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, session.Cache)
		s.cacheWriteMu.Unlock()
		return sidecarReconcileEffects{
			needsNotify: reconciled,
			surviving:   surviving,
			scrubCtx:    scrubCtx,
		}, nil
	}
	return sidecarReconcileEffects{}, nil
}

// flushPendingCacheScrubsBeforeExpiry performs a bounded synchronous retry of
// any failed retraction SQLite scrubs (e.g., transient outbox payload UPDATE
// error) before 401 auth expiry closes the workspace cache. Caller must obey
// messageDrainMu -> cacheWriteMu -> outboxMu -> s.mu.
func (s *AppStore) flushPendingCacheScrubsBeforeExpiry(session OutboxSession) {
	if session.Cache == nil || s.PendingCacheScrubCount() == 0 {
		return
	}
	s.cacheWriteMu.Lock()
	_, _, _, _ = s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, session.Cache)
	s.cacheWriteMu.Unlock()
}
