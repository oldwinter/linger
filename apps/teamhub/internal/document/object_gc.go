package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"os"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/riverqueue/river"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
)

const (
	documentPurgeObjectGCKind       = "document.purge_object_gc"
	documentPurgeObjectGCBusyDelay  = 5 * time.Second
	documentPurgeObjectGCMaxBackoff = 30 * time.Minute
	documentPurgeObjectGCMaxTries   = 25
)

// DocumentPurgeObjectGCArgs asks River to reclaim one detached artifact object
// key enqueued inside a Library Trash purge transaction.
type DocumentPurgeObjectGCArgs struct {
	ObjectKey string `json:"object_key"`
}

// Kind identifies the River job kind for purged Document artifact GC.
func (DocumentPurgeObjectGCArgs) Kind() string { return documentPurgeObjectGCKind }

// InsertOpts schedules purged object GC on the default queue with deduplication
// across unfinished jobs for the same object key.
func (DocumentPurgeObjectGCArgs) InsertOpts() river.InsertOpts {
	return river.InsertOpts{
		Queue:       jobs.QueueDefault,
		MaxAttempts: documentPurgeObjectGCMaxTries,
		UniqueOpts:  jobs.UniqueUnfinished,
	}
}

type documentPurgeObjectGCWorker struct {
	river.WorkerDefaults[DocumentPurgeObjectGCArgs]
	service *Service
}

func (w *documentPurgeObjectGCWorker) Work(ctx context.Context, job *river.Job[DocumentPurgeObjectGCArgs]) error {
	_, busy, err := w.service.reclaimOnePurgedObject(ctx, job.Args.ObjectKey, true)
	if busy {
		return river.JobSnooze(documentPurgeObjectGCBusyDelay)
	}
	return err
}

func lockArtifactObjectTx(ctx context.Context, tx pgx.Tx, objectKey string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "artifact-object|"+objectKey)
	return err
}

func tryLockArtifactObjectTx(ctx context.Context, tx pgx.Tx, objectKey string) (bool, error) {
	var locked bool
	err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))`, "artifact-object|"+objectKey).Scan(&locked)
	return locked, err
}

type artifactObjectWrite struct {
	Key      string
	Contents []byte
	Digest   [sha256.Size]byte
}

// ensureArtifactObjectsUnderLock acquires canonical object-key advisory locks
// inside the caller's committing transaction and ensures every content-addressed
// object exists on disk before DB references commit. Holding the same advisory
// lock until commit eliminates the PutIfAbsent -> Commit vs RefCheck -> Delete
// TOCTOU race with GC workers.
func ensureArtifactObjectsUnderLock(
	ctx context.Context,
	tx pgx.Tx,
	objects artifactstore.ObjectStore,
	writes []artifactObjectWrite,
) (map[string]artifactstore.Object, error) {
	if len(writes) == 0 {
		return nil, nil
	}
	if objects == nil {
		return nil, ErrObjectStoreUnavailable
	}
	dedup := make(map[string]artifactObjectWrite, len(writes))
	keys := make([]string, 0, len(writes))
	for _, w := range writes {
		if w.Key == "" {
			continue
		}
		if _, seen := dedup[w.Key]; !seen {
			dedup[w.Key] = w
			keys = append(keys, w.Key)
		}
	}
	sort.Strings(keys)
	stored := make(map[string]artifactstore.Object, len(keys))
	for _, key := range keys {
		if err := lockArtifactObjectTx(ctx, tx, key); err != nil {
			return nil, err
		}
		w := dedup[key]
		obj, _, err := objects.PutIfAbsent(ctx, key, bytes.NewReader(w.Contents), int64(len(w.Contents)), w.Digest)
		if err != nil || obj.Key != key || obj.Size != int64(len(w.Contents)) {
			if err == nil {
				err = ErrObjectStoreUnavailable
			}
			return nil, errors.Join(ErrObjectStoreUnavailable, err)
		}
		stored[key] = obj
	}
	return stored, nil
}

const objectStillReferencedSQL = `SELECT
	EXISTS (SELECT 1 FROM document_versions v WHERE v.content_object_id=$1)
	OR EXISTS (SELECT 1 FROM document_assets a WHERE a.content_object_id=$1)
	OR EXISTS (SELECT 1 FROM document_latest_projections p WHERE p.content_object_id=$1)
	OR EXISTS (SELECT 1 FROM capture_media_outputs m WHERE m.object_key=$1)
	OR EXISTS (SELECT 1 FROM voice_media_epochs e WHERE e.playlist_object_key=$1)
	OR EXISTS (
		SELECT 1 FROM skill_manifests sm, jsonb_array_elements(sm.files) AS f
		WHERE f->>'object_key'=$1
	)`

func objectStillReferencedInTx(ctx context.Context, tx pgx.Tx, objectKey string) (bool, error) {
	var referenced bool
	err := tx.QueryRow(ctx, objectStillReferencedSQL, objectKey).Scan(&referenced)
	return referenced, err
}

func (s *Service) enqueuePurgedObjectsTx(ctx context.Context, tx pgx.Tx, candidates []purgeObjectCandidate) ([]string, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	sorted := make([]purgeObjectCandidate, len(candidates))
	copy(sorted, candidates)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].Key < sorted[j].Key
	})
	keys := make([]string, 0, len(sorted))
	for _, c := range sorted {
		if c.Key == "" {
			continue
		}
		if _, err := tx.Exec(ctx, `
			INSERT INTO document_purge_object_gc (object_key, expected_size_bytes, enqueued_at, next_attempt_at)
			VALUES ($1, $2, clock_timestamp(), clock_timestamp())
			ON CONFLICT (object_key) DO UPDATE
			SET expected_size_bytes = GREATEST(document_purge_object_gc.expected_size_bytes, EXCLUDED.expected_size_bytes),
			    next_attempt_at = LEAST(document_purge_object_gc.next_attempt_at, clock_timestamp())
		`, c.Key, c.Size); err != nil {
			return nil, err
		}
		if err := jobs.InsertOrWakeTx(ctx, tx, DocumentPurgeObjectGCArgs{ObjectKey: c.Key}, nil); err != nil {
			return nil, err
		}
		keys = append(keys, c.Key)
	}
	return keys, nil
}

// DrainPurgedObjectGC performs a best-effort synchronous reclamation pass for
// the given persisted GC object keys, returning the exact sum of bytes
// physically deleted from artifact storage. Any key that fails deletion remains
// durably queued in document_purge_object_gc (and River) for background retry.
func (s *Service) DrainPurgedObjectGC(ctx context.Context, objectKeys []string) int64 {
	if s == nil || s.pool == nil || s.objects == nil || len(objectKeys) == 0 {
		return 0
	}
	keys := make([]string, len(objectKeys))
	copy(keys, objectKeys)
	sort.Strings(keys)
	var freedTotal int64
	for _, key := range keys {
		if ctx.Err() != nil {
			break
		}
		freed, _, err := s.reclaimOnePurgedObject(ctx, key, false)
		if err != nil {
			slog.Warn("library trash purge object GC deferred for retry", "object_key", key, "error", err)
			continue
		}
		freedTotal += freed
	}
	return freedTotal
}

// DrainDuePurgedObjects claims and processes up to limit due entries from
// document_purge_object_gc. Returns reclaimed bytes, remaining failed count,
// and the first query error if the queue could not be read.
func (s *Service) DrainDuePurgedObjects(ctx context.Context, limit int) (int64, int, error) {
	if s == nil || s.pool == nil || s.objects == nil {
		return 0, 0, nil
	}
	if limit <= 0 {
		limit = 100
	}
	rows, err := s.pool.Query(ctx, `
		SELECT object_key
		FROM document_purge_object_gc
		WHERE next_attempt_at <= clock_timestamp()
		ORDER BY next_attempt_at ASC, object_key ASC
		LIMIT $1
	`, limit)
	if err != nil {
		return 0, 0, err
	}
	keys := make([]string, 0, limit)
	for rows.Next() {
		var key string
		if scanErr := rows.Scan(&key); scanErr != nil {
			rows.Close()
			return 0, 0, scanErr
		}
		keys = append(keys, key)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, 0, err
	}
	var freedTotal int64
	var failed int
	for _, key := range keys {
		freed, busy, reclaimErr := s.reclaimOnePurgedObject(ctx, key, false)
		if busy || reclaimErr != nil {
			failed++
			continue
		}
		freedTotal += freed
	}
	return freedTotal, failed, nil
}

func purgeGCBackoff(attempts int) time.Duration {
	shift := attempts
	if shift < 0 {
		shift = 0
	}
	if shift > 8 {
		shift = 8
	}
	d := 5 * time.Second * time.Duration(1<<shift)
	if d > documentPurgeObjectGCMaxBackoff {
		return documentPurgeObjectGCMaxBackoff
	}
	return d
}

// reclaimOnePurgedObject acquires the object-key advisory lock, verifies zero
// DB references across every artifact table, physically deletes the object
// while still holding the lock, and removes the GC queue row before commit.
// When tryLock is true (background worker), lock contention returns busy=true
// so River snoozes without blocking worker slots.
func (s *Service) reclaimOnePurgedObject(ctx context.Context, objectKey string, tryLock bool) (int64, bool, error) {
	if s == nil || s.pool == nil || s.objects == nil || objectKey == "" {
		return 0, false, nil
	}
	if s.testHooks.beforePurgeGCLock != nil {
		s.testHooks.beforePurgeGCLock(objectKey)
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return 0, false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if tryLock {
		locked, lockErr := tryLockArtifactObjectTx(ctx, tx, objectKey)
		if lockErr != nil {
			return 0, false, lockErr
		}
		if !locked {
			return 0, true, nil
		}
	} else {
		if err := lockArtifactObjectTx(ctx, tx, objectKey); err != nil {
			return 0, false, err
		}
	}

	// Also avoid colliding with an active latest-projection writer on the same key.
	var latestLocked bool
	if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended('document-latest-object:' || $1, 0))`, objectKey).Scan(&latestLocked); err != nil {
		return 0, false, err
	}
	if !latestLocked {
		return 0, true, nil
	}

	var attempts int
	err = tx.QueryRow(ctx, `
		SELECT attempts
		FROM document_purge_object_gc
		WHERE object_key=$1
		FOR UPDATE
	`, objectKey).Scan(&attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		if commitErr := tx.Commit(ctx); commitErr != nil {
			return 0, false, commitErr
		}
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}

	referenced, err := objectStillReferencedInTx(ctx, tx, objectKey)
	if err != nil {
		return 0, false, err
	}
	if referenced {
		if _, err := tx.Exec(ctx, `DELETE FROM document_purge_object_gc WHERE object_key=$1`, objectKey); err != nil {
			return 0, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return 0, false, err
		}
		return 0, false, nil
	}

	if s.testHooks.beforePurgeGCDelete != nil {
		s.testHooks.beforePurgeGCDelete(objectKey)
	}

	var freedBytes int64
	head, headErr := s.objects.Head(ctx, objectKey)
	switch {
	case headErr == nil:
		if head.Size > 0 {
			freedBytes = head.Size
		}
		if delErr := artifactstore.DeleteDetached(ctx, s.objects, objectKey); delErr != nil {
			nextAttempts := attempts + 1
			_, _ = tx.Exec(ctx, `
				UPDATE document_purge_object_gc
				SET attempts=$2,
				    last_error=$3,
				    next_attempt_at=clock_timestamp() + ($4::bigint * interval '1 microsecond')
				WHERE object_key=$1
			`, objectKey, nextAttempts, delErr.Error(), purgeGCBackoff(nextAttempts).Microseconds())
			_ = tx.Commit(ctx)
			return 0, false, delErr
		}
	case errors.Is(headErr, os.ErrNotExist):
		freedBytes = 0
	default:
		nextAttempts := attempts + 1
		_, _ = tx.Exec(ctx, `
			UPDATE document_purge_object_gc
			SET attempts=$2,
			    last_error=$3,
			    next_attempt_at=clock_timestamp() + ($4::bigint * interval '1 microsecond')
			WHERE object_key=$1
		`, objectKey, nextAttempts, headErr.Error(), purgeGCBackoff(nextAttempts).Microseconds())
		_ = tx.Commit(ctx)
		return 0, false, headErr
	}

	if _, err := tx.Exec(ctx, `DELETE FROM document_purge_object_gc WHERE object_key=$1`, objectKey); err != nil {
		return 0, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, false, err
	}
	return freedBytes, false, nil
}
