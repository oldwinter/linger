package mcpproxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func listRelTree(t *testing.T, root string) []string {
	t.Helper()
	var entries []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == root {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			return relErr
		}
		entries = append(entries, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		t.Fatalf("walk %q: %v", root, err)
	}
	slices.Sort(entries)
	return entries
}

func TestSpillSecurity3413AncestorSymlinkEscapeAllLevels(t *testing.T) {
	levels := []struct {
		name  string
		setup func(t *testing.T, workspace, victim, session string)
	}{
		{
			name: "playground_symlink",
			setup: func(t *testing.T, workspace, victim, session string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Join(victim, ".tool-outputs", session), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(victim, ".tool-outputs", session, "keep.txt"), []byte("victim-keep"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(victim, filepath.Join(workspace, "playground")); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "tool_outputs_symlink",
			setup: func(t *testing.T, workspace, victim, session string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Join(workspace, "playground"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.MkdirAll(filepath.Join(victim, session), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(victim, session, "keep.txt"), []byte("victim-keep"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(victim, filepath.Join(workspace, "playground", ".tool-outputs")); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "session_symlink",
			setup: func(t *testing.T, workspace, victim, session string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Join(workspace, "playground", ".tool-outputs"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(victim, filepath.Join(workspace, "playground", ".tool-outputs", session)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "dangling_tool_outputs_symlink",
			setup: func(t *testing.T, workspace, victim, _ string) {
				t.Helper()
				if err := os.MkdirAll(filepath.Join(workspace, "playground"), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(filepath.Join(victim, "must-not-be-created"), filepath.Join(workspace, "playground", ".tool-outputs")); err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, tc := range levels {
		t.Run(tc.name, func(t *testing.T) {
			workspace := t.TempDir()
			victim := t.TempDir()
			sentinelPath := filepath.Join(victim, "sentinel.txt")
			if err := os.WriteFile(sentinelPath, []byte("must-survive"), 0o600); err != nil {
				t.Fatal(err)
			}

			spillDir := OperationSpillDir(workspace, ".tool-outputs", "op-3413:"+tc.name)
			if spillDir == "" {
				t.Fatal("OperationSpillDir returned empty path")
			}
			session := filepath.Base(spillDir)
			tc.setup(t, workspace, victim, session)
			beforeTree := listRelTree(t, victim)

			if got := WriteSpillFile(spillDir, "tool", "escape", 1, "attacker-payload", 1024); got != "" {
				t.Fatalf("WriteSpillFile escaped via %s: returned %q", tc.name, got)
			}

			guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-"+tc.name)
			if got := guard.writeSpill("escape", "attacker-payload"); got != "" {
				t.Fatalf("guard.writeSpill escaped via %s: returned %q", tc.name, got)
			}
			// Simulate close even if spillCreated had been set earlier.
			guard.mu.Lock()
			guard.spillCreated = true
			guard.mu.Unlock()
			guard.close()

			if err := removeSpillDirConfined(spillDir); err == nil {
				t.Fatalf("removeSpillDirConfined(%s) unexpectedly succeeded through symlink", tc.name)
			}

			afterTree := listRelTree(t, victim)
			if !slices.Equal(beforeTree, afterTree) {
				t.Fatalf("victim tree mutated for %s:\nbefore=%v\nafter=%v", tc.name, beforeTree, afterTree)
			}
			gotSentinel, err := os.ReadFile(sentinelPath)
			if err != nil || string(gotSentinel) != "must-survive" {
				t.Fatalf("victim sentinel damaged for %s: data=%q err=%v", tc.name, string(gotSentinel), err)
			}
		})
	}
}

func TestSpillSecurity3413PostWriteSymlinkSwapCannotDeleteOutsideOnClose(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	spillDir := OperationSpillDir(workspace, ".tool-outputs", "post-write-swap")
	session := filepath.Base(spillDir)

	guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-post-swap")
	spillPath := guard.writeSpill("srv", "initial payload")
	if spillPath == "" {
		t.Fatal("initial benign writeSpill failed")
	}

	victimSessionDir := filepath.Join(victim, session)
	if err := os.MkdirAll(victimSessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	precious := filepath.Join(victimSessionDir, "precious.txt")
	if err := os.WriteFile(precious, []byte("do-not-delete"), 0o600); err != nil {
		t.Fatal(err)
	}

	toolOutputs := filepath.Join(workspace, "playground", ".tool-outputs")
	movedAside := filepath.Join(workspace, "moved-tool-outputs")
	if err := os.Rename(toolOutputs, movedAside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, toolOutputs); err != nil {
		t.Fatal(err)
	}

	guard.close()

	got, err := os.ReadFile(precious)
	if err != nil || string(got) != "do-not-delete" {
		t.Fatalf("Close() deleted or modified outside victim file: got=%q err=%v", string(got), err)
	}
}

func TestSpillSecurity3413InternalRelativeSymlinkAndPrePlacedTargetRejected(t *testing.T) {
	workspace := t.TempDir()
	internalTarget := filepath.Join(workspace, "private-notes")
	if err := os.MkdirAll(internalTarget, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "playground"), 0o700); err != nil {
		t.Fatal(err)
	}
	// Relative symlink staying inside workspace must still be rejected.
	if err := os.Symlink(filepath.Join("..", "private-notes"), filepath.Join(workspace, "playground", ".tool-outputs")); err != nil {
		t.Fatal(err)
	}
	spillDir := OperationSpillDir(workspace, ".tool-outputs", "internal-rel-link")
	if got := WriteSpillFile(spillDir, "mcp", "srv", 1, "secret", 1024); got != "" {
		t.Fatalf("WriteSpillFile followed internal relative symlink: %q", got)
	}
	if entries := listRelTree(t, internalTarget); len(entries) != 0 {
		t.Fatalf("internal target mutated via relative symlink: %v", entries)
	}

	// Pre-placed symlink, dangling symlink, and hardlink at target filename must fail O_CREATE|O_EXCL.
	cleanWS := t.TempDir()
	cleanSpillDir := OperationSpillDir(cleanWS, ".mcp-outputs", "preplaced")
	if err := os.MkdirAll(cleanSpillDir, 0o700); err != nil {
		t.Fatal(err)
	}
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("untouched"), 0o600); err != nil {
		t.Fatal(err)
	}

	preSymlink := filepath.Join(cleanSpillDir, "mcp-001-srv.txt")
	if err := os.Symlink(outsideFile, preSymlink); err != nil {
		t.Fatal(err)
	}
	if got := WriteSpillFile(cleanSpillDir, "mcp", "srv", 1, "overwrite", 1024); got != "" {
		t.Fatalf("WriteSpillFile succeeded on pre-placed symlink: %q", got)
	}

	danglingTarget := filepath.Join(outsideDir, "must-not-create.txt")
	preDangling := filepath.Join(cleanSpillDir, "mcp-002-srv.txt")
	if err := os.Symlink(danglingTarget, preDangling); err != nil {
		t.Fatal(err)
	}
	if got := WriteSpillFile(cleanSpillDir, "mcp", "srv", 2, "overwrite", 1024); got != "" {
		t.Fatalf("WriteSpillFile succeeded on pre-placed dangling symlink: %q", got)
	}
	if _, err := os.Lstat(danglingTarget); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dangling symlink target was created: err=%v", err)
	}

	preHardlink := filepath.Join(cleanSpillDir, "mcp-003-srv.txt")
	if err := os.Link(outsideFile, preHardlink); err != nil {
		t.Fatal(err)
	}
	if got := WriteSpillFile(cleanSpillDir, "mcp", "srv", 3, "overwrite", 1024); got != "" {
		t.Fatalf("WriteSpillFile succeeded on pre-placed hardlink: %q", got)
	}
	gotOutside, err := os.ReadFile(outsideFile)
	if err != nil || string(gotOutside) != "untouched" {
		t.Fatalf("outside file modified: %q err=%v", string(gotOutside), err)
	}
}

func TestSpillSecurity3413WorkspaceBoundaryEdgeCases(t *testing.T) {
	if got := OperationSpillDir("", ".tool-outputs", "k"); got != "" {
		t.Fatalf("empty workspaceDir should fail closed, got %q", got)
	}
	if got := OperationSpillDir("relative/workspace", ".tool-outputs", "k"); got != "" {
		t.Fatalf("relative workspaceDir should fail closed, got %q", got)
	}
	if got := OperationSpillDir(t.TempDir(), "../escape", "k"); got != "" {
		t.Fatalf("traversal subdir should fail closed, got %q", got)
	}
	if got := WriteSpillFile("", "mcp", "srv", 1, "x", 1024); got != "" {
		t.Fatalf("empty spill dir should fail closed, got %q", got)
	}
	if got := WriteSpillFile("relative/spill", "mcp", "srv", 1, "x", 1024); got != "" {
		t.Fatalf("relative spill dir should fail closed, got %q", got)
	}
	sep := string(filepath.Separator)
	rawDotDot := t.TempDir() + sep + "playground" + sep + ".." + sep + "escape"
	if got := WriteSpillFile(rawDotDot, "mcp", "srv", 1, "x", 1024); got != "" {
		t.Fatalf("raw dotdot spill dir should fail closed, got %q", got)
	}

	// WorkspaceDir with an intermediate symlink above workspaceDir canonicalizes cleanly,
	// while symlinks below workspaceDir remain strictly blocked.
	base := t.TempDir()
	realMid := filepath.Join(base, "real-mid")
	realWS := filepath.Join(realMid, "ws")
	if err := os.MkdirAll(realWS, 0o700); err != nil {
		t.Fatal(err)
	}
	linkMid := filepath.Join(base, "link-mid")
	if err := os.Symlink(realMid, linkMid); err != nil {
		t.Fatal(err)
	}
	wsViaSymlink := filepath.Join(linkMid, "ws")
	spillDir := OperationSpillDir(wsViaSymlink, ".tool-outputs", "intermediate-ok")
	guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-intermediate")
	spillPath := guard.writeSpill("srv", "hello-via-symlinked-workspace-ancestor")
	if spillPath == "" {
		t.Fatal("writeSpill failed when only an ancestor above workspaceDir was a symlink")
	}
	chunk, err := guard.ReadSpill(filepath.Base(spillPath), 0, 1024)
	if err != nil || string(chunk.Data) != "hello-via-symlinked-workspace-ancestor" || !chunk.EOF {
		t.Fatalf("ReadSpill failed with intermediate workspace symlink: chunk=%+v err=%v", chunk, err)
	}
	guard.close()
	if _, statErr := os.Stat(filepath.Join(realWS, "playground", ".tool-outputs", filepath.Base(spillDir))); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("Close did not remove spill session inside canonicalized workspace: err=%v", statErr)
	}
}

func TestSpillSecurity3413HardlinkSwapExtraLinkReplacementAndFIFO(t *testing.T) {
	t.Run("hardlink_swap_to_outside_secret", func(t *testing.T) {
		workspace := t.TempDir()
		spillDir := OperationSpillDir(workspace, ".tool-outputs", "hardlink-swap")
		guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-hl-swap")
		defer guard.close()

		spillPath := guard.writeSpill("srv", "benign-tool-output")
		if spillPath == "" {
			t.Fatal("writeSpill failed")
		}
		spillID := filepath.Base(spillPath)

		outsideDir := t.TempDir()
		outsideSecret := filepath.Join(outsideDir, "secret.txt")
		if err := os.WriteFile(outsideSecret, []byte("TOP_SECRET_DATA_3413"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(spillPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(outsideSecret, spillPath); err != nil {
			t.Fatal(err)
		}

		chunk, err := guard.ReadSpill(spillID, 0, 1024)
		if !errors.Is(err, ErrSpillUnavailable) || len(chunk.Data) != 0 {
			t.Fatalf("hardlink swap leaked or succeeded: chunk=%+v err=%v", chunk, err)
		}

		// Even if attacker removes the original link so nlink returns to 1, pinned identity mismatch still fails closed.
		if err := os.Remove(outsideSecret); err != nil {
			t.Fatal(err)
		}
		chunk2, err2 := guard.ReadSpill(spillID, 0, 1024)
		if !errors.Is(err2, ErrSpillUnavailable) || len(chunk2.Data) != 0 {
			t.Fatalf("unlinked hardlink swap with nlink=1 leaked or succeeded: chunk=%+v err=%v", chunk2, err2)
		}
	})

	t.Run("extra_hardlink_same_inode_nlink_2", func(t *testing.T) {
		workspace := t.TempDir()
		spillDir := OperationSpillDir(workspace, ".tool-outputs", "extra-hardlink")
		guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-hl-extra")
		defer guard.close()

		spillPath := guard.writeSpill("srv", "original-spill-content")
		if spillPath == "" {
			t.Fatal("writeSpill failed")
		}
		spillID := filepath.Base(spillPath)

		extraLink := filepath.Join(t.TempDir(), "extra-link.txt")
		if err := os.Link(spillPath, extraLink); err != nil {
			t.Fatal(err)
		}

		chunk, err := guard.ReadSpill(spillID, 0, 1024)
		if !errors.Is(err, ErrSpillUnavailable) || len(chunk.Data) != 0 {
			t.Fatalf("extra hardlink (nlink=2, same inode) was accepted: chunk=%+v err=%v", chunk, err)
		}
	})

	t.Run("same_dir_replacement_different_inode_nlink_1", func(t *testing.T) {
		workspace := t.TempDir()
		spillDir := OperationSpillDir(workspace, ".tool-outputs", "inode-replace")
		guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-inode-replace")
		defer guard.close()

		spillPath := guard.writeSpill("srv", "authentic-spill-payload")
		if spillPath == "" {
			t.Fatal("writeSpill failed")
		}
		spillID := filepath.Base(spillPath)

		// Create replacement while spillPath still exists so the filesystem allocates a distinct inode.
		replacement := filepath.Join(spillDir, "replacement-temp.txt")
		if err := os.WriteFile(replacement, []byte("FORGED_PAYLOAD_3413"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(replacement, spillPath); err != nil {
			t.Fatal(err)
		}

		chunk, err := guard.ReadSpill(spillID, 0, 1024)
		if !errors.Is(err, ErrSpillUnavailable) || len(chunk.Data) != 0 {
			t.Fatalf("same-dir replacement file with different inode was accepted: chunk=%+v err=%v", chunk, err)
		}
	})

	t.Run("relative_symlink_inside_spill_dir", func(t *testing.T) {
		workspace := t.TempDir()
		spillDir := OperationSpillDir(workspace, ".tool-outputs", "rel-symlink-swap")
		guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-rel-symlink")
		defer guard.close()

		spillPath := guard.writeSpill("srv", "authentic-spill")
		if spillPath == "" {
			t.Fatal("writeSpill failed")
		}
		spillID := filepath.Base(spillPath)

		sibling := filepath.Join(spillDir, "other.txt")
		if err := os.WriteFile(sibling, []byte("SIBLING_SECRET"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(spillPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("other.txt", spillPath); err != nil {
			t.Fatal(err)
		}

		chunk, err := guard.ReadSpill(spillID, 0, 1024)
		if !errors.Is(err, ErrSpillUnavailable) || len(chunk.Data) != 0 {
			t.Fatalf("relative symlink inside spill dir was accepted: chunk=%+v err=%v", chunk, err)
		}
	})

	t.Run("posix_fifo_fails_fast_without_hanging", func(t *testing.T) {
		workspace := t.TempDir()
		spillDir := OperationSpillDir(workspace, ".tool-outputs", "fifo-swap")
		guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-fifo")
		defer guard.close()

		spillPath := guard.writeSpill("srv", "authentic-spill")
		if spillPath == "" {
			t.Fatal("writeSpill failed")
		}

		if err := os.Remove(spillPath); err != nil {
			t.Fatal(err)
		}
		if !createTestFIFO(t, spillPath) {
			t.Skip("POSIX FIFO test is Unix-only")
		}
		spillID := filepath.Base(spillPath)

		type readResult struct {
			chunk SpillChunk
			err   error
			dur   time.Duration
		}
		done := make(chan readResult, 1)
		go func() {
			started := time.Now()
			chunk, err := guard.ReadSpill(spillID, 0, 1024)
			done <- readResult{chunk: chunk, err: err, dur: time.Since(started)}
		}()

		select {
		case res := <-done:
			if !errors.Is(res.err, ErrSpillUnavailable) || len(res.chunk.Data) != 0 {
				t.Fatalf("FIFO read did not fail closed: chunk=%+v err=%v", res.chunk, res.err)
			}
			if res.dur >= 500*time.Millisecond {
				t.Fatalf("FIFO read took too long: %v", res.dur)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("ReadSpillChunk hung on POSIX FIFO")
		}

		// Also prove openSpillInRootReadOnly + captureSpillFileIdentity does not block on a FIFO
		// even if a TOCTOU swap happens after Lstat.
		openDone := make(chan error, 1)
		go func() {
			dirRoot, err := openSpillDirRoot(spillDir, false)
			if err != nil {
				openDone <- err
				return
			}
			defer dirRoot.Close()
			f, err := openSpillInRootReadOnly(dirRoot, spillID)
			if err != nil {
				openDone <- err
				return
			}
			defer f.Close()
			_, _, err = captureSpillFileIdentity(f)
			openDone <- err
		}()
		select {
		case err := <-openDone:
			if err == nil {
				t.Fatal("openSpillInRootReadOnly + captureSpillFileIdentity accepted a FIFO")
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("openSpillInRootReadOnly hung on POSIX FIFO")
		}
	})
}

func TestSpillSecurity3413SafeLabelOverflowAndContinuationRoundTrip(t *testing.T) {
	cases := []struct {
		name   string
		prefix string
		label  string
	}{
		{
			name:   "200_char_all_punctuation",
			prefix: "mcp",
			label:  strings.Repeat("!/", 100),
		},
		{
			name:   "alnum_then_200_char_punctuation",
			prefix: "tool",
			label:  "x" + strings.Repeat("!/", 100),
		},
		{
			name:   "alternating_alnum_punctuation_200_chars",
			prefix: "mcp",
			label:  strings.Repeat("a!", 100),
		},
		{
			name:   "mixed_unicode_punctuation_alnum_200_chars",
			prefix: "mcp",
			label:  "Srv01" + strings.Repeat("\u4e2d!@/#$", 40) + "Tail99",
		},
		{
			name:   "empty_label",
			prefix: "mcp",
			label:  "",
		},
		{
			name:   "whitespace_only_label",
			prefix: "tool",
			label:  "   \t\n  ",
		},
		{
			name:   "oversized_traversal_prefix_and_punctuation_label",
			prefix: "../" + strings.Repeat("p!", 60),
			label:  "a" + strings.Repeat("::$$", 60),
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			workspace := t.TempDir()
			spillDir := OperationSpillDir(workspace, ".tool-outputs", "safe-label-"+tc.name)
			payload := "payload-start-" + tc.name + "-" + strings.Repeat("0123456789", 50) + "-payload-end"
			scope := "scope-label-" + tc.name

			spillPath := WriteSpillFile(spillDir, tc.prefix, tc.label, i+1, payload, 4096)
			if spillPath == "" {
				t.Fatalf("WriteSpillFile returned empty path for %s", tc.name)
			}
			defer UnregisterSpillOwner(spillPath)

			base := filepath.Base(spillPath)
			if len(base) > 192 {
				t.Fatalf("generated spill_id length %d exceeds 192: %q", len(base), base)
			}
			if !validSpillID(base) {
				t.Fatalf("generated spill_id %q rejected by validSpillID", base)
			}
			RegisterSpillOwner(spillPath, scope)

			chunk, err := ReadSpillChunk(spillDir, scope, base, 0, len(payload)+16, 4096)
			if err != nil {
				t.Fatalf("ReadSpillChunk(%q) failed: %v", base, err)
			}
			if !chunk.EOF || string(chunk.Data) != payload || chunk.TotalBytes != len(payload) {
				t.Fatalf("round-trip mismatch for %s: eof=%v total=%d got=%d", tc.name, chunk.EOF, chunk.TotalBytes, len(chunk.Data))
			}
		})
	}

	// End-to-end maskRPCResponse with a 200-char punctuation-heavy server name.
	workspace := t.TempDir()
	spillDir := OperationSpillDir(workspace, ".mcp-outputs", "e2e-punct-label")
	guard := newProxyOutputGuardForContext(spillDir, 8*1024, "scope-e2e-punct")
	defer guard.close()

	largeText := "HEAD_3413\n" + strings.Repeat("line=abcdefghij0123456789\n", 1000) + "TAIL_3413"
	body, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"result": map[string]any{
			"content": []any{map[string]any{"type": "text", "text": largeText}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	masked, changed := guard.maskRPCResponse("tool"+strings.Repeat("!/", 100), body)
	if !changed {
		t.Fatal("expected oversized RPC response to be masked")
	}
	marker := "spill_id="
	idx := strings.Index(string(masked), marker)
	if idx < 0 {
		t.Fatalf("masked output missing spill_id notice: %s", string(masked))
	}
	rest := string(masked)[idx+len(marker):]
	space := strings.IndexByte(rest, ' ')
	if space <= 0 {
		t.Fatalf("malformed spill_id token in %q", rest)
	}
	spillID := rest[:space]
	if len(spillID) > 192 || !validSpillID(spillID) {
		t.Fatalf("notice spill_id %q is invalid", spillID)
	}
	page, err := guard.ReadSpill(spillID, 0, 64)
	if err != nil || !strings.HasPrefix(string(page.Data), "HEAD_3413\n") {
		t.Fatalf("ReadSpill(%q) failed: page=%+v err=%v", spillID, page, err)
	}
}

func TestSpillSecurity3413BenignParityMultiChunkAndCloseCleanup(t *testing.T) {
	workspace := t.TempDir()
	spillDir := OperationSpillDir(workspace, ".tool-outputs", "benign-parity-3413")
	guard := newProxyOutputGuardForContext(spillDir, 16*1024, "scope-benign-parity")

	original := "BEGIN-" + strings.Repeat("chunk-\u00e9-\U0001f680-0123456789\n", 1500) + "-END"
	spillPath := guard.writeSpill("benign_server-1", original)
	if spillPath == "" {
		t.Fatal("benign writeSpill failed")
	}
	spillID := filepath.Base(spillPath)
	if !validSpillID(spillID) {
		t.Fatalf("invalid benign spill_id %q", spillID)
	}
	if gotBytes := SpillFileBytes(spillPath, -1); gotBytes != len(original) {
		t.Fatalf("SpillFileBytes = %d, want %d", gotBytes, len(original))
	}

	var reassembled bytes.Buffer
	offset := 0
	pages := 0
	for {
		chunk, err := guard.ReadSpill(spillID, offset, 1024)
		if err != nil {
			t.Fatalf("ReadSpill page %d at offset %d failed: %v", pages, offset, err)
		}
		if !utf8.Valid(chunk.Data) {
			t.Fatalf("page %d at offset %d split UTF-8 rune", pages, offset)
		}
		reassembled.Write(chunk.Data)
		pages++
		if chunk.EOF {
			if chunk.TotalBytes != len(original) {
				t.Fatalf("TotalBytes=%d want=%d", chunk.TotalBytes, len(original))
			}
			break
		}
		if chunk.NextOffset <= offset {
			t.Fatalf("NextOffset %d did not advance past %d", chunk.NextOffset, offset)
		}
		offset = chunk.NextOffset
	}
	if pages < 2 {
		t.Fatalf("expected multi-chunk read, got %d pages", pages)
	}
	if reassembled.String() != original {
		t.Fatalf("reassembled length=%d want=%d", reassembled.Len(), len(original))
	}

	guard.close()

	if _, err := os.Lstat(spillDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Close() to remove spill dir %q, err=%v", spillDir, err)
	}
	// Parent .tool-outputs directory inside workspace remains intact for sibling sessions.
	if info, err := os.Lstat(filepath.Dir(spillDir)); err != nil || !info.IsDir() {
		t.Fatalf("expected parent .tool-outputs dir to remain intact, info=%v err=%v", info, err)
	}
	if _, err := guard.ReadSpill(spillID, 0, 64); !errors.Is(err, ErrSpillUnavailable) {
		t.Fatalf("expected ErrSpillUnavailable after Close(), got %v", err)
	}
}

func TestSpillSecurity3458RemoveSpillConfinedFIFOAndExports(t *testing.T) {
	workspace := t.TempDir()
	spillDir := OperationSpillDir(workspace, ".tool-outputs", "fifo-remove-3458")
	if err := os.MkdirAll(spillDir, 0o700); err != nil {
		t.Fatal(err)
	}

	regularPath := WriteSpillFile(spillDir, "tool", "ok", 1, "hello", 1024)
	if regularPath == "" {
		t.Fatal("WriteSpillFile failed")
	}
	if err := RemoveSpillFileConfined(regularPath); err != nil {
		t.Fatalf("RemoveSpillFileConfined(regular) failed: %v", err)
	}
	if _, err := os.Lstat(regularPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("regular spill file was not removed: err=%v", err)
	}

	fifoPath := filepath.Join(spillDir, "tool-002-fifo.txt")
	if createTestFIFO(t, fifoPath) {
		done := make(chan error, 1)
		go func() {
			done <- RemoveSpillFileConfined(fifoPath)
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatal("RemoveSpillFileConfined accepted a POSIX FIFO")
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("RemoveSpillFileConfined hung on POSIX FIFO")
		}
		if info, err := os.Lstat(fifoPath); err != nil || info.Mode()&os.ModeNamedPipe == 0 {
			t.Fatalf("FIFO was altered or deleted: info=%v err=%v", info, err)
		}
		if err := os.Remove(fifoPath); err != nil {
			t.Fatal(err)
		}
	}

	if err := RemoveSpillDirConfined(spillDir); err != nil {
		t.Fatalf("RemoveSpillDirConfined failed: %v", err)
	}
	if _, err := os.Lstat(spillDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("spill dir still exists after RemoveSpillDirConfined: err=%v", err)
	}
	// Idempotent when the session directory or ancestors no longer exist.
	if err := RemoveSpillDirConfined(spillDir); err != nil {
		t.Fatalf("second RemoveSpillDirConfined should return nil, got %v", err)
	}
	missingWS := filepath.Join(t.TempDir(), "absent-ws")
	missingDir := OperationSpillDir(missingWS, ".tool-outputs", "absent")
	if err := RemoveSpillDirConfined(missingDir); err != nil {
		t.Fatalf("RemoveSpillDirConfined on absent workspace should return nil, got %v", err)
	}
}
