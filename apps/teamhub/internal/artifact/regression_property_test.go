package artifact

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func genValidObjectKey(t *rapid.T, label string) string {
	raw := rapid.SliceOfN(rapid.Byte(), 16, 16).Draw(t, label)
	return "object_" + hex.EncodeToString(raw)
}

type captureDeleteStore struct {
	ObjectStore
	ctxErrAtCall error
	hasDeadline  bool
	gotKey       string
	err          error
}

func (c *captureDeleteStore) Delete(ctx context.Context, key string) error {
	c.ctxErrAtCall = ctx.Err()
	_, c.hasDeadline = ctx.Deadline()
	c.gotKey = key
	return c.err
}

// Regression commits: 2c5213235
func TestPropertyLocalStoreGlobSafeDeleteAndCancellation(t *testing.T) {
	t.Parallel()

	baseDir := t.TempDir()
	var counter atomic.Int64

	rapid.Check(t, func(t *rapid.T) {
		iterBase := filepath.Join(baseDir, fmt.Sprintf("i%d", counter.Add(1)))
		if err := os.MkdirAll(iterBase, 0o750); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.RemoveAll(iterBase) }()

		// Pick a glob-metacharacter root name paired with a sibling name that filepath.Glob would match.
		pair := rapid.SampledFrom([][2]string{
			{"store[1]", "store1"},
			{"store[a-z]", "storek"},
			{"store*", "storeXYZ"},
			{"store?", "store9"},
			{"s[0-9]*?", "s5ab"},
			{"dir[1][2]", "dir12"},
		}).Draw(t, "globPair")

		metacharRoot := filepath.Join(iterBase, pair[0])
		siblingRoot := filepath.Join(iterBase, pair[1])
		if err := os.MkdirAll(siblingRoot, 0o750); err != nil {
			t.Fatal(err)
		}
		store, err := NewLocalStore(metacharRoot, 4096)
		if err != nil {
			t.Fatalf("NewLocalStore(%q): %v", metacharRoot, err)
		}

		targetKey := genValidObjectKey(t, "targetKey")
		otherKey := genValidObjectKey(t, "otherKey")
		for otherKey == targetKey {
			otherKey = genValidObjectKey(t, "otherKeyRetry")
		}

		// Create matching staging files in root, an unrelated key staging file in root,
		// and a matching staging file in the sibling directory.
		stagingCount := rapid.IntRange(1, 3).Draw(t, "stagingCount")
		targetStaging := make([]string, 0, stagingCount)
		for i := range stagingCount {
			suffix := rapid.StringMatching(`[a-z0-9]{2,8}`).Draw(t, fmt.Sprintf("suf_%d", i))
			p := filepath.Join(metacharRoot, ".stable-upload-"+targetKey+"-"+suffix)
			if err := os.WriteFile(p, []byte("staging"), 0o600); err != nil {
				t.Fatal(err)
			}
			targetStaging = append(targetStaging, p)
		}
		otherStaging := filepath.Join(metacharRoot, ".stable-upload-"+otherKey+"-keep")
		if err := os.WriteFile(otherStaging, []byte("keep-other"), 0o600); err != nil {
			t.Fatal(err)
		}
		siblingStaging := filepath.Join(siblingRoot, ".stable-upload-"+targetKey+"-sibling")
		if err := os.WriteFile(siblingStaging, []byte("keep-sibling"), 0o600); err != nil {
			t.Fatal(err)
		}

		if err := store.Delete(context.Background(), targetKey); err != nil {
			t.Fatalf("Delete(%q) in %q failed: %v", targetKey, metacharRoot, err)
		}
		for _, p := range targetStaging {
			if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("staging file %q survived Delete: %v", p, err)
			}
		}
		if _, err := os.Stat(otherStaging); err != nil {
			t.Fatalf("unrelated staging file touched: %v", err)
		}
		if _, err := os.Stat(siblingStaging); err != nil {
			t.Fatalf("sibling directory file %q touched by glob-metachar root Delete: %v", siblingStaging, err)
		}

		// Directory at a valid object key must be rejected by Delete, Open, Head, and PutIfAbsent.
		dirKey := genValidObjectKey(t, "dirKey")
		if err := os.Mkdir(filepath.Join(metacharRoot, dirKey), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := store.Delete(context.Background(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("Delete(dir) err = %v, want ErrInvalidObjectKey", err)
		}
		if f, err := store.Open(context.Background(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("Open(dir) err = %v, want ErrInvalidObjectKey", err)
		}
		if _, err := store.Head(context.Background(), dirKey); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("Head(dir) err = %v, want ErrInvalidObjectKey", err)
		}
		if _, _, err := store.PutIfAbsent(context.Background(), dirKey, bytes.NewReader([]byte("x")), 1, sha256.Sum256([]byte("x"))); !errors.Is(err, ErrInvalidObjectKey) {
			t.Fatalf("PutIfAbsent(dir) err = %v, want ErrInvalidObjectKey", err)
		}

		// Pre-canceled Put and PutIfAbsent return context.Canceled without creating new entries.
		canceled, cancel := context.WithCancel(context.Background())
		cancel()
		payload := rapid.SliceOfN(rapid.Byte(), 0, 64).Draw(t, "cancelPayload")
		if _, err := store.Put(canceled, bytes.NewReader(payload)); !errors.Is(err, context.Canceled) {
			t.Fatalf("Put(canceled) err = %v, want context.Canceled", err)
		}
		freshKey := genValidObjectKey(t, "freshKey")
		if _, _, err := store.PutIfAbsent(canceled, freshKey, bytes.NewReader(payload), int64(len(payload)), sha256.Sum256(payload)); !errors.Is(err, context.Canceled) {
			t.Fatalf("PutIfAbsent(canceled) err = %v, want context.Canceled", err)
		}
		if _, err := os.Stat(filepath.Join(metacharRoot, freshKey)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("canceled PutIfAbsent created file: %v", err)
		}

		// DeleteDetachedWithTimeout handles nil store, nil/canceled parent, and non-positive timeouts safely.
		timeout := time.Duration(rapid.IntRange(-50, 50).Draw(t, "timeoutMs")) * time.Millisecond
		if err := DeleteDetachedWithTimeout(context.Background(), nil, targetKey, timeout); err == nil {
			t.Fatal("DeleteDetachedWithTimeout accepted nil store")
		}
		capture := &captureDeleteStore{}
		var parent context.Context
		if rapid.Bool().Draw(t, "useCanceledParent") {
			parent = canceled
		}
		if err := DeleteDetachedWithTimeout(parent, capture, targetKey, timeout); err != nil {
			t.Fatalf("DeleteDetachedWithTimeout unexpected err: %v", err)
		}
		if capture.ctxErrAtCall != nil || !capture.hasDeadline || capture.gotKey != targetKey {
			t.Fatalf("DeleteDetachedWithTimeout passed bad ctx/key: ctxErr=%v hasDeadline=%v key=%q",
				capture.ctxErrAtCall, capture.hasDeadline, capture.gotKey)
		}
	})
}

// Regression commits: 2babefed1
func TestPropertyLocalStoreMaxBytesAndRegularFileGuards(t *testing.T) {
	t.Parallel()

	baseDir := t.TempDir()
	outsideDir := t.TempDir()
	secretPath := filepath.Join(outsideDir, "secret.txt")
	secretData := []byte("outside-secret-bytes")
	if err := os.WriteFile(secretPath, secretData, 0o600); err != nil {
		t.Fatal(err)
	}
	var counter atomic.Int64

	rapid.Check(t, func(t *rapid.T) {
		iterRoot := filepath.Join(baseDir, fmt.Sprintf("r%d", counter.Add(1)))
		defer func() { _ = os.RemoveAll(iterRoot) }()

		// 1. NewLocalStore rejects maxBytes <= 0 and math.MaxInt64, and empty root.
		badMax := rapid.OneOf(
			rapid.Int64Range(math.MinInt64, 0),
			rapid.Just(int64(math.MaxInt64)),
		).Draw(t, "badMax")
		if _, err := NewLocalStore(iterRoot, badMax); err == nil {
			t.Fatalf("NewLocalStore accepted invalid maxBytes=%d", badMax)
		}
		if _, err := NewLocalStore("", 1024); err == nil {
			t.Fatal("NewLocalStore accepted empty root")
		}

		maxBytes := rapid.Int64Range(int64(len(secretData)), 512).Draw(t, "maxBytes")
		store, err := NewLocalStore(iterRoot, maxBytes)
		if err != nil {
			t.Fatalf("NewLocalStore(max=%d): %v", maxBytes, err)
		}

		// 2. Put and PutIfAbsent reject nil readers without leaving temp files.
		if _, err := store.Put(context.Background(), nil); err == nil {
			t.Fatal("Put accepted nil reader")
		}
		stableKey := genValidObjectKey(t, "stableKey")
		if _, _, err := store.PutIfAbsent(context.Background(), stableKey, nil, 0, sha256.Sum256(nil)); err == nil {
			t.Fatal("PutIfAbsent accepted nil reader")
		}

		// 3. Invalid keys are always rejected with ErrInvalidObjectKey.
		badKey := rapid.OneOf(
			rapid.SampledFrom([]string{
				"", ".", "..", "../escape", "sub/object_" + strings.Repeat("a", 32),
				"object_" + strings.Repeat("A", 32),
				"object_" + strings.Repeat("a", 31),
				"object_" + strings.Repeat("a", 33),
				"object_" + strings.Repeat("g", 32),
			}),
			rapid.StringMatching(`[a-z0-9/_.-]{0,20}`),
		).Draw(t, "badKey")
		if !objectKeyPattern.MatchString(badKey) {
			if _, err := store.Open(context.Background(), badKey); !errors.Is(err, ErrInvalidObjectKey) {
				t.Fatalf("Open(%q) err = %v, want ErrInvalidObjectKey", badKey, err)
			}
			if err := store.Delete(context.Background(), badKey); !errors.Is(err, ErrInvalidObjectKey) {
				t.Fatalf("Delete(%q) err = %v, want ErrInvalidObjectKey", badKey, err)
			}
		}

		// 4. Symlinks at valid object keys are refused with ErrInvalidObjectKey.
		symKey := genValidObjectKey(t, "symKey")
		if err := os.Symlink(secretPath, filepath.Join(iterRoot, symKey)); err == nil {
			if f, err := store.Open(context.Background(), symKey); !errors.Is(err, ErrInvalidObjectKey) {
				if f != nil {
					_ = f.Close()
				}
				t.Fatalf("Open(symlink) err = %v, want ErrInvalidObjectKey", err)
			}
			if f, err := store.OpenRange(context.Background(), symKey, 0, 4); !errors.Is(err, ErrInvalidObjectKey) {
				if f != nil {
					_ = f.Close()
				}
				t.Fatalf("OpenRange(symlink) err = %v, want ErrInvalidObjectKey", err)
			}
			if _, err := store.Head(context.Background(), symKey); !errors.Is(err, ErrInvalidObjectKey) {
				t.Fatalf("Head(symlink) err = %v, want ErrInvalidObjectKey", err)
			}
			if _, _, err := store.PutIfAbsent(context.Background(), symKey, bytes.NewReader(secretData), int64(len(secretData)), sha256.Sum256(secretData)); !errors.Is(err, ErrInvalidObjectKey) {
				t.Fatalf("PutIfAbsent(symlink) err = %v, want ErrInvalidObjectKey", err)
			}
		}

		// 5. Payload round-trip when <= maxBytes, ErrTooLarge when > maxBytes.
		payloadLen := rapid.IntRange(0, int(maxBytes)+32).Draw(t, "payloadLen")
		payload := rapid.SliceOfN(rapid.Byte(), payloadLen, payloadLen).Draw(t, "payload")
		obj, putErr := store.Put(context.Background(), bytes.NewReader(payload))
		if int64(len(payload)) > maxBytes {
			if !errors.Is(putErr, ErrTooLarge) {
				t.Fatalf("Put(len=%d max=%d) err = %v, want ErrTooLarge", len(payload), maxBytes, putErr)
			}
		} else {
			if putErr != nil {
				t.Fatalf("Put(len=%d max=%d) failed: %v", len(payload), maxBytes, putErr)
			}
			if obj.Size != int64(len(payload)) || obj.SHA256 != sha256.Sum256(payload) {
				t.Fatalf("Put metadata mismatch: %+v", obj)
			}
			rc, openErr := store.Open(context.Background(), obj.Key)
			if openErr != nil {
				t.Fatalf("Open(%q): %v", obj.Key, openErr)
			}
			got, readErr := io.ReadAll(rc)
			closeErr := rc.Close()
			if readErr != nil || closeErr != nil || !bytes.Equal(got, payload) {
				t.Fatalf("round-trip mismatch: readErr=%v closeErr=%v", readErr, closeErr)
			}
		}

		// 6. AvailableBytes succeeds without overflow and stays in [0, math.MaxInt64].
		avail, availErr := store.AvailableBytes()
		if availErr != nil || avail < 0 {
			t.Fatalf("AvailableBytes() = (%d, %v), want >= 0 and nil error", avail, availErr)
		}
	})
}
