package artifact

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"testing"
	"time"
)

func TestLocalStoreWritesImmutableOpaqueObjects(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}

	content := []byte("artifact content")
	object, err := store.Put(context.Background(), bytes.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	if object.Key == "" || filepath.Base(object.Key) != object.Key {
		t.Fatalf("object key must be opaque and flat: %q", object.Key)
	}
	if object.Size != int64(len(content)) || object.SHA256 != sha256.Sum256(content) {
		t.Fatalf("unexpected object metadata: %+v", object)
	}

	reader, err := store.Open(t.Context(), object.Key)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	got, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("read=%q err=%v", got, err)
	}
	rangeReader, err := store.OpenRange(t.Context(), object.Key, 2, 8)
	if err != nil {
		t.Fatal(err)
	}
	rangeContent, rangeErr := io.ReadAll(rangeReader)
	closeRangeErr := rangeReader.Close()
	if rangeErr != nil || closeRangeErr != nil || !bytes.Equal(rangeContent, content[2:10]) {
		t.Fatalf("range=%q readErr=%v closeErr=%v", rangeContent, rangeErr, closeRangeErr)
	}
	if err := store.Delete(t.Context(), object.Key); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(t.Context(), object.Key); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("open deleted object err=%v", err)
	}
}

// Compensating cleanup deletes an object the database no longer references while
// a download may still be reading it, so the delete must not wait for readers.
func TestLocalStoreDeletesAnObjectWhileAReaderIsOpen(t *testing.T) {
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	content := []byte("artifact content")
	object, err := store.Put(t.Context(), bytes.NewReader(content))
	if err != nil {
		t.Fatal(err)
	}
	reader, err := store.Open(t.Context(), object.Key)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()

	if err := store.Delete(t.Context(), object.Key); err != nil {
		t.Fatalf("delete while a reader is open: %v", err)
	}
	if _, err := store.Open(t.Context(), object.Key); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("open deleted object err=%v, want not exist", err)
	}
	// A reader that was already open keeps the bytes it started to read.
	got, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("read after delete=%q err=%v", got, err)
	}
}

func TestLocalStoreRejectsOversizeAndUnsafeKeys(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 4)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Put(context.Background(), bytes.NewReader([]byte("12345"))); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("oversize err=%v", err)
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("oversize upload left files: %v", entries)
	}
	for _, key := range []string{"../secret", "nested/object", ".hidden", "", "not-an-object"} {
		if _, err := store.Open(t.Context(), key); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("Open(%q) err=%v", key, err)
		}
		if err := store.Delete(t.Context(), key); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("Delete(%q) err=%v", key, err)
		}
	}
	if _, err := store.OpenRange(t.Context(), "object_0123456789abcdef0123456789abcdef", -1, 1); !errors.Is(err, ErrInvalidRange) {
		t.Fatalf("invalid range err=%v", err)
	}
}

func TestLocalStoreReportsFilesystemAvailableBytes(t *testing.T) {
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	available, err := store.AvailableBytes()
	if err != nil {
		t.Fatal(err)
	}
	if available <= 0 {
		t.Fatalf("available bytes=%d, want positive filesystem capacity", available)
	}
}

func TestLocalStoreDeleteCleansStableUploadStagingForObjectKey(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	stagingPath := filepath.Join(root, ".stable-upload-"+key+"-crash")
	if err := os.WriteFile(stagingPath, []byte("interrupted upload"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := store.Delete(t.Context(), key); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stagingPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stable upload staging remains after delete: %v", err)
	}
}

func TestLocalStoreDoesNotPublishStableObjectAfterContextCancellation(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	content := []byte("lease-expired-content")
	ctx, cancel := context.WithCancel(context.Background())
	reader := &cancelOnRead{contents: content, cancel: cancel}

	if _, _, err := store.PutIfAbsent(
		ctx, key, reader, int64(len(content)), sha256.Sum256(content),
	); !errors.Is(err, context.Canceled) {
		t.Fatalf("PutIfAbsent cancellation err=%v", err)
	}
	if _, err := store.Open(t.Context(), key); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancelled stable object was published: %v", err)
	}
}

func TestLocalStoreDoesNotPublishObjectWhenFinalReadCancelsContext(t *testing.T) {
	for name, content := range map[string][]byte{
		"empty":    nil,
		"content":  []byte("cancelled upload content"),
		"at limit": bytes.Repeat([]byte("x"), 1024),
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			store, err := NewLocalStore(root, 1024)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			reader := &cancelOnRead{contents: content, cancel: cancel}
			object, err := store.Put(ctx, reader)
			if !errors.Is(err, context.Canceled) || object != (Object{}) {
				t.Fatalf("Put returned object=%+v err=%v, want no object and cancellation", object, err)
			}
			entries, err := os.ReadDir(root)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Fatalf("cancelled upload left objects or staging files: %v", entries)
			}
		})
	}
}

func TestLocalStorePutIfAbsentReplayDoesNotWriteOrSync(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	content := []byte("skill bundle content")
	first, replayed, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(content), int64(len(content)), sha256.Sum256(content))
	if err != nil || replayed {
		t.Fatalf("first PutIfAbsent replayed=%v err=%v", replayed, err)
	}

	if os.Geteuid() == 0 {
		t.Skip("root ignores directory write permissions")
	}
	if err := os.Chmod(root, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(root, 0o755) })

	replay, replayed, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(content), int64(len(content)), sha256.Sum256(content))
	if err != nil || !replayed {
		t.Fatalf("replay PutIfAbsent replayed=%v err=%v", replayed, err)
	}
	if replay != first {
		t.Fatalf("replay object=%+v, want %+v", replay, first)
	}
}

func TestLocalStorePutIfAbsentReplayRejectsCallerContentMismatch(t *testing.T) {
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	stored := []byte("stored content")
	if _, _, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(stored), int64(len(stored)), sha256.Sum256(stored)); err != nil {
		t.Fatal(err)
	}

	caller := []byte("caller content")
	if _, _, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(caller), int64(len(stored)), sha256.Sum256(stored)); !errors.Is(err, ErrContentMismatch) {
		t.Fatalf("mismatched replay err=%v, want ErrContentMismatch", err)
	}
	object, err := store.Head(t.Context(), key)
	if err != nil {
		t.Fatal(err)
	}
	if object.Size != int64(len(stored)) || object.SHA256 != sha256.Sum256(stored) {
		t.Fatalf("stored object changed: %+v", object)
	}
}

func TestLocalStorePutIfAbsentRejectsExistingObjectWithDifferentContent(t *testing.T) {
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	stored := []byte("content A")
	if _, _, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(stored), int64(len(stored)), sha256.Sum256(stored)); err != nil {
		t.Fatal(err)
	}

	other := []byte("content B")
	if _, _, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(other), int64(len(other)), sha256.Sum256(other)); !errors.Is(err, ErrObjectConflict) {
		t.Fatalf("conflicting PutIfAbsent err=%v, want ErrObjectConflict", err)
	}
	reader, err := store.Open(t.Context(), key)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	got, err := io.ReadAll(reader)
	if err != nil || !bytes.Equal(got, stored) {
		t.Fatalf("stored content=%q err=%v, want %q", got, err, stored)
	}
}

func TestLocalStorePutIfAbsentConcurrentFirstWritersPublishOnce(t *testing.T) {
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	content := []byte("concurrent skill content")
	const writers = 8
	type result struct {
		object   Object
		replayed bool
		err      error
	}
	results := make([]result, writers)
	var wg sync.WaitGroup
	for i := range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			object, replayed, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(content), int64(len(content)), sha256.Sum256(content))
			results[i] = result{object: object, replayed: replayed, err: err}
		}()
	}
	wg.Wait()

	created := 0
	for _, r := range results {
		if r.err != nil {
			t.Fatalf("concurrent PutIfAbsent err=%v", r.err)
		}
		if r.object.Key != key || r.object.Size != int64(len(content)) || r.object.SHA256 != sha256.Sum256(content) {
			t.Fatalf("concurrent PutIfAbsent object=%+v", r.object)
		}
		if !r.replayed {
			created++
		}
	}
	if created != 1 {
		t.Fatalf("created=%d, want exactly one first writer", created)
	}
	object, err := store.Head(t.Context(), key)
	if err != nil {
		t.Fatal(err)
	}
	if object.Size != int64(len(content)) || object.SHA256 != sha256.Sum256(content) {
		t.Fatalf("stored object=%+v", object)
	}
}

func TestLocalStorePutIfAbsentReplayStopsOnCancellation(t *testing.T) {
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	content := []byte("existing content")
	if _, _, err := store.PutIfAbsent(t.Context(), key, bytes.NewReader(content), int64(len(content)), sha256.Sum256(content)); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	reader := &cancelOnRead{contents: content, cancel: cancel}
	if _, _, err := store.PutIfAbsent(ctx, key, reader, int64(len(content)), sha256.Sum256(content)); !errors.Is(err, context.Canceled) {
		t.Fatalf("replay cancellation err=%v, want context.Canceled", err)
	}
}

type cancelOnRead struct {
	contents []byte
	cancel   context.CancelFunc
	read     bool
}

func (reader *cancelOnRead) Read(buffer []byte) (int, error) {
	if reader.read {
		return 0, io.EOF
	}
	reader.read = true
	read := copy(buffer, reader.contents)
	reader.cancel()
	return read, io.EOF
}

type blockingDeleteStore struct{ ObjectStore }

func (blockingDeleteStore) Delete(ctx context.Context, _ string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	<-ctx.Done()
	return ctx.Err()
}

func TestDeleteDetachedIgnoresParentCancellationAndIsBounded(t *testing.T) {
	parent, cancel := context.WithCancel(context.Background())
	cancel()
	started := time.Now()
	err := DeleteDetachedWithTimeout(parent, blockingDeleteStore{}, "object_key", 5*time.Millisecond)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("DeleteDetached error=%v, want deadline exceeded", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("detached delete exceeded bound: %s", elapsed)
	}
}

func TestDeleteDetachedIgnoresTightLiveParentDeadline(t *testing.T) {
	// Non-batch callers pass HTTP request contexts with short deadlines;
	// DeleteDetached must detach BOTH cancellation and the short request deadline
	// so rollback cleanup still completes within its own bounded timeout.
	parent, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	slow := &delayedDeleteStore{delay: 80 * time.Millisecond}
	if err := DeleteDetachedWithTimeout(parent, slow, "object_0123456789abcdef0123456789abcdef", 2*time.Second); err != nil {
		t.Fatalf("DeleteDetached truncated by short parent deadline: %v", err)
	}
	if !slow.completed {
		t.Fatal("expected delayed delete to complete past short parent deadline")
	}
}

type delayedDeleteStore struct {
	ObjectStore
	delay     time.Duration
	completed bool
}

func (s *delayedDeleteStore) Delete(ctx context.Context, _ string) error {
	timer := time.NewTimer(s.delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		s.completed = true
		return nil
	}
}

func TestValidateObjectKeyDecisionBoundStagedKeysAndErrNotFoundSentinel(t *testing.T) {
	baseObjectKeyPattern := regexp.MustCompile(`^object_[a-f0-9]{32}$`)

	legacyKey := "object_0123456789abcdef0123456789abcdef"
	if err := ValidateObjectKey(legacyKey); err != nil {
		t.Fatalf("ValidateObjectKey rejected valid legacy key: %v", err)
	}
	if IsDecisionBoundStagedSkillKey(legacyKey) {
		t.Fatalf("IsDecisionBoundStagedSkillKey unexpectedly matched legacy key %q", legacyKey)
	}

	decisionA := "decision_11111111111111111111111111111111"
	decisionB := "decision_22222222222222222222222222222222"
	for range 64 {
		stagedKey, err := NewDecisionBoundStagedSkillKey("tenant_a", decisionA)
		if err != nil {
			t.Fatal(err)
		}
		if len(stagedKey) != 39 || !baseObjectKeyPattern.MatchString(stagedKey) {
			t.Fatalf("staged key %q (len=%d) failed unmodified BASE pattern %s", stagedKey, len(stagedKey), baseObjectKeyPattern.String())
		}
		if err := ValidateObjectKey(stagedKey); err != nil {
			t.Fatalf("ValidateObjectKey rejected valid staged key %q: %v", stagedKey, err)
		}
		if !IsDecisionBoundStagedSkillKey(stagedKey) {
			t.Fatalf("IsDecisionBoundStagedSkillKey(%q) = false, want true", stagedKey)
		}
		if err := ValidateDecisionBoundStagedSkillKey("tenant_a", decisionA, stagedKey); err != nil {
			t.Fatalf("ValidateDecisionBoundStagedSkillKey rejected matching tenant+decision key: %v", err)
		}
		if err := ValidateDecisionBoundStagedSkillKey("tenant_b", decisionA, stagedKey); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("ValidateDecisionBoundStagedSkillKey accepted foreign tenant: %v", err)
		}
		if err := ValidateDecisionBoundStagedSkillKey("tenant_a", decisionB, stagedKey); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("ValidateDecisionBoundStagedSkillKey accepted mismatched same-tenant decision: %v", err)
		}
		flippedLast := stagedKey[:len(stagedKey)-1] + "0"
		if flippedLast == stagedKey {
			flippedLast = stagedKey[:len(stagedKey)-1] + "1"
		}
		if err := ValidateDecisionBoundStagedSkillKey("tenant_a", decisionA, flippedLast); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("ValidateDecisionBoundStagedSkillKey accepted tampered tag: %v", err)
		}
	}
	if err := ValidateDecisionBoundStagedSkillKey("tenant_a", decisionA, legacyKey); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("ValidateDecisionBoundStagedSkillKey accepted untagged legacy key: %v", err)
	}
	if _, err := NewDecisionBoundStagedSkillKey("", decisionA); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("NewDecisionBoundStagedSkillKey accepted empty tenant: %v", err)
	}
	if _, err := NewDecisionBoundStagedSkillKey("tenant_a", ""); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("NewDecisionBoundStagedSkillKey accepted empty decision: %v", err)
	}
	if _, err := NewDecisionBoundStagedSkillKey("tenant\x00a", decisionA); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("NewDecisionBoundStagedSkillKey accepted null byte tenant: %v", err)
	}
	for _, bad := range []string{
		"",
		"../object_0123456789abcdef0123456789abcdef",
		"tenant/skill/blob",
		"OBJECT_0123456789abcdef0123456789abcdef",
		"object_short",
		"object_skillstage_0123456789abcdef_0123456789abcdef0123456789abcdef_0123456789abcdef0123456789abcdef",
	} {
		if err := ValidateObjectKey(bad); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("ValidateObjectKey(%q) = %v, want ErrInvalidObjectKey", bad, err)
		}
	}
	store, err := NewLocalStore(t.TempDir(), 1024)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(t.Context(), legacyKey); !errors.Is(err, ErrNotFound) || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Open(missing) = %v, want ErrNotFound / os.ErrNotExist", err)
	}
}

func TestLocalStoreRejectsMaxInt64LimitAndNilReader(t *testing.T) {
	root := t.TempDir()
	if _, err := NewLocalStore(root, math.MaxInt64); err == nil {
		t.Fatal("NewLocalStore accepted math.MaxInt64 limit")
	}
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Put(t.Context(), nil); err == nil {
		t.Fatal("Put accepted nil source reader")
	}
	key := "object_0123456789abcdef0123456789abcdef"
	if _, _, err := store.PutIfAbsent(t.Context(), key, nil, 0, sha256.Sum256(nil)); err == nil {
		t.Fatal("PutIfAbsent accepted nil source reader")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("failed nil-reader calls left temp files: %v", entries)
	}
}

func TestLocalStoreRejectsDirectoryAtObjectPathAndHonorsCanceledHead(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 1024)
	if err != nil {
		t.Fatal(err)
	}
	dirKey := "object_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if err := os.Mkdir(filepath.Join(root, dirKey), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Open(t.Context(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("Open(dir) err=%v, want ErrInvalidObjectKey", err)
	}
	if _, err := store.Head(t.Context(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("Head(dir) err=%v, want ErrInvalidObjectKey", err)
	}
	if _, _, err := store.PutIfAbsent(t.Context(), dirKey, bytes.NewReader([]byte("x")), 1, sha256.Sum256([]byte("x"))); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("PutIfAbsent(dir) err=%v, want ErrInvalidObjectKey", err)
	}

	obj, err := store.Put(t.Context(), bytes.NewReader([]byte("payload")))
	if err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := store.Head(canceled, obj.Key); !errors.Is(err, context.Canceled) {
		t.Fatalf("Head(canceled) err=%v, want context.Canceled", err)
	}
	if err := store.Delete(t.Context(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("Delete(dir) err=%v, want ErrInvalidObjectKey", err)
	}
}

func TestLocalStoreDeleteHandlesGlobMetacharactersInRootWithoutTouchingSiblings(t *testing.T) {
	base := t.TempDir()
	// "store[1]" as a glob pattern would match sibling directory "store1".
	siblingDir := filepath.Join(base, "store1")
	metacharDir := filepath.Join(base, "store[1]")
	if err := os.MkdirAll(siblingDir, 0o750); err != nil {
		t.Fatal(err)
	}
	store, err := NewLocalStore(metacharDir, 1024)
	if err != nil {
		t.Fatal(err)
	}
	key := "object_0123456789abcdef0123456789abcdef"
	siblingFile := filepath.Join(siblingDir, ".stable-upload-"+key+"-keep")
	targetStaging := filepath.Join(metacharDir, ".stable-upload-"+key+"-clean")
	if err := os.WriteFile(siblingFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(targetStaging, []byte("clean"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(t.Context(), key); err != nil {
		t.Fatalf("Delete with glob metacharacters in root failed: %v", err)
	}
	if _, err := os.Stat(targetStaging); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("staging file inside store root was not removed: %v", err)
	}
	if _, err := os.Stat(siblingFile); err != nil {
		t.Fatalf("sibling directory file was unexpectedly touched: %v", err)
	}

	// Pre-canceled Put / PutIfAbsent must fail immediately without touching disk.
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := store.Put(canceled, bytes.NewReader([]byte("x"))); !errors.Is(err, context.Canceled) {
		t.Fatalf("Put(canceled) err=%v, want context.Canceled", err)
	}
	if _, _, err := store.PutIfAbsent(canceled, key, bytes.NewReader([]byte("x")), 1, sha256.Sum256([]byte("x"))); !errors.Is(err, context.Canceled) {
		t.Fatalf("PutIfAbsent(canceled) err=%v, want context.Canceled", err)
	}
	if err := DeleteDetachedWithTimeout(t.Context(), nil, key, 0); err == nil {
		t.Fatal("DeleteDetachedWithTimeout accepted nil store")
	}
}

func TestLocalStoreExistsUsesMetadataWithoutReadingObjectBytes(t *testing.T) {
	root := t.TempDir()
	store, err := NewLocalStore(root, 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	var checker ExistenceObjectStore = store

	// Missing object returns (false, nil).
	missingKey := "object_0123456789abcdef0123456789abcdef"
	exists, err := checker.Exists(t.Context(), missingKey)
	if err != nil || exists {
		t.Fatalf("Exists(missing) = (%v, %v), want (false, nil)", exists, err)
	}

	// Invalid key returns ErrInvalidObjectKey.
	if _, err := checker.Exists(t.Context(), "../escape"); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("Exists(invalid) err = %v, want ErrInvalidObjectKey", err)
	}

	// Directory at object path returns ErrInvalidObjectKey.
	dirKey := "object_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	if err := os.Mkdir(filepath.Join(root, dirKey), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := checker.Exists(t.Context(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
		t.Fatalf("Exists(dir) err = %v, want ErrInvalidObjectKey", err)
	}

	// Regular object returns (true, nil); chmod 0000 proves Exists never opens
	// or reads file body bytes (unlike Head which must read and SHA-256 hash).
	payload := bytes.Repeat([]byte("A"), 256<<10)
	obj, err := store.Put(t.Context(), bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	objPath := filepath.Join(root, obj.Key)
	if os.Geteuid() != 0 {
		if err := os.Chmod(objPath, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(objPath, 0o600) })
		if _, headErr := store.Head(t.Context(), obj.Key); headErr == nil {
			t.Fatal("Head succeeded on chmod 0000 object; expected open permission error")
		}
	}
	exists, err = checker.Exists(t.Context(), obj.Key)
	if err != nil || !exists {
		t.Fatalf("Exists(present regular file) = (%v, %v), want (true, nil)", exists, err)
	}

	// Symlink at object path is rejected without following.
	symKey := "object_cccccccccccccccccccccccccccccccc"
	if err := os.Symlink(objPath, filepath.Join(root, symKey)); err == nil {
		if _, err := checker.Exists(t.Context(), symKey); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("Exists(symlink) err = %v, want ErrInvalidObjectKey", err)
		}
	}

	// Canceled context propagates error verbatim.
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := checker.Exists(canceled, obj.Key); !errors.Is(err, context.Canceled) {
		t.Fatalf("Exists(canceled) err = %v, want context.Canceled", err)
	}
}
