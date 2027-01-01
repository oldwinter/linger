package cache

import (
	"crypto/sha256"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestAttachmentFilesScopeAndReset(t *testing.T) {
	base := t.TempDir()
	a := api.MessageAttachment{DocumentVersionID: "v1", Available: true, SizeBytes: 3, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("one")))}
	open := func(scope string, meta api.MessageAttachment) *AttachmentFiles {
		t.Helper()
		f, err := OpenAttachmentFiles(base, scope, meta)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(f.Close)
		if !filepath.IsLocal(f.RelativePath()) {
			t.Fatal("cache path escaped")
		}
		return f
	}
	first := open("../owner", a)
	second := open("second", a)
	if first.RelativePath() == second.RelativePath() {
		t.Fatal("scopes share paths")
	}
	for _, change := range []func(*api.MessageAttachment){
		func(a *api.MessageAttachment) { a.SizeBytes++ },
		func(a *api.MessageAttachment) { a.SHA256 = fmt.Sprintf("%x", sha256.Sum256(nil)) },
		func(a *api.MessageAttachment) { a.DocumentVersionID = "v2" },
	} {
		b := a
		change(&b)
		if open("../owner", b).RelativePath() == first.RelativePath() {
			t.Fatal("partial identity collision")
		}
	}
	part, n, err := first.Partial()
	if err != nil || n != 0 {
		t.Fatalf("offset=%d err=%v", n, err)
	}
	defer part.Close()
	if err := PurgeAttachments(base, "../owner"); err != nil {
		t.Fatal(err)
	}
	rebound := open("../owner", a)
	if _, err := part.WriteString("one"); err != nil {
		t.Fatal(err)
	}
	if first.Publish() == nil {
		t.Fatal("detached writer published into a replacement directory")
	}
	if hit, err := rebound.Cached(t.Context()); hit || err != nil {
		t.Fatalf("rebound hit=%t err=%v", hit, err)
	}
	if _, err := os.Stat(filepath.Dir(filepath.Join(base, second.RelativePath()))); err != nil {
		t.Fatal("purged a different owner")
	}
}

func TestAttachmentFilesRejectSymlinks(t *testing.T) {
	base := t.TempDir()
	other := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(other, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	a := api.MessageAttachment{DocumentVersionID: "v", Available: true, SizeBytes: 7, SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte("private")))}
	f, err := OpenAttachmentFiles(base, "owner", a)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	dst := filepath.Join(base, f.RelativePath())
	if err := os.Symlink(other, dst); err != nil {
		t.Fatal(err)
	}
	if hit, err := f.Cached(t.Context()); hit || err != nil {
		t.Fatalf("symlink hit=%t err=%v", hit, err)
	}
	if err := os.Symlink(other, dst+".part"); err != nil {
		t.Fatal(err)
	}
	file, n, err := f.Partial()
	if err != nil || n != 0 {
		t.Fatalf("prefix=%d err=%v", n, err)
	}
	if _, err := file.WriteString("test"); err != nil {
		t.Fatal(err)
	}
	file.Close()
	if b, err := os.ReadFile(other); err != nil || string(b) != "private" {
		t.Fatal("wrote through symlink")
	}
	badBase := t.TempDir()
	if err := os.Symlink(filepath.Dir(other), filepath.Join(badBase, "media")); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenAttachmentFiles(badBase, "owner", a); err == nil {
		t.Fatal("accepted linked cache directory")
	}
}
