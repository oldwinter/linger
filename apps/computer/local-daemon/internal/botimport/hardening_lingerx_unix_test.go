//go:build darwin || linux || freebsd || openbsd || netbsd || dragonfly

package botimport

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func runWithFIFOWatchdog(t *testing.T, fifoPath string, fn func()) bool {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		fn()
	}()
	select {
	case <-done:
		return true
	case <-time.After(500 * time.Millisecond):
		// Unblock any reader stuck in open(fifo, O_RDONLY) so test exits cleanly.
		if w, err := os.OpenFile(fifoPath, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = w.Close()
		}
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
		}
		return false
	}
}

func TestHardeningLingerX_BlocksFIFOAndUnixSocketWithoutBlocking(t *testing.T) {
	t.Run("SafeReadWithinRoot_rejects_direct_FIFO_without_blocking", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		fifoPath := filepath.Join(botDir, "SOUL.md")
		if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}

		var readErr error
		finished := runWithFIFOWatchdog(t, fifoPath, func() {
			_, readErr = SafeReadWithinRoot(botDir, fifoPath, MaxImportedFileBytes)
		})
		if !finished {
			t.Fatalf("SafeReadWithinRoot blocked >500ms attempting to open FIFO %s", fifoPath)
		}
		if !errors.Is(readErr, ErrSensitivePathBlocked) {
			t.Fatalf("SafeReadWithinRoot(FIFO) err = %v, want ErrSensitivePathBlocked", readErr)
		}
	})

	t.Run("SafeReadWithinRoot_rejects_symlink_to_FIFO_without_blocking", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		fifoPath := filepath.Join(botDir, "pipe.txt")
		if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}
		linkPath := filepath.Join(botDir, "MEMORY.md")
		if err := os.Symlink(fifoPath, linkPath); err != nil {
			t.Fatalf("symlink: %v", err)
		}

		var readErr error
		finished := runWithFIFOWatchdog(t, fifoPath, func() {
			_, readErr = SafeReadWithinRoot(botDir, linkPath, MaxImportedFileBytes)
		})
		if !finished {
			t.Fatalf("SafeReadWithinRoot blocked >500ms on symlink to FIFO")
		}
		if !errors.Is(readErr, ErrSensitivePathBlocked) {
			t.Fatalf("SafeReadWithinRoot(symlink->FIFO) err = %v, want ErrSensitivePathBlocked", readErr)
		}
	})

	t.Run("SafeReadWithinRoot_rejects_unix_socket_without_host_path_leak", func(t *testing.T) {
		// Use a short /tmp dir because Unix socket paths are limited to ~104-108 bytes.
		tmpDir, err := os.MkdirTemp("", "bi-sock-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

		sockPath := filepath.Join(tmpDir, "SOUL.md")
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			t.Fatalf("listen unix socket: %v", err)
		}
		defer ln.Close()

		_, readErr := SafeReadWithinRoot(tmpDir, sockPath, MaxImportedFileBytes)
		if !errors.Is(readErr, ErrSensitivePathBlocked) {
			t.Fatalf("SafeReadWithinRoot(unix socket) err = %v, want ErrSensitivePathBlocked", readErr)
		}
		if strings.Contains(readErr.Error(), tmpDir) {
			t.Errorf("SafeReadWithinRoot(unix socket) leaked host path %q in %q", tmpDir, readErr.Error())
		}
	})

	t.Run("DiscoverAndPreview_skips_FIFO_and_socket_without_blocking", func(t *testing.T) {
		tmpHome, err := os.MkdirTemp("", "bi-fifo-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(tmpHome) })

		botDir := filepath.Join(tmpHome, ".orca", "bots", "pipe-bot")
		writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Safe instructions.\n")
		fifoPath := filepath.Join(botDir, "MEMORY.md")
		if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}
		if err := os.MkdirAll(filepath.Join(botDir, "skills"), 0o755); err != nil {
			t.Fatal(err)
		}
		sockPath := filepath.Join(botDir, "skills", "s.md")
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			t.Fatalf("listen unix socket: %v", err)
		}
		defer ln.Close()

		var preview ImportPreview
		var discErr error
		finished := runWithFIFOWatchdog(t, fifoPath, func() {
			preview, discErr = DiscoverAndPreview(PreviewOptions{
				HomeDir: tmpHome,
				Sources: []SourceKind{SourceOrca},
			})
		})
		if !finished {
			t.Fatalf("DiscoverAndPreview blocked >500ms on FIFO in bot directory")
		}
		if discErr != nil {
			t.Fatalf("DiscoverAndPreview = %v", discErr)
		}
		if len(preview.Candidates) != 1 {
			t.Fatalf("Candidates = %d, want 1", len(preview.Candidates))
		}
		cand := preview.Candidates[0]
		if len(cand.Files) != 1 || cand.Files[0].RelativePath != "SOUL.md" {
			t.Fatalf("expected only SOUL.md, got %+v", cand.Files)
		}
		for _, w := range cand.Warnings {
			if strings.Contains(w, tmpHome) {
				t.Errorf("candidate warning leaked host path %q: %q", tmpHome, w)
			}
		}
	})
}

func TestHardeningLingerX_DanglingEscapingAndCyclicSymlinksZeroHostPathLeak(t *testing.T) {
	home := t.TempDir()
	outside := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "sym-bot")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Valid instructions.\n")

	// 1. Dangling symlink pointing outside bot root.
	outsideMissing := filepath.Join(outside, "nonexistent-private-host-file.md")
	danglingOutside := filepath.Join(botDir, "MEMORY.md")
	if err := os.Symlink(outsideMissing, danglingOutside); err != nil {
		t.Fatalf("symlink dangling outside: %v", err)
	}

	// 2. Dangling symlink pointing to sensitive .env inside bot root.
	danglingSensitive := filepath.Join(botDir, "AGENTS.md")
	if err := os.Symlink(filepath.Join(botDir, ".env"), danglingSensitive); err != nil {
		t.Fatalf("symlink dangling sensitive: %v", err)
	}

	// 3. Symlink cycle inside bot root.
	cycleA := filepath.Join(botDir, "README.md")
	cycleB := filepath.Join(botDir, "loop-peer.md")
	if err := os.Symlink(cycleB, cycleA); err != nil {
		t.Fatalf("symlink cycle A: %v", err)
	}
	if err := os.Symlink(cycleA, cycleB); err != nil {
		t.Fatalf("symlink cycle B: %v", err)
	}

	// 4. Escaping framework root symlink (~/.openclaw -> outside).
	if err := os.Symlink(outside, filepath.Join(home, ".openclaw")); err != nil {
		t.Fatalf("symlink outside framework root: %v", err)
	}

	// 5. Unreadable regular file (when not running as root).
	unreadable := filepath.Join(botDir, "memory", "unreadable.md")
	writeFixtureFile(t, unreadable, "Should not leak host path on EACCES.\n")
	if os.Geteuid() != 0 {
		if err := os.Chmod(unreadable, 0o000); err != nil {
			t.Fatalf("chmod 0000: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(unreadable, 0o600) })
	}

	if _, err := SafeReadWithinRoot(botDir, danglingOutside, MaxImportedFileBytes); !errors.Is(err, ErrSymlinkEscapeBlocked) {
		t.Errorf("SafeReadWithinRoot(dangling outside) err = %v, want ErrSymlinkEscapeBlocked", err)
	} else if strings.Contains(err.Error(), outside) {
		t.Errorf("SafeReadWithinRoot(dangling outside) leaked outside path in %q", err.Error())
	}

	if _, err := SafeReadWithinRoot(botDir, danglingSensitive, MaxImportedFileBytes); !errors.Is(err, ErrSensitivePathBlocked) {
		t.Errorf("SafeReadWithinRoot(dangling .env) err = %v, want ErrSensitivePathBlocked", err)
	} else if strings.Contains(err.Error(), botDir) {
		t.Errorf("SafeReadWithinRoot(dangling .env) leaked botDir in %q", err.Error())
	}

	if _, err := SafeReadWithinRoot(botDir, cycleA, MaxImportedFileBytes); !errors.Is(err, ErrSymlinkEscapeBlocked) {
		t.Errorf("SafeReadWithinRoot(symlink cycle) err = %v, want ErrSymlinkEscapeBlocked", err)
	} else if strings.Contains(err.Error(), botDir) {
		t.Errorf("SafeReadWithinRoot(symlink cycle) leaked botDir in %q", err.Error())
	}

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home})
	if err != nil {
		t.Fatalf("DiscoverAndPreview = %v", err)
	}
	for _, w := range preview.Warnings {
		if strings.Contains(w, home) || strings.Contains(w, outside) {
			t.Errorf("preview warning leaked host path: %q", w)
		}
	}
	if len(preview.Candidates) != 1 {
		t.Fatalf("Candidates = %d, want 1", len(preview.Candidates))
	}
	cand := preview.Candidates[0]
	for _, w := range cand.Warnings {
		if strings.Contains(w, home) || strings.Contains(w, outside) || strings.Contains(w, "nonexistent-private-host-file") {
			t.Errorf("candidate warning leaked host path: %q", w)
		}
	}
	for _, expectedSkipped := range []string{"MEMORY.md", "AGENTS.md", "README.md"} {
		found := false
		for _, s := range cand.SkippedSensitiveFiles {
			if s == expectedSkipped {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("expected %q in SkippedSensitiveFiles, got %v", expectedSkipped, cand.SkippedSensitiveFiles)
		}
	}
}

func TestHardeningLingerX_CaseAndUnicodeNFCNFDCollisions(t *testing.T) {
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "collision-bot")

	// Check whether the host filesystem is case-sensitive and preserves distinct NFC/NFD filenames.
	upperMeta := filepath.Join(botDir, "BOT.JSON")
	lowerMeta := filepath.Join(botDir, "bot.json")
	writeFixtureFile(t, upperMeta, `{"name":"Canonical First Bot","description":"Canonical First Desc"}`)
	writeFixtureFile(t, lowerMeta, `{"name":"Colliding Second Bot","description":"Colliding Second Desc"}`)
	uInfo, err1 := os.Lstat(upperMeta)
	lInfo, err2 := os.Lstat(lowerMeta)
	if err1 != nil || err2 != nil || os.SameFile(uInfo, lInfo) {
		t.Skip("host filesystem is case-insensitive; cannot materialize colliding case variants")
	}

	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Canonical soul instructions.\n")
	writeFixtureFile(t, filepath.Join(botDir, "soul.md"), "Colliding duplicate soul instructions.\n")

	nfcSkill := filepath.Join(botDir, "skills", "caf\u00e9.md")
	nfdSkill := filepath.Join(botDir, "skills", "cafe\u0301.md")
	writeFixtureFile(t, nfcSkill, "NFC skill content.\n")
	writeFixtureFile(t, nfdSkill, "NFD colliding skill content.\n")
	nfcInfo, err3 := os.Lstat(nfcSkill)
	nfdInfo, err4 := os.Lstat(nfdSkill)
	hasDistinctNFCNFD := err3 == nil && err4 == nil && !os.SameFile(nfcInfo, nfdInfo)

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceOrca},
	})
	if err != nil {
		t.Fatalf("DiscoverAndPreview = %v", err)
	}
	if len(preview.Candidates) != 1 {
		t.Fatalf("Candidates = %d, want 1", len(preview.Candidates))
	}
	cand := preview.Candidates[0]

	if cand.Name != "Canonical First Bot" {
		t.Errorf("candidate Name = %q, want %q (colliding bot.json must not silently overwrite BOT.JSON)", cand.Name, "Canonical First Bot")
	}
	if strings.Contains(cand.CompiledInstructions, "Colliding duplicate soul instructions") {
		t.Errorf("colliding soul.md content was imported alongside SOUL.md")
	}
	if hasDistinctNFCNFD && len(cand.Files) != 3 {
		t.Errorf("Files = %d (%+v), want 3 (one per canonical case/NFC path)", len(cand.Files), cand.Files)
	}
	hasCollisionWarning := false
	for _, w := range cand.Warnings {
		if strings.Contains(strings.ToLower(w), "collid") {
			hasCollisionWarning = true
			break
		}
	}
	if !hasCollisionWarning {
		t.Errorf("expected collision warning in candidate.Warnings, got %v", cand.Warnings)
	}
}

func TestHardeningLingerX_IntermediateDirSymlinkTOCTOUGuard(t *testing.T) {
	t.Run("openAndVerifyConfinedRegularFile_blocks_intermediate_symlink_to_sensitive_dir", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		writeFixtureFile(t, filepath.Join(botDir, ".ssh", "notes.md"), "SENSITIVE_SSH_MARKER")
		// Use a relative in-root symlink (os.Root follows relative symlinks staying within root).
		if err := os.Symlink(".ssh", filepath.Join(botDir, "skills")); err != nil {
			t.Fatalf("symlink skills -> .ssh: %v", err)
		}

		// Simulate TOCTOU: skills/notes.md passed lexical checks before skills was swapped to a symlink to .ssh.
		root, file, _, err := openAndVerifyConfinedRegularFile(botDir, filepath.Join("skills", "notes.md"), MaxImportedFileBytes)
		if err == nil {
			_ = file.Close()
			_ = root.Close()
			t.Fatalf("openAndVerifyConfinedRegularFile followed intermediate symlink to .ssh, want ErrSymlinkEscapeBlocked")
		}
		if !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("err = %v, want ErrSymlinkEscapeBlocked", err)
		}
	})

	t.Run("SafeReadWithinRoot_allows_legitimate_in_root_symlinks_and_blocks_dangling_ancestor_escapes", func(t *testing.T) {
		outer := t.TempDir()
		botDir := filepath.Join(outer, "bot")
		outsideDir := filepath.Join(outer, "outside")
		if err := os.MkdirAll(outsideDir, 0o755); err != nil {
			t.Fatal(err)
		}
		writeFixtureFile(t, filepath.Join(botDir, "docs", "SOUL.md"), "Safe linked soul.\n")
		writeFixtureFile(t, filepath.Join(botDir, ".ssh", "id_rsa"), "PRIVATE_SSH_KEY")

		// Legitimate in-root file symlink and in-root dir symlink to non-sensitive target still work.
		if err := os.Symlink(filepath.Join(botDir, "docs", "SOUL.md"), filepath.Join(botDir, "SOUL.md")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(botDir, "docs"), filepath.Join(botDir, "alias-docs")); err != nil {
			t.Fatal(err)
		}
		got, err := SafeReadWithinRoot(botDir, filepath.Join(botDir, "SOUL.md"), MaxImportedFileBytes)
		if err != nil || string(got) != "Safe linked soul.\n" {
			t.Fatalf("legitimate in-root file symlink failed: got=%q err=%v", string(got), err)
		}
		got, err = SafeReadWithinRoot(botDir, filepath.Join(botDir, "alias-docs", "SOUL.md"), MaxImportedFileBytes)
		if err != nil || string(got) != "Safe linked soul.\n" {
			t.Fatalf("legitimate in-root dir symlink failed: got=%q err=%v", string(got), err)
		}

		// Ancestor symlink pointing outside root with missing leaf must return ErrSymlinkEscapeBlocked with no host path leak.
		if err := os.Symlink(outsideDir, filepath.Join(botDir, "alias-outside")); err != nil {
			t.Fatal(err)
		}
		_, err = SafeReadWithinRoot(botDir, filepath.Join(botDir, "alias-outside", "missing.md"), MaxImportedFileBytes)
		if !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Errorf("ancestor symlink outside with missing leaf err = %v, want ErrSymlinkEscapeBlocked", err)
		} else if strings.Contains(err.Error(), outsideDir) {
			t.Errorf("ancestor outside error leaked host path: %q", err.Error())
		}

		// Ancestor symlink pointing to sensitive .ssh dir with missing leaf must return ErrSensitivePathBlocked with no host path leak.
		if err := os.Symlink(filepath.Join(botDir, ".ssh"), filepath.Join(botDir, "alias-ssh")); err != nil {
			t.Fatal(err)
		}
		_, err = SafeReadWithinRoot(botDir, filepath.Join(botDir, "alias-ssh", "missing.md"), MaxImportedFileBytes)
		if !errors.Is(err, ErrSensitivePathBlocked) {
			t.Errorf("ancestor symlink to .ssh with missing leaf err = %v, want ErrSensitivePathBlocked", err)
		} else if strings.Contains(err.Error(), botDir) {
			t.Errorf("ancestor sensitive error leaked host path: %q", err.Error())
		}
	})
}

func TestHardeningLingerX_R3FortyHopDanglingSymlinkBoundary(t *testing.T) {
	makeChain := func(t *testing.T, botDir string, hops int, finalTarget string) string {
		t.Helper()
		next := finalTarget
		for i := hops - 1; i >= 0; i-- {
			cur := filepath.Join(botDir, fmt.Sprintf("hop-%02d.md", i))
			if err := os.Symlink(next, cur); err != nil {
				t.Fatalf("symlink hop %d: %v", i, err)
			}
			next = cur
		}
		return next
	}

	t.Run("exact_40_hop_benign_dangling_returns_not_exist_without_host_path", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		entry := makeChain(t, botDir, maxSymlinkResolutionHops, filepath.Join(botDir, "missing-benign.md"))
		_, err := SafeReadWithinRoot(botDir, entry, MaxImportedFileBytes)
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("40-hop benign dangling err = %v, want os.ErrNotExist", err)
		}
		if strings.Contains(err.Error(), botDir) {
			t.Errorf("40-hop benign dangling leaked host path: %q", err.Error())
		}
	})

	t.Run("41_hop_chain_exceeds_limit_and_blocks_as_escape", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		entry := makeChain(t, botDir, maxSymlinkResolutionHops+1, filepath.Join(botDir, "missing-benign.md"))
		_, err := SafeReadWithinRoot(botDir, entry, MaxImportedFileBytes)
		if !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("41-hop chain err = %v, want ErrSymlinkEscapeBlocked", err)
		}
		if strings.Contains(err.Error(), botDir) {
			t.Errorf("41-hop chain leaked host path: %q", err.Error())
		}
	})

	t.Run("40_hop_dangling_sensitive_target_blocks_as_sensitive", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		entry := makeChain(t, botDir, maxSymlinkResolutionHops, filepath.Join(botDir, ".env"))
		_, err := SafeReadWithinRoot(botDir, entry, MaxImportedFileBytes)
		if !errors.Is(err, ErrSensitivePathBlocked) {
			t.Fatalf("40-hop dangling .env err = %v, want ErrSensitivePathBlocked", err)
		}
	})

	t.Run("40_hop_dangling_outside_target_blocks_as_escape", func(t *testing.T) {
		outer := t.TempDir()
		botDir := filepath.Join(outer, "bot")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		outsideTarget := filepath.Join(outer, "outside-missing.md")
		entry := makeChain(t, botDir, maxSymlinkResolutionHops, outsideTarget)
		_, err := SafeReadWithinRoot(botDir, entry, MaxImportedFileBytes)
		if !errors.Is(err, ErrSymlinkEscapeBlocked) {
			t.Fatalf("40-hop dangling outside err = %v, want ErrSymlinkEscapeBlocked", err)
		}
		if strings.Contains(err.Error(), outer) {
			t.Errorf("40-hop dangling outside leaked host path: %q", err.Error())
		}
	})
}

func TestHardeningLingerX_Issue2611BlocksHardlinkEscape(t *testing.T) {
	t.Run("SafeReadWithinRoot_rejects_hardlink_to_outside_file", func(t *testing.T) {
		outer := t.TempDir()
		botDir := filepath.Join(outer, "bot")
		outsideDir := filepath.Join(outer, "outside")
		if err := os.MkdirAll(botDir, 0o755); err != nil {
			t.Fatal(err)
		}
		outsideSecret := filepath.Join(outsideDir, "secret_notes.txt")
		writeFixtureFile(t, outsideSecret, "OUTSIDE_SECRET_CONTENT")

		linkedSoul := filepath.Join(botDir, "SOUL.md")
		if err := os.Link(outsideSecret, linkedSoul); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		got, err := SafeReadWithinRoot(botDir, linkedSoul, MaxImportedFileBytes)
		if !errors.Is(err, ErrHardlinkBlocked) {
			t.Fatalf("SafeReadWithinRoot(hardlink outside) err = %v, got = %q, want ErrHardlinkBlocked", err, string(got))
		}
		if strings.Contains(err.Error(), outer) {
			t.Errorf("hardlink error leaked host path %q: %q", outer, err.Error())
		}
	})

	t.Run("SafeReadWithinRoot_rejects_hardlink_to_in_root_sensitive_file", func(t *testing.T) {
		botDir := filepath.Join(t.TempDir(), "bot")
		envFile := filepath.Join(botDir, ".env")
		writeFixtureFile(t, envFile, "IN_ROOT_ENV_SECRET")

		linkedMemory := filepath.Join(botDir, "MEMORY.md")
		if err := os.Link(envFile, linkedMemory); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		got, err := SafeReadWithinRoot(botDir, linkedMemory, MaxImportedFileBytes)
		if !errors.Is(err, ErrHardlinkBlocked) {
			t.Fatalf("SafeReadWithinRoot(hardlink to .env) err = %v, got = %q, want ErrHardlinkBlocked", err, string(got))
		}
	})

	t.Run("SafeReadWithinRoot_rejects_in_root_symlink_to_hard-linked_file", func(t *testing.T) {
		outer := t.TempDir()
		botDir := filepath.Join(outer, "bot")
		outsideSecret := filepath.Join(outer, "outside", "secret_notes.txt")
		writeFixtureFile(t, outsideSecret, "OUTSIDE_SECRET_VIA_SYMLINK_TO_HARDLINK")

		linkedDoc := filepath.Join(botDir, "docs", "linked.md")
		if err := os.MkdirAll(filepath.Dir(linkedDoc), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(outsideSecret, linkedDoc); err != nil {
			t.Fatalf("os.Link: %v", err)
		}
		symAgents := filepath.Join(botDir, "AGENTS.md")
		if err := os.Symlink(linkedDoc, symAgents); err != nil {
			t.Fatalf("os.Symlink: %v", err)
		}

		got, err := SafeReadWithinRoot(botDir, symAgents, MaxImportedFileBytes)
		if !errors.Is(err, ErrHardlinkBlocked) {
			t.Fatalf("SafeReadWithinRoot(symlink->hardlink) err = %v, got = %q, want ErrHardlinkBlocked", err, string(got))
		}
	})

	t.Run("DiscoverAndPreview_blocks_hard-linked_file_without_leaking_content_or_host_path", func(t *testing.T) {
		outer := t.TempDir()
		home := filepath.Join(outer, "home")
		outsideSecret := filepath.Join(outer, "outside", "secret_notes.txt")
		writeFixtureFile(t, outsideSecret, "OUTSIDE_DISCOVER_HARDLINK_SECRET")

		botDir := filepath.Join(home, ".orca", "bots", "hardlink-bot")
		writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Legitimate single-link soul.\n")
		if err := os.Link(outsideSecret, filepath.Join(botDir, "MEMORY.md")); err != nil {
			t.Fatalf("os.Link: %v", err)
		}

		preview, err := DiscoverAndPreview(PreviewOptions{
			HomeDir: home,
			Sources: []SourceKind{SourceOrca},
		})
		if err != nil {
			t.Fatalf("DiscoverAndPreview = %v", err)
		}
		if len(preview.Candidates) != 1 {
			t.Fatalf("Candidates = %d, want 1", len(preview.Candidates))
		}
		cand := preview.Candidates[0]
		if len(cand.Files) != 1 || cand.Files[0].RelativePath != "SOUL.md" {
			t.Fatalf("expected only SOUL.md, got %+v", cand.Files)
		}
		if strings.Contains(cand.MemorySeed, "OUTSIDE_DISCOVER_HARDLINK_SECRET") ||
			strings.Contains(cand.CompiledInstructions, "OUTSIDE_DISCOVER_HARDLINK_SECRET") {
			t.Fatalf("hard-linked outside secret leaked into candidate: %+v", cand)
		}
		foundSkipped := false
		for _, s := range cand.SkippedSensitiveFiles {
			if s == "MEMORY.md" {
				foundSkipped = true
				break
			}
		}
		if !foundSkipped {
			t.Errorf("expected MEMORY.md in SkippedSensitiveFiles, got %v", cand.SkippedSensitiveFiles)
		}
		for _, w := range cand.Warnings {
			if strings.Contains(w, outer) {
				t.Errorf("candidate warning leaked host path %q: %q", outer, w)
			}
		}
	})
}
