package workspace

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestExecutableDigestSingleHandleAndFullStreaming(t *testing.T) {
	t.Parallel()
	root := t.TempDir()

	// 1. Shebang script under official basename is detected as custom wrapper with exact SHA-256.
	scriptBytes := []byte("#!/bin/sh\necho ok\n")
	scriptPath := filepath.Join(root, "agy")
	if err := os.WriteFile(scriptPath, scriptBytes, 0o700); err != nil {
		t.Fatal(err)
	}
	wantScriptSum := sha256.Sum256(scriptBytes)
	wantScriptHex := hex.EncodeToString(wantScriptSum[:])

	digest, err := DigestRegularExecutable(scriptPath)
	if err != nil {
		t.Fatalf("DigestRegularExecutable(script) error = %v", err)
	}
	if digest.SHA256 != wantScriptHex || digest.Fingerprint() != "sha256:"+wantScriptHex || !digest.HasShebang || digest.Size != int64(len(scriptBytes)) || digest.Info == nil {
		t.Fatalf("unexpected script digest: %+v", digest)
	}
	scriptInfo := InspectAntigravityExecutable(scriptPath, "")
	if !scriptInfo.RegularFile || scriptInfo.NotExist || !scriptInfo.CustomWrapper || scriptInfo.Fingerprint != "sha256:"+wantScriptHex {
		t.Fatalf("unexpected script inspection: %+v", scriptInfo)
	}

	// 2. Empty (0-byte) regular file hashes cleanly to the empty SHA-256 digest.
	emptyPath := filepath.Join(root, "empty-bin")
	if err := os.WriteFile(emptyPath, nil, 0o700); err != nil {
		t.Fatal(err)
	}
	emptySum := sha256.Sum256(nil)
	emptyDigest, err := DigestRegularExecutable(emptyPath)
	if err != nil {
		t.Fatalf("DigestRegularExecutable(empty) error = %v", err)
	}
	if emptyDigest.SHA256 != hex.EncodeToString(emptySum[:]) || emptyDigest.Size != 0 || emptyDigest.HasShebang {
		t.Fatalf("unexpected empty file digest: %+v", emptyDigest)
	}

	// 3. Two distinct >4 MiB binaries with identical size and identical mtime
	// must stream full SHA-256 via io.Copy and never collide via size+mtime shortcut.
	const fiveMiB = 5 << 20
	largeA := filepath.Join(root, "agy-large-a")
	largeB := filepath.Join(root, "agy-large-b")
	payloadA := bytes.Repeat([]byte("A"), fiveMiB)
	payloadB := bytes.Repeat([]byte("A"), fiveMiB)
	payloadB[fiveMiB-1] = 'B'
	if err := os.WriteFile(largeA, payloadA, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(largeB, payloadB, 0o700); err != nil {
		t.Fatal(err)
	}
	sameMtime := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	if err := os.Chtimes(largeA, sameMtime, sameMtime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(largeB, sameMtime, sameMtime); err != nil {
		t.Fatal(err)
	}
	wantSumA := sha256.Sum256(payloadA)
	wantSumB := sha256.Sum256(payloadB)

	inspA := InspectAntigravityExecutable(largeA, "")
	inspB := InspectAntigravityExecutable(largeB, "")
	if !inspA.RegularFile || !inspB.RegularFile ||
		inspA.Fingerprint != "sha256:"+hex.EncodeToString(wantSumA[:]) ||
		inspB.Fingerprint != "sha256:"+hex.EncodeToString(wantSumB[:]) {
		t.Fatalf("unexpected >4 MiB inspection results: A=%+v B=%+v", inspA, inspB)
	}
	if inspA.Fingerprint == inspB.Fingerprint {
		t.Fatalf("distinct >4 MiB binaries collided: %q", inspA.Fingerprint)
	}

	// 4. Directory fails closed as non-regular without NotExist.
	dirPath := filepath.Join(root, "not-a-file")
	if err := os.MkdirAll(dirPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := DigestRegularExecutable(dirPath); !errors.Is(err, ErrNotRegularExecutable) {
		t.Fatalf("DigestRegularExecutable(dir) err = %v, want ErrNotRegularExecutable", err)
	}
	dirInfo := InspectAntigravityExecutable(dirPath, "")
	if dirInfo.RegularFile || dirInfo.NotExist || dirInfo.Fingerprint != "" {
		t.Fatalf("directory must fail closed as non-regular: %+v", dirInfo)
	}

	// 5. Nonexistent official path reports NotExist=true, RegularFile=false.
	missing := filepath.Join(root, "missing-agy")
	if _, err := DigestRegularExecutable(missing); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("DigestRegularExecutable(missing) err = %v, want os.ErrNotExist", err)
	}
	missingInfo := InspectAntigravityExecutable(missing, "")
	if missingInfo.RegularFile || !missingInfo.NotExist || missingInfo.Fingerprint != "" {
		t.Fatalf("missing path inspection = %+v, want NotExist=true RegularFile=false", missingInfo)
	}

	// 6. Blank and NUL-containing paths fail closed.
	if _, err := DigestRegularExecutable("   "); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("DigestRegularExecutable(blank) err = %v, want os.ErrNotExist", err)
	}
	if _, err := DigestRegularExecutable("agy\x00bad"); !errors.Is(err, ErrNotRegularExecutable) {
		t.Fatalf("DigestRegularExecutable(nul) err = %v, want ErrNotRegularExecutable", err)
	}
	if got := (ExecutableDigest{}).Fingerprint(); got != "" {
		t.Fatalf("zero ExecutableDigest.Fingerprint() = %q, want empty", got)
	}

	// 7. Mid-hash in-place modification fails closed with ErrExecutableModifiedDuringDigest.
	mutPath := filepath.Join(root, "mutating-bin")
	if err := os.WriteFile(mutPath, []byte("ELF-initial-payload"), 0o700); err != nil {
		t.Fatal(err)
	}
	_, err = digestRegularExecutableWithHook(mutPath, func() {
		f, openErr := os.OpenFile(mutPath, os.O_WRONLY|os.O_APPEND, 0)
		if openErr != nil {
			t.Errorf("open mutating file: %v", openErr)
			return
		}
		_, _ = f.Write([]byte("-appended-mid-hash"))
		_ = f.Close()
	})
	if !errors.Is(err, ErrExecutableModifiedDuringDigest) {
		t.Fatalf("mid-hash modification err = %v, want ErrExecutableModifiedDuringDigest", err)
	}

	// 8. Symlink and dangling symlink fail closed as non-regular on POSIX.
	if runtime.GOOS == "windows" {
		return
	}
	symlink := filepath.Join(root, "agy-symlink")
	if err := os.Symlink(largeA, symlink); err != nil {
		t.Fatal(err)
	}
	if _, err := DigestRegularExecutable(symlink); !errors.Is(err, ErrNotRegularExecutable) {
		t.Fatalf("DigestRegularExecutable(symlink) err = %v, want ErrNotRegularExecutable", err)
	}
	symInfo := InspectAntigravityExecutable(symlink, "")
	if symInfo.RegularFile || symInfo.NotExist || symInfo.Fingerprint != "" {
		t.Fatalf("symlink inspection must fail closed without NotExist: %+v", symInfo)
	}

	dangling := filepath.Join(root, "agy-dangling")
	if err := os.Symlink(filepath.Join(root, "does-not-exist"), dangling); err != nil {
		t.Fatal(err)
	}
	if _, err := DigestRegularExecutable(dangling); !errors.Is(err, ErrNotRegularExecutable) {
		t.Fatalf("DigestRegularExecutable(dangling) err = %v, want ErrNotRegularExecutable", err)
	}
	danglingInfo := InspectAntigravityExecutable(dangling, "")
	if danglingInfo.RegularFile || danglingInfo.NotExist || danglingInfo.Fingerprint != "" || strings.HasPrefix(danglingInfo.Fingerprint, "sha256:") {
		t.Fatalf("dangling symlink must fail closed without NotExist: %+v", danglingInfo)
	}
}
