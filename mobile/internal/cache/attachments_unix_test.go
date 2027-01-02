//go:build unix

package cache

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestAttachmentFilesHardlinkAndDirectoryCollisionSecurity(t *testing.T) {
	t.Run("HARDLINK_PARTIAL", func(t *testing.T) {
		base := t.TempDir()
		victim := filepath.Join(t.TempDir(), "victim")
		const secret = "TOP_SECRET_DATA"
		if err := os.WriteFile(victim, []byte(secret), 0o600); err != nil {
			t.Fatal(err)
		}
		body := []byte("0123456789abcdef0123456789")
		a := api.MessageAttachment{
			DocumentVersionID: "hl_partial",
			Available:         true,
			SizeBytes:         int64(len(body)),
			SHA256:            fmt.Sprintf("%x", sha256.Sum256(body)),
		}
		f, err := OpenAttachmentFiles(base, "owner", a)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		partPath := filepath.Join(base, f.RelativePath()+".part")
		if err := os.Link(victim, partPath); err != nil {
			t.Fatal(err)
		}
		part, offset, err := f.Partial()
		if err != nil || offset != 0 {
			t.Fatalf("hardlinked .part was not rejected and replaced cleanly: offset=%d err=%v", offset, err)
		}
		if _, err := part.Write(body); err != nil {
			part.Close()
			t.Fatal(err)
		}
		if err := part.Close(); err != nil {
			t.Fatal(err)
		}
		gotVictim, err := os.ReadFile(victim)
		if err != nil || string(gotVictim) != secret {
			t.Fatalf("hardlinked .part corrupted victim file: got=%q err=%v", string(gotVictim), err)
		}
		if err := f.VerifyPartial(t.Context()); err != nil {
			t.Fatalf("VerifyPartial failed on fresh replacement file: %v", err)
		}
	})

	t.Run("HARDLINK_CACHED", func(t *testing.T) {
		base := t.TempDir()
		victim := filepath.Join(t.TempDir(), "victim")
		const secret = "TOP_SECRET_DATA"
		if err := os.WriteFile(victim, []byte(secret), 0o600); err != nil {
			t.Fatal(err)
		}
		a := api.MessageAttachment{
			DocumentVersionID: "hl_cached",
			Available:         true,
			SizeBytes:         int64(len(secret)),
			SHA256:            fmt.Sprintf("%x", sha256.Sum256([]byte(secret))),
		}
		f, err := OpenAttachmentFiles(base, "owner", a)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		dst := filepath.Join(base, f.RelativePath())
		if err := os.Link(victim, dst); err != nil {
			t.Fatal(err)
		}
		hit, err := f.Cached(t.Context())
		if hit || err != nil {
			t.Fatalf("hardlinked final file returned hit=%t err=%v, want hit=false err=nil", hit, err)
		}
		if _, statErr := os.Lstat(dst); !os.IsNotExist(statErr) {
			t.Fatalf("hardlinked final cache entry was not removed: %v", statErr)
		}
		gotVictim, err := os.ReadFile(victim)
		if err != nil || string(gotVictim) != secret {
			t.Fatalf("victim file altered after hardlink eviction: got=%q err=%v", string(gotVictim), err)
		}
	})

	t.Run("NON_EMPTY_DIR_CACHED_AND_PARTIAL", func(t *testing.T) {
		base := t.TempDir()
		body := []byte("clean-download")
		a := api.MessageAttachment{
			DocumentVersionID: "dir_collision",
			Available:         true,
			SizeBytes:         int64(len(body)),
			SHA256:            fmt.Sprintf("%x", sha256.Sum256(body)),
		}
		f, err := OpenAttachmentFiles(base, "owner", a)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		dst := filepath.Join(base, f.RelativePath())
		for _, dir := range []string{dst, dst + ".part"} {
			if err := os.MkdirAll(filepath.Join(dir, "nested"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "nested", "blocker"), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if hit, err := f.Cached(t.Context()); hit || err != nil {
			t.Fatalf("NON_EMPTY_DIR_CACHED failed: hit=%t err=%v", hit, err)
		}
		// Recreate non-empty directory at .part to exercise Partial() collision removal directly.
		if err := os.MkdirAll(filepath.Join(dst+".part", "nested"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dst+".part", "nested", "blocker"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		part, offset, err := f.Partial()
		if err != nil || offset != 0 {
			t.Fatalf("NON_EMPTY_DIR_PARTIAL failed: offset=%d err=%v", offset, err)
		}
		if _, err := part.Write(body); err != nil {
			part.Close()
			t.Fatal(err)
		}
		if err := part.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.VerifyPartial(t.Context()); err != nil {
			t.Fatalf("VerifyPartial failed: %v", err)
		}
		if err := f.Publish(); err != nil {
			t.Fatalf("Publish failed after dir collision cleanup: %v", err)
		}
		if hit, err := f.Cached(t.Context()); !hit || err != nil {
			t.Fatalf("expected cache hit after recovery, got hit=%t err=%v", hit, err)
		}
	})

	t.Run("PARENT_DIR_PERMS_TIGHTENED", func(t *testing.T) {
		base := filepath.Join(t.TempDir(), "cache-root")
		media := filepath.Join(base, "media")
		if err := os.MkdirAll(media, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(base, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(media, 0o755); err != nil {
			t.Fatal(err)
		}
		a := api.MessageAttachment{
			DocumentVersionID: "perm_check",
			Available:         true,
			SizeBytes:         4,
			SHA256:            fmt.Sprintf("%x", sha256.Sum256([]byte("data"))),
		}
		f, err := OpenAttachmentFiles(base, "owner", a)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		leaf := filepath.Dir(filepath.Join(base, f.RelativePath()))
		for _, dir := range []string{base, media, leaf} {
			info, err := os.Lstat(dir)
			if err != nil {
				t.Fatalf("Lstat %s: %v", dir, err)
			}
			if info.Mode().Perm() != 0o700 {
				t.Fatalf("dir %s perm = %#o, want 0700", dir, info.Mode().Perm())
			}
		}
		linkedBase := filepath.Join(t.TempDir(), "linked-base")
		if err := os.Symlink(base, linkedBase); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenAttachmentFiles(linkedBase, "owner", a); err == nil {
			t.Fatal("OpenAttachmentFiles accepted a symlinked base directory")
		}
	})
}
