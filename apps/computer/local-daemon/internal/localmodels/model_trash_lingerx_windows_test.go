//go:build windows

package localmodels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestWindowsTrashFailsClosedWithoutTouchingFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "model.gguf")
	if err := os.WriteFile(path, []byte("weights"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := MoveToOSTrash(context.Background(), path); !errors.Is(err, ErrTrashUnavailable) {
		t.Fatalf("err = %v, want ErrTrashUnavailable (recycle-only cannot be guaranteed)", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("file must be untouched on fail-closed Trash: %v", err)
	}
}
