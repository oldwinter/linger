package companionclient

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/klauspost/compress/zstd"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

const (
	maxCASConflictRetries = 3
	maxDecompressedBytes  = 64 << 20
)

// CommitFileEntry describes one chunked file inside an encrypted CommitPayload.
type CommitFileEntry struct {
	Path      string    `json:"path"`
	SHA256    string    `json:"sha256"`
	Size      int64     `json:"size"`
	ChunkIDs  []string  `json:"chunk_ids"`
	UpdatedAt time.Time `json:"updated_at"`
	Deleted   bool      `json:"deleted,omitempty"`
}

// CommitPayload is the zero-knowledge manifest encrypted under K_meta_enc.
type CommitPayload struct {
	Version        int               `json:"v"`
	CommitID       string            `json:"commit_id"`
	ParentCommitID string            `json:"parent_commit_id"`
	DeviceID       string            `json:"device_id"`
	Kind           string            `json:"kind"` // "sync" | "rollback"
	CreatedAt      time.Time         `json:"created_at"`
	VectorClock    map[string]int64  `json:"vector_clock"`
	Files          []CommitFileEntry `json:"files"`
}

type localSnapshotArchive struct {
	Version int        `json:"v"`
	Files   []SyncFile `json:"files"`
}

// Sync runs one incremental E2EE sync pass against Companion Cloud:
// collects files from all registered adapters, runs mandatory secret scanning,
// splits files into 256 KiB chunks with HMAC convergent dedup, uploads only
// missing zstd+XChaCha20-Poly1305 encrypted blobs, and commits with CAS.
// On 409 COMMIT_CONFLICT, divergent files are preserved losslessly as
// "<stem>.conflict-<device>-<ts>.md" copies and persisted in companion_sync_conflicts.
func (s *Service) Sync(ctx context.Context, tenantID, accountID string) (SyncResult, error) {
	lock := s.syncLockFor(tenantID, accountID)
	lock.Lock()
	defer lock.Unlock()
	return s.syncWithLockHeld(ctx, tenantID, accountID)
}

func (s *Service) syncWithLockHeld(ctx context.Context, tenantID, accountID string) (SyncResult, error) {
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "sync", "push", "")
		return SyncResult{}, ErrAirGapped
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return SyncResult{}, err
	}
	if state.AirGapped {
		s.recordBlocked(ctx, tenantID, accountID, "sync", "push", "")
		return SyncResult{}, ErrAirGapped
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return SyncResult{}, ErrNotConfigured
	}
	eval, err := s.evaluateStateEntitlement(state)
	if err != nil {
		return SyncResult{}, err
	}
	if !eval.HasFeature(companioncrypto.FeatureE2EESync) {
		return SyncResult{}, ErrEntitlementRequired
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return SyncResult{}, err
	}
	keys, err := s.openKeySet(state)
	if err != nil {
		return SyncResult{}, err
	}
	defer keys.Zeroize()

	localFiles, err := s.collectWithOpenConflicts(ctx, tenantID, accountID)
	if err != nil {
		return SyncResult{}, err
	}

	return s.pushFilesWithCAS(ctx, &state, bearerToken, keys, localFiles, "sync")
}

// collectWithOpenConflicts collects live adapter files and preserves any still-open
// conflict copies (for example under agents-bundle/, whose adapter skips ".conflict-"
// files) so subsequent Sync / StartAutoSync passes never silently wipe unresolved
// conflict copies from Companion Cloud.
func (s *Service) collectWithOpenConflicts(ctx context.Context, tenantID, accountID string) ([]SyncFile, error) {
	localFiles, err := s.collectAndScanAll(ctx, tenantID, accountID)
	if err != nil {
		return nil, err
	}
	conflicts, err := s.repo.ListConflicts(ctx, tenantID, accountID, true)
	if err != nil {
		return nil, err
	}
	present := make(map[string]struct{}, len(localFiles))
	for _, f := range localFiles {
		if !f.Deleted {
			present[normalizeSyncPath(f.Path)] = struct{}{}
		}
	}
	added := false
	for _, cf := range conflicts {
		if cf.Status != ConflictStatusOpen {
			continue
		}
		cp := normalizeSyncPath(cf.ConflictPath)
		if cp == "" {
			continue
		}
		if _, exists := present[cp]; exists {
			continue
		}
		present[cp] = struct{}{}
		ts := cf.CreatedAt.UTC()
		if ts.IsZero() {
			ts = s.now().UTC()
		}
		localFiles = append(localFiles, SyncFile{
			Path:      cp,
			Content:   []byte(cf.LocalContent),
			UpdatedAt: ts,
		})
		added = true
	}
	if added {
		slices.SortFunc(localFiles, func(a, b SyncFile) int {
			return strings.Compare(a.Path, b.Path)
		})
	}
	return localFiles, nil
}

// autoSyncWithLockHeld runs one background auto-sync pass and skips redundant
// commits when neither the local workspace nor the remote vault head changed
// since LastHeadCommitID.
func (s *Service) autoSyncWithLockHeld(ctx context.Context, tenantID, accountID string) (SyncResult, bool, error) {
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "sync", "push", "")
		return SyncResult{}, false, ErrAirGapped
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return SyncResult{}, false, err
	}
	if state.AirGapped {
		s.recordBlocked(ctx, tenantID, accountID, "sync", "push", "")
		return SyncResult{}, false, ErrAirGapped
	}
	// Re-check live SyncEnabled under the per-account sync lock because
	// RunAutoSyncOnce lists eligible targets before acquiring syncLockFor; a
	// concurrent UpdateConfig(SyncEnabled=false) must immediately suppress the
	// pending auto-sync pass with zero outbound requests.
	if !state.SyncEnabled {
		return SyncResult{}, false, nil
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return SyncResult{}, false, ErrNotConfigured
	}
	eval, err := s.evaluateStateEntitlement(state)
	if err != nil {
		return SyncResult{}, false, err
	}
	if !eval.HasFeature(companioncrypto.FeatureE2EESync) {
		return SyncResult{}, false, ErrEntitlementRequired
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return SyncResult{}, false, err
	}
	keys, err := s.openKeySet(state)
	if err != nil {
		return SyncResult{}, false, err
	}
	defer keys.Zeroize()

	localFiles, err := s.collectWithOpenConflicts(ctx, tenantID, accountID)
	if err != nil {
		return SyncResult{}, false, err
	}

	if state.LastHeadCommitID == "" && len(localFiles) == 0 {
		remoteCommits, listErr := s.cloud.ListCommits(ctx, state.EndpointURL, bearerToken, state.VaultID, 0)
		if listErr == nil && len(remoteCommits) == 0 {
			return SyncResult{SyncedFiles: 0}, false, nil
		}
	}

	if state.LastHeadCommitID != "" {
		localDigest := syncFilesDigest(localFiles)
		remoteCommits, listErr := s.cloud.ListCommits(ctx, state.EndpointURL, bearerToken, state.VaultID, state.LastServerSeq)
		if listErr == nil && !hasNewerRemoteCommit(remoteCommits, state.LastServerSeq, state.LastHeadCommitID) {
			if s.matchesAutoSyncDigest(tenantID, accountID, state.VaultID, state.LastHeadCommitID, localDigest) {
				return SyncResult{
					CommitID:    state.LastHeadCommitID,
					ServerSeq:   state.LastServerSeq,
					SyncedFiles: len(localFiles),
				}, false, nil
			}
			if baseEntries := s.loadBaseCommitEntries(ctx, state, state.LastHeadCommitID, state.LastServerSeq, bearerToken, keys, nil); baseEntries != nil {
				if commitEntriesDigest(baseEntries) == localDigest {
					s.recordAutoSyncDigest(tenantID, accountID, state.VaultID, state.LastHeadCommitID, localDigest)
					return SyncResult{
						CommitID:    state.LastHeadCommitID,
						ServerSeq:   state.LastServerSeq,
						SyncedFiles: len(localFiles),
					}, false, nil
				}
			}
		}
	}

	res, err := s.pushFilesWithCAS(ctx, &state, bearerToken, keys, localFiles, "sync")
	if err != nil {
		return SyncResult{}, false, err
	}
	return res, true, nil
}

func hasNewerRemoteCommit(commits []CloudCommitRecord, lastSeq int64, lastCommitID string) bool {
	for _, c := range commits {
		if c.ServerSeq > lastSeq {
			return true
		}
		if c.ServerSeq == lastSeq && c.CommitID != "" && lastCommitID != "" && c.CommitID != lastCommitID {
			return true
		}
	}
	return false
}

func (s *Service) pushFilesWithCAS(
	ctx context.Context,
	state *ClientState,
	bearerToken string,
	keys *companioncrypto.KeySet,
	localFiles []SyncFile,
	commitKind string,
) (SyncResult, error) {
	workingFiles := cloneSyncFiles(localFiles)
	parentCommitID := state.LastHeadCommitID
	baseServerSeq := state.LastServerSeq
	clock := maps.Clone(state.VectorClock)
	if clock == nil {
		clock = map[string]int64{}
	}

	totalUploaded := 0
	totalReused := 0
	conflictsCreated := 0

	for attempt := 0; attempt <= maxCASConflictRetries; attempt++ {
		entries, blobMap, totalBytes := chunkAndIndexFiles(keys.ChunkMAC, workingFiles)
		allBlobIDs := make([]string, 0, len(blobMap))
		for id := range blobMap {
			allBlobIDs = append(allBlobIDs, id)
		}
		slices.Sort(allBlobIDs)

		missing, err := s.cloud.MissingBlobs(ctx, state.EndpointURL, bearerToken, state.VaultID, allBlobIDs)
		if err != nil {
			s.persistSyncError(ctx, state, err)
			return SyncResult{}, err
		}
		missingSet := make(map[string]struct{}, len(missing))
		for _, id := range missing {
			missingSet[id] = struct{}{}
		}
		totalReused += len(allBlobIDs) - len(missing)

		for _, blobID := range missing {
			plainChunk, ok := blobMap[blobID]
			if !ok {
				continue
			}
			compressed, cErr := compressZstd(plainChunk)
			if cErr != nil {
				return SyncResult{}, cErr
			}
			aad := blobAAD(state.VaultID, blobID)
			cipherBytes, sErr := companioncrypto.SealXChaCha(keys.BlobEnc, compressed, aad)
			if sErr != nil {
				return SyncResult{}, sErr
			}
			if uErr := s.cloud.PutBlob(ctx, state.EndpointURL, bearerToken, state.VaultID, blobID, cipherBytes); uErr != nil {
				s.persistSyncError(ctx, state, uErr)
				return SyncResult{}, uErr
			}
			totalUploaded++
		}

		nextClock := maps.Clone(clock)
		nextClock[state.DeviceID]++
		now := s.now().UTC()
		commitID := idgen.New("cmpc")

		payload := CommitPayload{
			Version:        1,
			CommitID:       commitID,
			ParentCommitID: parentCommitID,
			DeviceID:       state.DeviceID,
			Kind:           commitKind,
			CreatedAt:      now,
			VectorClock:    nextClock,
			Files:          entries,
		}
		cipherCommitB64, err := sealCommitPayload(keys.MetaEnc, state.VaultID, payload)
		if err != nil {
			return SyncResult{}, err
		}

		resp, err := s.cloud.PostCommit(ctx, state.EndpointURL, bearerToken, state.VaultID, CloudCommitRequest{
			ExpectedParentCommitID: parentCommitID,
			CommitID:               commitID,
			DeviceID:               state.DeviceID,
			CiphertextCommit:       cipherCommitB64,
			BlobRefs:               allBlobIDs,
			SnapshotMeta: CloudSnapshotMeta{
				FileCount:  len(entries),
				TotalBytes: totalBytes,
				DeviceID:   state.DeviceID,
				Kind:       commitKind,
				CreatedAt:  now,
			},
		})
		if err == nil {
			state.LastHeadCommitID = resp.CommitID
			if state.LastHeadCommitID == "" {
				state.LastHeadCommitID = commitID
			}
			state.LastServerSeq = resp.ServerSeq
			state.VectorClock = nextClock
			state.LastSyncedAt = &now
			state.LastSyncError = ""
			if _, saveErr := s.repo.UpsertClientState(ctx, *state); saveErr != nil {
				return SyncResult{}, saveErr
			}
			s.recordAutoSyncDigest(state.TenantID, state.AccountID, state.VaultID, state.LastHeadCommitID, syncFilesDigest(workingFiles))
			return SyncResult{
				CommitID:         state.LastHeadCommitID,
				ServerSeq:        resp.ServerSeq,
				UploadedBlobs:    totalUploaded,
				ReusedBlobs:      totalReused,
				SyncedFiles:      len(entries),
				ConflictsCreated: conflictsCreated,
				SyncedAt:         now,
			}, nil
		}

		var conflictErr *CommitConflictError
		if !errors.As(err, &conflictErr) || attempt == maxCASConflictRetries {
			s.persistSyncError(ctx, state, err)
			return SyncResult{}, err
		}

		// Handle 409 COMMIT_CONFLICT losslessly by reconstructing remote head,
		// comparing against the common base commit (and vector clocks), preserving
		// divergent copies as .conflict-<device>-<ts>.md, and retrying CAS against
		// head_commit_id. When the merged tree matches the remote head with zero
		// conflicts (for example a clean pull on a second device), fast-forward
		// directly to head_commit_id without emitting a redundant commit.
		mergedFiles, mergedClock, createdConflicts, fastForward, mergeErr := s.reconcileConflict(
			ctx, *state, parentCommitID, baseServerSeq, bearerToken, keys, workingFiles, clock, commitID, conflictErr.Conflict,
		)
		if mergeErr != nil {
			s.persistSyncError(ctx, state, mergeErr)
			return SyncResult{}, mergeErr
		}
		if commitKind == "sync" && fastForward && len(createdConflicts) == 0 && conflictsCreated == 0 {
			now := s.now().UTC()
			state.LastHeadCommitID = conflictErr.Conflict.HeadCommitID
			if conflictErr.Conflict.HeadServerSeq > state.LastServerSeq {
				state.LastServerSeq = conflictErr.Conflict.HeadServerSeq
			}
			state.VectorClock = mergedClock
			state.LastSyncedAt = &now
			state.LastSyncError = ""
			if _, saveErr := s.repo.UpsertClientState(ctx, *state); saveErr != nil {
				return SyncResult{}, saveErr
			}
			s.recordAutoSyncDigest(state.TenantID, state.AccountID, state.VaultID, state.LastHeadCommitID, syncFilesDigest(mergedFiles))
			return SyncResult{
				CommitID:         state.LastHeadCommitID,
				ServerSeq:        state.LastServerSeq,
				UploadedBlobs:    totalUploaded,
				ReusedBlobs:      totalReused,
				SyncedFiles:      len(mergedFiles),
				ConflictsCreated: 0,
				SyncedAt:         now,
			}, nil
		}
		conflictsCreated += len(createdConflicts)
		workingFiles = mergedFiles
		clock = mergedClock
		parentCommitID = conflictErr.Conflict.HeadCommitID
		if conflictErr.Conflict.HeadServerSeq > baseServerSeq {
			baseServerSeq = conflictErr.Conflict.HeadServerSeq
		}
		if conflictErr.Conflict.HeadServerSeq > state.LastServerSeq {
			state.LastServerSeq = conflictErr.Conflict.HeadServerSeq
		}
	}

	return SyncResult{}, ErrCommitConflict
}

func (s *Service) loadBaseCommitEntries(
	ctx context.Context,
	state ClientState,
	baseCommitID string,
	baseServerSeq int64,
	bearerToken string,
	keys *companioncrypto.KeySet,
	remoteCommits []CloudCommitRecord,
) map[string]CommitFileEntry {
	if baseCommitID == "" {
		return nil
	}
	var baseRecord *CloudCommitRecord
	for i := range remoteCommits {
		if remoteCommits[i].CommitID == baseCommitID {
			baseRecord = &remoteCommits[i]
			break
		}
	}
	if baseRecord == nil {
		afterSeq := baseServerSeq - 1
		if afterSeq < 0 {
			afterSeq = 0
		}
		fetched, err := s.cloud.ListCommits(ctx, state.EndpointURL, bearerToken, state.VaultID, afterSeq)
		if err == nil {
			for i := range fetched {
				if fetched[i].CommitID == baseCommitID {
					baseRecord = &fetched[i]
					break
				}
			}
		}
	}
	if baseRecord == nil || baseRecord.CiphertextCommit == "" {
		return nil
	}
	basePayload, err := openCommitPayload(keys.MetaEnc, state.VaultID, baseRecord.CommitID, baseRecord.CiphertextCommit)
	if err != nil {
		return nil
	}
	out := make(map[string]CommitFileEntry, len(basePayload.Files))
	for _, entry := range basePayload.Files {
		out[entry.Path] = entry
	}
	return out
}

func fileContentSHA256(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

func (s *Service) reconcileConflict(
	ctx context.Context,
	state ClientState,
	baseCommitID string,
	baseServerSeq int64,
	bearerToken string,
	keys *companioncrypto.KeySet,
	localFiles []SyncFile,
	localClock map[string]int64,
	localCommitID string,
	conflict CloudCommitConflictResponse,
) ([]SyncFile, map[string]int64, []SyncConflictRecord, bool, error) {
	remoteCommits := conflict.Commits
	if len(remoteCommits) == 0 {
		fetched, err := s.cloud.ListCommits(ctx, state.EndpointURL, bearerToken, state.VaultID, baseServerSeq)
		if err != nil {
			return nil, nil, nil, false, err
		}
		remoteCommits = fetched
	}
	if len(remoteCommits) == 0 {
		return localFiles, localClock, nil, false, nil
	}

	headRecord := remoteCommits[len(remoteCommits)-1]
	for _, c := range remoteCommits {
		if c.CommitID == conflict.HeadCommitID {
			headRecord = c
			break
		}
	}
	remotePayload, err := openCommitPayload(keys.MetaEnc, state.VaultID, headRecord.CommitID, headRecord.CiphertextCommit)
	if err != nil {
		return nil, nil, nil, false, fmt.Errorf("decrypt remote head commit %s: %w", headRecord.CommitID, err)
	}
	remoteFiles, err := s.downloadCommitFiles(ctx, state, bearerToken, keys, remotePayload)
	if err != nil {
		return nil, nil, nil, false, err
	}
	baseByPath := s.loadBaseCommitEntries(ctx, state, baseCommitID, baseServerSeq, bearerToken, keys, remoteCommits)

	localByPath := map[string]SyncFile{}
	for _, f := range localFiles {
		localByPath[f.Path] = f
	}
	remoteByPath := map[string]SyncFile{}
	for _, f := range remoteFiles {
		remoteByPath[f.Path] = f
	}

	relation := compareVectorClocks(localClock, remotePayload.VectorClock)
	now := s.now().UTC()
	merged := make([]SyncFile, 0, len(localByPath)+len(remoteByPath))
	createdConflicts := make([]SyncConflictRecord, 0)
	appliedToLocal := make([]SyncFile, 0)

	allPaths := map[string]struct{}{}
	for p := range localByPath {
		allPaths[p] = struct{}{}
	}
	for p := range remoteByPath {
		allPaths[p] = struct{}{}
	}
	sortedPaths := make([]string, 0, len(allPaths))
	for p := range allPaths {
		sortedPaths = append(sortedPaths, p)
	}
	slices.Sort(sortedPaths)

	recordConflict := func(p string, lf, rf SyncFile) error {
		remoteDev := remotePayload.DeviceID
		if remoteDev == "" {
			remoteDev = headRecord.DeviceID
		}
		conflictPath := ConflictFilePath(p, remoteDev, now)
		conflictFile := SyncFile{
			Path:      conflictPath,
			Content:   slices.Clone(lf.Content),
			UpdatedAt: now,
		}
		merged = append(merged, rf, conflictFile)
		appliedToLocal = append(appliedToLocal, rf, conflictFile)

		localText := ""
		if utf8.Valid(lf.Content) {
			localText = string(lf.Content)
		}
		remoteText := ""
		if utf8.Valid(rf.Content) {
			remoteText = string(rf.Content)
		}
		rec, createErr := s.repo.CreateConflict(ctx, SyncConflictRecord{
			ID:             idgen.New("cmpcf"),
			TenantID:       state.TenantID,
			AccountID:      state.AccountID,
			SourcePath:     p,
			ConflictPath:   conflictPath,
			LocalCommitID:  localCommitID,
			RemoteCommitID: headRecord.CommitID,
			RemoteDeviceID: remoteDev,
			LocalContent:   localText,
			RemoteContent:  remoteText,
			Status:         ConflictStatusOpen,
		})
		if createErr != nil {
			return createErr
		}
		createdConflicts = append(createdConflicts, rec)
		return nil
	}

	for _, p := range sortedPaths {
		lf, hasLocal := localByPath[p]
		rf, hasRemote := remoteByPath[p]
		switch {
		case hasLocal && !hasRemote:
			if baseByPath != nil {
				if baseEntry, wasInBase := baseByPath[p]; wasInBase && !baseEntry.Deleted {
					localChanged := lf.Deleted || fileContentSHA256(lf.Content) != baseEntry.SHA256
					if !localChanged {
						appliedToLocal = append(appliedToLocal, SyncFile{Path: p, Deleted: true, UpdatedAt: now})
						if isUnstoredAdapterConflictPath(p) {
							_ = s.dismissOpenConflictByPath(ctx, state.TenantID, state.AccountID, p)
						}
						continue
					}
				}
			}
			merged = append(merged, lf)
		case !hasLocal && hasRemote:
			if baseByPath != nil {
				if baseEntry, wasInBase := baseByPath[p]; wasInBase && !baseEntry.Deleted {
					remoteChanged := rf.Deleted || fileContentSHA256(rf.Content) != baseEntry.SHA256
					if !remoteChanged {
						continue
					}
				}
			}
			merged = append(merged, rf)
			appliedToLocal = append(appliedToLocal, rf)
			if !rf.Deleted && isUnstoredAdapterConflictPath(p) {
				remoteDev := remotePayload.DeviceID
				if remoteDev == "" {
					remoteDev = headRecord.DeviceID
				}
				_ = s.ensureOpenMirroredConflictRecord(ctx, state.TenantID, state.AccountID, p, rf.Content, remoteByPath, localCommitID, headRecord.CommitID, remoteDev)
			}
		case bytes.Equal(lf.Content, rf.Content) && lf.Deleted == rf.Deleted:
			merged = append(merged, lf)
		case baseByPath != nil:
			baseEntry, wasInBase := baseByPath[p]
			localChanged := !wasInBase || lf.Deleted != baseEntry.Deleted || (!lf.Deleted && fileContentSHA256(lf.Content) != baseEntry.SHA256)
			remoteChanged := !wasInBase || rf.Deleted != baseEntry.Deleted || (!rf.Deleted && fileContentSHA256(rf.Content) != baseEntry.SHA256)
			switch {
			case !localChanged && remoteChanged:
				merged = append(merged, rf)
				appliedToLocal = append(appliedToLocal, rf)
			case localChanged && !remoteChanged:
				merged = append(merged, lf)
			default:
				if err := recordConflict(p, lf, rf); err != nil {
					return nil, nil, nil, false, err
				}
			}
		case relation == clockAfter:
			// Local strictly dominates remote: retain local.
			merged = append(merged, lf)
		default:
			// Both sides hold divergent content without a matching common base:
			// keep remote at source_path AND preserve local losslessly at
			// <stem>.conflict-<device>-<ts>.md (never overwrite/drop!).
			if err := recordConflict(p, lf, rf); err != nil {
				return nil, nil, nil, false, err
			}
		}
	}

	if len(appliedToLocal) > 0 {
		appliedToLocal = ensureCompleteAgentBundleApply(appliedToLocal, merged)
		if err := s.applyToAdapters(ctx, state.TenantID, state.AccountID, appliedToLocal); err != nil {
			return nil, nil, nil, false, err
		}
	}

	mergedClock := mergeVectorClocks(localClock, remotePayload.VectorClock)
	fastForward := len(createdConflicts) == 0 && syncFilesEqual(merged, remoteFiles)
	return merged, mergedClock, createdConflicts, fastForward, nil
}

func syncFilesDigest(files []SyncFile) string {
	active := make(map[string]string, len(files))
	for _, f := range files {
		if f.Deleted {
			continue
		}
		active[f.Path] = fileContentSHA256(f.Content)
	}
	paths := make([]string, 0, len(active))
	for p := range active {
		paths = append(paths, p)
	}
	slices.Sort(paths)
	h := sha256.New()
	for _, p := range paths {
		_, _ = h.Write([]byte(p))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(active[p]))
		_, _ = h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func commitEntriesDigest(entries map[string]CommitFileEntry) string {
	active := make(map[string]string, len(entries))
	for p, entry := range entries {
		if entry.Deleted {
			continue
		}
		active[p] = entry.SHA256
	}
	paths := make([]string, 0, len(active))
	for p := range active {
		paths = append(paths, p)
	}
	slices.Sort(paths)
	h := sha256.New()
	for _, p := range paths {
		_, _ = h.Write([]byte(p))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write([]byte(active[p]))
		_, _ = h.Write([]byte{'\n'})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func syncFilesEqual(a, b []SyncFile) bool {
	mapA := make(map[string][]byte, len(a))
	for _, f := range a {
		if !f.Deleted {
			mapA[f.Path] = f.Content
		}
	}
	mapB := make(map[string][]byte, len(b))
	for _, f := range b {
		if !f.Deleted {
			mapB[f.Path] = f.Content
		}
	}
	if len(mapA) != len(mapB) {
		return false
	}
	for p, contentA := range mapA {
		contentB, ok := mapB[p]
		if !ok || !bytes.Equal(contentA, contentB) {
			return false
		}
	}
	return true
}

// ListConflicts returns unresolved (or all) lossless sync conflicts for the caller.
func (s *Service) ListConflicts(ctx context.Context, tenantID, accountID string, openOnly bool) ([]SyncConflictRecord, error) {
	return s.repo.ListConflicts(ctx, tenantID, accountID, openOnly)
}

// ResolveConflict resolves a lossless sync conflict by keeping local, remote,
// or merged content, applying the chosen content via adapters, and marking the
// conflict record resolved.
func (s *Service) ResolveConflict(ctx context.Context, tenantID, accountID, conflictID, resolution, mergedContent string) (SyncConflictRecord, error) {
	if strings.TrimSpace(conflictID) == "" || !utf8.ValidString(conflictID) || strings.ContainsRune(conflictID, 0) {
		return SyncConflictRecord{}, fmt.Errorf("%w: invalid conflict id", ErrInvalidConfig)
	}
	record, found, err := s.repo.GetConflict(ctx, conflictID, tenantID, accountID)
	if err != nil {
		return SyncConflictRecord{}, err
	}
	if !found {
		return SyncConflictRecord{}, ErrConflictNotFound
	}

	now := s.now().UTC()
	var (
		newStatus string
		toApply   []SyncFile
	)
	switch resolution {
	case ResolutionKeepLocal:
		newStatus = ConflictStatusResolvedLocal
		toApply = []SyncFile{
			{Path: record.SourcePath, Content: []byte(record.LocalContent), UpdatedAt: now},
			{Path: record.ConflictPath, Deleted: true, UpdatedAt: now},
		}
	case ResolutionKeepRemote:
		newStatus = ConflictStatusResolvedRemote
		toApply = []SyncFile{
			{Path: record.SourcePath, Content: []byte(record.RemoteContent), UpdatedAt: now},
			{Path: record.ConflictPath, Deleted: true, UpdatedAt: now},
		}
	case ResolutionKeepMerged:
		newStatus = ConflictStatusResolvedMerged
		toApply = []SyncFile{
			{Path: record.SourcePath, Content: []byte(mergedContent), UpdatedAt: now},
			{Path: record.ConflictPath, Deleted: true, UpdatedAt: now},
		}
	case ResolutionDismiss:
		newStatus = ConflictStatusDismissed
	default:
		return SyncConflictRecord{}, fmt.Errorf("%w: invalid conflict resolution %q", ErrInvalidConfig, resolution)
	}

	if len(toApply) > 0 {
		if err := s.applyToAdapters(ctx, tenantID, accountID, toApply); err != nil {
			return SyncConflictRecord{}, err
		}
	}
	return s.repo.ResolveConflict(ctx, conflictID, tenantID, accountID, newStatus)
}

// ListSnapshots returns Cloud Time Machine snapshots (when configured and not
// Air-Gapped) merged with local protection snapshots (including pre_rollback).
func (s *Service) ListSnapshots(ctx context.Context, tenantID, accountID string) ([]SnapshotSummary, error) {
	localRows, err := s.repo.ListLocalSnapshots(ctx, tenantID, accountID)
	if err != nil {
		return nil, err
	}
	out := make([]SnapshotSummary, 0, len(localRows))
	for _, row := range localRows {
		out = append(out, SnapshotSummary{
			ID:             row.ID,
			Source:         "local",
			Kind:           row.Kind,
			CommitID:       row.SourceCommitID,
			FileCount:      row.FileCount,
			TotalBytes:     row.TotalBytes,
			Summary:        row.Summary,
			CreatedAt:      row.CreatedAt,
			TargetCommitID: row.TargetCommitID,
		})
	}

	state, found, err := s.repo.GetClientState(ctx, tenantID, accountID)
	if err != nil || !found || state.EndpointURL == "" || state.Mode == ModeLocalOnly || state.VaultID == "" {
		return out, err
	}
	if s.IsAirGapped(ctx, tenantID, accountID) {
		return out, nil
	}
	if bearerToken, tokenErr := s.openBearerToken(state); tokenErr == nil {
		if cloudSnaps, cloudErr := s.cloud.ListSnapshots(ctx, state.EndpointURL, bearerToken, state.VaultID); cloudErr == nil {
			for _, c := range cloudSnaps {
				kind := c.SnapshotMeta.Kind
				if kind == "" {
					kind = "sync"
				}
				createdAt := c.CreatedAt
				if createdAt.IsZero() {
					createdAt = c.SnapshotMeta.CreatedAt
				}
				out = append(out, SnapshotSummary{
					ID:         c.CommitID,
					Source:     "cloud",
					Kind:       kind,
					CommitID:   c.CommitID,
					ServerSeq:  c.ServerSeq,
					DeviceID:   c.DeviceID,
					FileCount:  c.SnapshotMeta.FileCount,
					TotalBytes: c.SnapshotMeta.TotalBytes,
					Summary:    fmt.Sprintf("Cloud snapshot #%d (%d files)", c.ServerSeq, c.SnapshotMeta.FileCount),
					CreatedAt:  createdAt.UTC(),
				})
			}
		}
	}
	slices.SortFunc(out, func(a, b SnapshotSummary) int {
		if a.CreatedAt.After(b.CreatedAt) {
			return -1
		}
		if a.CreatedAt.Before(b.CreatedAt) {
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
	return out, nil
}

// RollbackToSnapshot restores either a Cloud Time Machine snapshot or a local
// snapshot. It ALWAYS creates and persists a local pre_rollback protection
// snapshot of the current workspace BEFORE modifying any local state; if
// creating the protection snapshot fails, the rollback aborts without touching
// local data.
func (s *Service) RollbackToSnapshot(ctx context.Context, tenantID, accountID, snapshotID string) (RollbackResult, error) {
	if !utf8.ValidString(snapshotID) || strings.ContainsRune(snapshotID, 0) {
		return RollbackResult{}, fmt.Errorf("%w: invalid snapshot id", ErrInvalidConfig)
	}
	snapshotID = strings.TrimSpace(snapshotID)
	if snapshotID == "" {
		return RollbackResult{}, ErrSnapshotNotFound
	}
	state, err := s.loadOrInitState(ctx, tenantID, accountID)
	if err != nil {
		return RollbackResult{}, err
	}

	// Step 1 (mandatory safety gate): capture current local files into a
	// compressed local pre_rollback protection snapshot BEFORE touching state.
	currentLocalFiles, err := s.collectRawAll(ctx, tenantID, accountID)
	if err != nil {
		return RollbackResult{}, fmt.Errorf("collect local state for pre_rollback snapshot: %w", err)
	}
	preRollback, err := s.saveLocalSnapshot(
		ctx, tenantID, accountID,
		LocalSnapshotKindPreRollback,
		state.LastHeadCommitID,
		snapshotID,
		fmt.Sprintf("Automatic pre-rollback protection before restoring %s", snapshotID),
		currentLocalFiles,
	)
	if err != nil {
		return RollbackResult{}, fmt.Errorf("create mandatory pre_rollback protection snapshot: %w", err)
	}

	// Step 2: check if target is a local snapshot first (works even offline / Air-Gapped!).
	if localTarget, found, lErr := s.repo.GetLocalSnapshot(ctx, snapshotID, tenantID, accountID); lErr != nil {
		return RollbackResult{}, lErr
	} else if found {
		restoredFiles, decErr := decodeLocalSnapshotPayload(localTarget.PayloadZstd)
		if decErr != nil {
			return RollbackResult{}, decErr
		}
		toApply := buildRollbackApplySet(currentLocalFiles, restoredFiles, s.now().UTC())
		if applyErr := s.applyToAdapters(ctx, tenantID, accountID, toApply); applyErr != nil {
			return RollbackResult{}, applyErr
		}
		return RollbackResult{
			PreRollbackSnapshotID: preRollback.ID,
			RestoredSnapshotID:    localTarget.ID,
			NewCommitID:           state.LastHeadCommitID,
			RestoredFiles:         len(restoredFiles),
			RolledBackAt:          s.now().UTC(),
		}, nil
	}

	// Step 3: restore from Cloud Time Machine snapshot.
	if s.IsAirGapped(ctx, tenantID, accountID) {
		s.recordBlocked(ctx, tenantID, accountID, "sync", "rollback", "")
		return RollbackResult{}, ErrAirGapped
	}
	if state.EndpointURL == "" || state.Mode == ModeLocalOnly {
		return RollbackResult{}, ErrNotConfigured
	}
	bearerToken, err := s.openBearerToken(state)
	if err != nil {
		return RollbackResult{}, err
	}
	keys, err := s.openKeySet(state)
	if err != nil {
		return RollbackResult{}, err
	}
	defer keys.Zeroize()

	cloudSnaps, err := s.cloud.ListSnapshots(ctx, state.EndpointURL, bearerToken, state.VaultID)
	if err != nil {
		return RollbackResult{}, err
	}
	var targetRecord *CloudCommitRecord
	for i := range cloudSnaps {
		if cloudSnaps[i].CommitID == snapshotID || (cloudSnaps[i].SnapshotID != "" && cloudSnaps[i].SnapshotID == snapshotID) {
			targetRecord = &cloudSnaps[i]
			break
		}
	}
	if targetRecord == nil {
		return RollbackResult{}, ErrSnapshotNotFound
	}
	if targetRecord.CiphertextCommit == "" {
		commits, listErr := s.cloud.ListCommits(ctx, state.EndpointURL, bearerToken, state.VaultID, 0)
		if listErr != nil {
			return RollbackResult{}, listErr
		}
		for i := range commits {
			if commits[i].CommitID == targetRecord.CommitID {
				targetRecord.CiphertextCommit = commits[i].CiphertextCommit
				break
			}
		}
	}

	targetPayload, err := openCommitPayload(keys.MetaEnc, state.VaultID, targetRecord.CommitID, targetRecord.CiphertextCommit)
	if err != nil {
		return RollbackResult{}, fmt.Errorf("decrypt target cloud snapshot %s: %w", snapshotID, err)
	}
	restoredFiles, err := s.downloadCommitFiles(ctx, state, bearerToken, keys, targetPayload)
	if err != nil {
		return RollbackResult{}, err
	}

	toApply := buildRollbackApplySet(currentLocalFiles, restoredFiles, s.now().UTC())
	if err := s.applyToAdapters(ctx, tenantID, accountID, toApply); err != nil {
		return RollbackResult{}, err
	}

	// Append a forward rollback commit preserving audit history.
	pushRes, err := s.pushFilesWithCAS(ctx, &state, bearerToken, keys, restoredFiles, "rollback")
	if err != nil {
		return RollbackResult{}, err
	}

	return RollbackResult{
		PreRollbackSnapshotID: preRollback.ID,
		RestoredSnapshotID:    targetRecord.CommitID,
		NewCommitID:           pushRes.CommitID,
		RestoredFiles:         len(restoredFiles),
		RolledBackAt:          pushRes.SyncedAt,
	}, nil
}

func (s *Service) saveLocalSnapshot(
	ctx context.Context,
	tenantID, accountID, kind, sourceCommitID, targetCommitID, summary string,
	files []SyncFile,
) (LocalSnapshotRecord, error) {
	var totalBytes int64
	paths := make([]string, 0, len(files))
	for _, f := range files {
		totalBytes += int64(len(f.Content))
		paths = append(paths, f.Path)
	}
	slices.Sort(paths)
	manifestBytes, err := json.Marshal(map[string]any{
		"file_count": len(files),
		"paths":      paths,
	})
	if err != nil {
		return LocalSnapshotRecord{}, err
	}
	archiveJSON, err := json.Marshal(localSnapshotArchive{
		Version: 1,
		Files:   files,
	})
	if err != nil {
		return LocalSnapshotRecord{}, err
	}
	payloadZstd, err := compressZstd(archiveJSON)
	if err != nil {
		return LocalSnapshotRecord{}, err
	}
	return s.repo.CreateLocalSnapshot(ctx, LocalSnapshotRecord{
		ID:             idgen.New("cmpsnp"),
		TenantID:       tenantID,
		AccountID:      accountID,
		Kind:           kind,
		SourceCommitID: sourceCommitID,
		TargetCommitID: targetCommitID,
		Summary:        summary,
		FileCount:      len(files),
		TotalBytes:     totalBytes,
		ManifestJSON:   manifestBytes,
		PayloadZstd:    payloadZstd,
	})
}

func decodeLocalSnapshotPayload(payloadZstd []byte) ([]SyncFile, error) {
	raw, err := decompressZstd(payloadZstd)
	if err != nil {
		return nil, err
	}
	var arch localSnapshotArchive
	if err := json.Unmarshal(raw, &arch); err != nil {
		return nil, err
	}
	return arch.Files, nil
}

func (s *Service) downloadCommitFiles(
	ctx context.Context,
	state ClientState,
	bearerToken string,
	keys *companioncrypto.KeySet,
	payload CommitPayload,
) ([]SyncFile, error) {
	files := make([]SyncFile, 0, len(payload.Files))
	chunkCache := map[string][]byte{}
	for _, entry := range payload.Files {
		if entry.Deleted {
			files = append(files, SyncFile{
				Path:      entry.Path,
				UpdatedAt: entry.UpdatedAt,
				Deleted:   true,
			})
			continue
		}
		var assembled bytes.Buffer
		for _, blobID := range entry.ChunkIDs {
			plainChunk, cached := chunkCache[blobID]
			if !cached {
				cipherBytes, err := s.cloud.GetBlob(ctx, state.EndpointURL, bearerToken, state.VaultID, blobID)
				if err != nil {
					return nil, err
				}
				compressed, err := companioncrypto.OpenXChaCha(keys.BlobEnc, cipherBytes, blobAAD(state.VaultID, blobID))
				if err != nil {
					return nil, fmt.Errorf("decrypt blob %s: %w", blobID, err)
				}
				plainChunk, err = decompressZstd(compressed)
				if err != nil {
					return nil, fmt.Errorf("decompress blob %s: %w", blobID, err)
				}
				if gotID := companioncrypto.ChunkID(keys.ChunkMAC, plainChunk); gotID != blobID {
					return nil, fmt.Errorf("blob %s failed HMAC integrity verification", blobID)
				}
				chunkCache[blobID] = plainChunk
			}
			assembled.Write(plainChunk)
		}
		content := assembled.Bytes()
		sum := sha256.Sum256(content)
		if entry.SHA256 != "" && hex.EncodeToString(sum[:]) != entry.SHA256 {
			return nil, fmt.Errorf("file %s failed SHA-256 verification after reassembly", entry.Path)
		}
		files = append(files, SyncFile{
			Path:      entry.Path,
			Content:   content,
			UpdatedAt: entry.UpdatedAt,
		})
	}
	return files, nil
}

func chunkAndIndexFiles(chunkMACKey [companioncrypto.MasterKeyBytes]byte, files []SyncFile) ([]CommitFileEntry, map[string][]byte, int64) {
	sorted := cloneSyncFiles(files)
	slices.SortFunc(sorted, func(a, b SyncFile) int {
		return strings.Compare(a.Path, b.Path)
	})
	entries := make([]CommitFileEntry, 0, len(sorted))
	blobMap := make(map[string][]byte)
	var totalBytes int64

	for _, f := range sorted {
		if f.Deleted {
			entries = append(entries, CommitFileEntry{
				Path:      f.Path,
				ChunkIDs:  []string{},
				UpdatedAt: f.UpdatedAt,
				Deleted:   true,
			})
			continue
		}
		sum := sha256.Sum256(f.Content)
		chunkIDs := make([]string, 0, (len(f.Content)/SyncChunkSize)+1)
		if len(f.Content) == 0 {
			id := companioncrypto.ChunkID(chunkMACKey, []byte{})
			blobMap[id] = []byte{}
			chunkIDs = append(chunkIDs, id)
		} else {
			for offset := 0; offset < len(f.Content); offset += SyncChunkSize {
				end := min(offset+SyncChunkSize, len(f.Content))
				chunk := f.Content[offset:end]
				id := companioncrypto.ChunkID(chunkMACKey, chunk)
				if _, exists := blobMap[id]; !exists {
					blobMap[id] = slices.Clone(chunk)
				}
				chunkIDs = append(chunkIDs, id)
			}
		}
		totalBytes += int64(len(f.Content))
		entries = append(entries, CommitFileEntry{
			Path:      f.Path,
			SHA256:    hex.EncodeToString(sum[:]),
			Size:      int64(len(f.Content)),
			ChunkIDs:  chunkIDs,
			UpdatedAt: f.UpdatedAt,
		})
	}
	return entries, blobMap, totalBytes
}

func sealCommitPayload(metaEncKey [companioncrypto.MasterKeyBytes]byte, vaultID string, payload CommitPayload) (string, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	compressed, err := compressZstd(raw)
	if err != nil {
		return "", err
	}
	sealed, err := companioncrypto.SealXChaCha(metaEncKey, compressed, commitAAD(vaultID, payload.CommitID))
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func openCommitPayload(metaEncKey [companioncrypto.MasterKeyBytes]byte, vaultID, commitID, ciphertextB64 string) (CommitPayload, error) {
	sealed, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(ciphertextB64))
	if err != nil {
		return CommitPayload{}, err
	}
	compressed, err := companioncrypto.OpenXChaCha(metaEncKey, sealed, commitAAD(vaultID, commitID))
	if err != nil {
		return CommitPayload{}, err
	}
	raw, err := decompressZstd(compressed)
	if err != nil {
		return CommitPayload{}, err
	}
	var payload CommitPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return CommitPayload{}, err
	}
	return payload, nil
}

func blobAAD(vaultID, blobID string) []byte {
	return []byte("lingerx-companion/v1/blob:" + vaultID + ":" + blobID)
}

func commitAAD(vaultID, commitID string) []byte {
	return []byte("lingerx-companion/v1/commit:" + vaultID + ":" + commitID)
}

func vaultHeaderAAD(vaultID string) []byte {
	return []byte("lingerx-companion/v1/vault-header:" + vaultID)
}

func compressZstd(plain []byte) ([]byte, error) {
	enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))
	if err != nil {
		return nil, err
	}
	defer enc.Close()
	return enc.EncodeAll(plain, make([]byte, 0, len(plain))), nil
}

func decompressZstd(compressed []byte) ([]byte, error) {
	dec, err := zstd.NewReader(nil, zstd.WithDecoderMaxMemory(maxDecompressedBytes))
	if err != nil {
		return nil, err
	}
	defer dec.Close()
	return dec.DecodeAll(compressed, nil)
}

type clockRelation int

const (
	clockEqual clockRelation = iota
	clockBefore
	clockAfter
	clockConcurrent
)

func compareVectorClocks(a, b map[string]int64) clockRelation {
	keys := map[string]struct{}{}
	for k := range a {
		keys[k] = struct{}{}
	}
	for k := range b {
		keys[k] = struct{}{}
	}
	aLess := false
	bLess := false
	for k := range keys {
		va := a[k]
		vb := b[k]
		if va < vb {
			aLess = true
		} else if va > vb {
			bLess = true
		}
	}
	switch {
	case !aLess && !bLess:
		return clockEqual
	case aLess && !bLess:
		return clockBefore
	case !aLess && bLess:
		return clockAfter
	default:
		return clockConcurrent
	}
}

func mergeVectorClocks(a, b map[string]int64) map[string]int64 {
	out := make(map[string]int64, len(a)+len(b))
	for k, v := range a {
		out[k] = v
	}
	for k, v := range b {
		if cur, ok := out[k]; !ok || v > cur {
			out[k] = v
		}
	}
	return out
}

var deviceSlugUnsafePattern = regexp.MustCompile(`[^a-zA-Z0-9_-]+`)

// ConflictFilePath formats a deterministic, lossless conflict sibling path in
// the canonical form "<stem>.conflict-<device>-<ts>.md" (preserving the file's
// directory and using .md for Markdown or extensionless files).
func ConflictFilePath(sourcePath, remoteDeviceID string, ts time.Time) string {
	clean := normalizeSyncPath(sourcePath)
	dir := path.Dir(clean)
	base := path.Base(clean)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if ext == "" {
		ext = ".md"
	}
	dev := strings.ToLower(strings.Trim(deviceSlugUnsafePattern.ReplaceAllString(strings.TrimSpace(remoteDeviceID), "-"), "-"))
	if dev == "" {
		dev = "remote"
	}
	if len(dev) > 24 {
		dev = dev[:24]
	}
	stamp := ts.UTC().Format("20060102t150405z")
	filename := fmt.Sprintf("%s.conflict-%s-%s%s", stem, dev, stamp, ext)
	if dir == "." || dir == "" {
		return filename
	}
	return dir + "/" + filename
}

func isUnstoredAdapterConflictPath(p string) bool {
	return strings.HasPrefix(p, "agents-bundle/") && strings.Contains(p, ".conflict-")
}

func sourcePathFromConflictPath(conflictPath string) string {
	dir := path.Dir(conflictPath)
	base := path.Base(conflictPath)
	idx := strings.Index(base, ".conflict-")
	if idx <= 0 {
		return conflictPath
	}
	ext := path.Ext(base)
	sourceBase := base[:idx] + ext
	if dir == "." || dir == "" {
		return sourceBase
	}
	return dir + "/" + sourceBase
}

func (s *Service) dismissOpenConflictByPath(ctx context.Context, tenantID, accountID, conflictPath string) error {
	conflicts, err := s.repo.ListConflicts(ctx, tenantID, accountID, true)
	if err != nil {
		return err
	}
	target := normalizeSyncPath(conflictPath)
	for _, cf := range conflicts {
		if cf.Status == ConflictStatusOpen && normalizeSyncPath(cf.ConflictPath) == target {
			if _, err := s.repo.ResolveConflict(ctx, cf.ID, tenantID, accountID, ConflictStatusDismissed); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Service) ensureOpenMirroredConflictRecord(
	ctx context.Context,
	tenantID, accountID, conflictPath string,
	conflictContent []byte,
	remoteByPath map[string]SyncFile,
	localCommitID, remoteCommitID, remoteDeviceID string,
) error {
	conflicts, err := s.repo.ListConflicts(ctx, tenantID, accountID, true)
	if err != nil {
		return err
	}
	target := normalizeSyncPath(conflictPath)
	for _, cf := range conflicts {
		if cf.Status == ConflictStatusOpen && normalizeSyncPath(cf.ConflictPath) == target {
			return nil
		}
	}
	sourcePath := sourcePathFromConflictPath(target)
	localText := ""
	if utf8.Valid(conflictContent) {
		localText = string(conflictContent)
	}
	remoteText := ""
	if srcFile, ok := remoteByPath[sourcePath]; ok && utf8.Valid(srcFile.Content) {
		remoteText = string(srcFile.Content)
	}
	_, err = s.repo.CreateConflict(ctx, SyncConflictRecord{
		ID:             idgen.New("cmpcf"),
		TenantID:       tenantID,
		AccountID:      accountID,
		SourcePath:     sourcePath,
		ConflictPath:   target,
		LocalCommitID:  localCommitID,
		RemoteCommitID: remoteCommitID,
		RemoteDeviceID: remoteDeviceID,
		LocalContent:   localText,
		RemoteContent:  remoteText,
		Status:         ConflictStatusOpen,
	})
	return err
}

func buildRollbackApplySet(currentFiles, targetFiles []SyncFile, now time.Time) []SyncFile {
	targetPaths := make(map[string]struct{}, len(targetFiles))
	out := make([]SyncFile, 0, len(targetFiles)+len(currentFiles))
	for _, f := range targetFiles {
		targetPaths[f.Path] = struct{}{}
		out = append(out, f)
	}
	for _, f := range currentFiles {
		if f.Deleted {
			continue
		}
		if _, exists := targetPaths[f.Path]; !exists {
			out = append(out, SyncFile{
				Path:      f.Path,
				Deleted:   true,
				UpdatedAt: now,
			})
		}
	}
	return out
}

func ensureCompleteAgentBundleApply(applied, merged []SyncFile) []SyncFile {
	touchesBundle := false
	seen := make(map[string]struct{}, len(applied))
	for _, f := range applied {
		seen[f.Path] = struct{}{}
		if strings.HasPrefix(f.Path, "agents-bundle/") {
			touchesBundle = true
		}
	}
	if !touchesBundle {
		return applied
	}
	out := make([]SyncFile, 0, len(applied)+len(merged))
	out = append(out, applied...)
	for _, f := range merged {
		if f.Deleted || !strings.HasPrefix(f.Path, "agents-bundle/") || strings.Contains(f.Path, ".conflict-") {
			continue
		}
		if _, exists := seen[f.Path]; exists {
			continue
		}
		seen[f.Path] = struct{}{}
		out = append(out, SyncFile{
			Path:      f.Path,
			Content:   slices.Clone(f.Content),
			UpdatedAt: f.UpdatedAt,
		})
	}
	return out
}

func cloneSyncFiles(files []SyncFile) []SyncFile {
	out := make([]SyncFile, len(files))
	for i, f := range files {
		out[i] = SyncFile{
			Path:      f.Path,
			Content:   slices.Clone(f.Content),
			UpdatedAt: f.UpdatedAt,
			Deleted:   f.Deleted,
		}
	}
	return out
}
