package localtools

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func listRelTree3458(t *testing.T, root string) []string {
	t.Helper()
	var entries []string
	err := filepath.WalkDir(root, func(path string, _ os.DirEntry, walkErr error) error {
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

func newOversizedToolPayload3458(t *testing.T, marker string) json.RawMessage {
	t.Helper()
	body := "HEAD_" + marker + "\n" + strings.Repeat("snapshot-line-0123456789abcdef\n", 900) + "TAIL_" + marker
	raw, err := json.Marshal(map[string]any{
		"content": []any{
			map[string]any{"type": "text", "text": body},
		},
		"structuredContent": map[string]any{
			"output": body,
		},
		"isError": false,
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	return raw
}

func extractSpillPath3458(t *testing.T, masked json.RawMessage) string {
	t.Helper()
	var decoded struct {
		StructuredContent map[string]any `json:"structuredContent"`
	}
	if err := json.Unmarshal(masked, &decoded); err != nil {
		t.Fatalf("unmarshal masked payload: %v", err)
	}
	spillPath, _ := decoded.StructuredContent["full_output_path"].(string)
	if spillPath == "" {
		t.Fatalf("expected structuredContent.full_output_path to be set: %#v", decoded.StructuredContent)
	}
	return spillPath
}

func TestOutputGuard3458PostWriteSymlinkSwapToolOutputsCloseDoesNotDeleteOutside(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "codex",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run-3458-tool-outputs",
		TaskID:           "task-3458-tool-outputs",
	}
	guard := newToolOutputGuard(spec, t.TempDir())

	masked := guard.MaskResult("browser_snapshot", newOversizedToolPayload3458(t, "tool_outputs"))
	spillPath := extractSpillPath3458(t, masked)
	sessionHash := filepath.Base(guard.spillDir)

	victimNestedDir := filepath.Join(victim, sessionHash, "nested")
	if err := os.MkdirAll(victimNestedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	precious := filepath.Join(victimNestedDir, "precious.txt")
	const wantContent = "do-not-delete-tool-outputs-3458"
	if err := os.WriteFile(precious, []byte(wantContent), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeTree := listRelTree3458(t, victim)

	toolOutputs := filepath.Join(workspace, "playground", ".tool-outputs")
	movedAside := filepath.Join(workspace, "moved-tool-outputs")
	if err := os.Rename(toolOutputs, movedAside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, toolOutputs); err != nil {
		t.Fatal(err)
	}

	guard.Close()

	got, err := os.ReadFile(precious)
	if err != nil || string(got) != wantContent {
		t.Fatalf("Close() deleted or modified outside victim via .tool-outputs symlink: got=%q err=%v", string(got), err)
	}
	if afterTree := listRelTree3458(t, victim); !slices.Equal(beforeTree, afterTree) {
		t.Fatalf("victim tree mutated via .tool-outputs symlink:\nbefore=%v\nafter=%v", beforeTree, afterTree)
	}
	if _, err := guard.ReadSpill(filepath.Base(spillPath), 0, 64); !errors.Is(err, mcpproxy.ErrSpillUnavailable) {
		t.Fatalf("expected ErrSpillUnavailable after Close(), got %v", err)
	}
}

func TestOutputGuard3458PostWriteSymlinkSwapPlaygroundCloseDoesNotDeleteOutside(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "claude",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run-3458-playground",
		TaskID:           "task-3458-playground",
	}
	guard := newToolOutputGuard(spec, t.TempDir())

	masked := guard.MaskResult("ui_exec", newOversizedToolPayload3458(t, "playground"))
	spillPath := extractSpillPath3458(t, masked)
	sessionHash := filepath.Base(guard.spillDir)

	victimSessionDir := filepath.Join(victim, ".tool-outputs", sessionHash)
	if err := os.MkdirAll(victimSessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	precious := filepath.Join(victimSessionDir, "precious-playground.txt")
	const wantContent = "do-not-delete-playground-3458"
	if err := os.WriteFile(precious, []byte(wantContent), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeTree := listRelTree3458(t, victim)

	playground := filepath.Join(workspace, "playground")
	movedAside := filepath.Join(workspace, "moved-playground")
	if err := os.Rename(playground, movedAside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, playground); err != nil {
		t.Fatal(err)
	}

	guard.Close()

	got, err := os.ReadFile(precious)
	if err != nil || string(got) != wantContent {
		t.Fatalf("Close() deleted or modified outside victim via playground symlink: got=%q err=%v", string(got), err)
	}
	if afterTree := listRelTree3458(t, victim); !slices.Equal(beforeTree, afterTree) {
		t.Fatalf("victim tree mutated via playground symlink:\nbefore=%v\nafter=%v", beforeTree, afterTree)
	}
	if _, err := guard.ReadSpill(filepath.Base(spillPath), 0, 64); !errors.Is(err, mcpproxy.ErrSpillUnavailable) {
		t.Fatalf("expected ErrSpillUnavailable after Close(), got %v", err)
	}
}

func TestOutputGuard3458PostWriteSymlinkSwapSessionHashDiscardAndCloseDoNotDeleteOutside(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "pi",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run-3458-session-hash",
		TaskID:           "task-3458-session-hash",
	}
	guard := newToolOutputGuard(spec, t.TempDir())

	spillPath := guard.writeSpillFile("snap", strings.Repeat("spill-body-", 200))
	if spillPath == "" {
		t.Fatal("initial writeSpillFile failed")
	}
	if gotBase := filepath.Base(spillPath); gotBase != "tool-001-snap.txt" {
		t.Fatalf("unexpected spill basename %q, want tool-001-snap.txt", gotBase)
	}

	victimFile := filepath.Join(victim, "tool-001-snap.txt")
	const wantFileContent = "must-survive-discard-3458"
	if err := os.WriteFile(victimFile, []byte(wantFileContent), 0o600); err != nil {
		t.Fatal(err)
	}
	victimNested := filepath.Join(victim, "nested", "keep.txt")
	if err := os.MkdirAll(filepath.Dir(victimNested), 0o700); err != nil {
		t.Fatal(err)
	}
	const wantNestedContent = "must-survive-close-3458"
	if err := os.WriteFile(victimNested, []byte(wantNestedContent), 0o600); err != nil {
		t.Fatal(err)
	}
	beforeTree := listRelTree3458(t, victim)

	sessionDir := guard.spillDir
	movedAside := filepath.Join(workspace, "moved-session")
	if err := os.Rename(sessionDir, movedAside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(victim, sessionDir); err != nil {
		t.Fatal(err)
	}

	discardSpillFile(spillPath)

	gotFile, err := os.ReadFile(victimFile)
	if err != nil || string(gotFile) != wantFileContent {
		t.Fatalf("discardSpillFile() deleted or modified outside victim via <sessionHash> symlink: got=%q err=%v", string(gotFile), err)
	}

	guard.Close()

	gotFileAfterClose, err := os.ReadFile(victimFile)
	if err != nil || string(gotFileAfterClose) != wantFileContent {
		t.Fatalf("Close() deleted outside victim file via <sessionHash> symlink: got=%q err=%v", string(gotFileAfterClose), err)
	}
	gotNested, err := os.ReadFile(victimNested)
	if err != nil || string(gotNested) != wantNestedContent {
		t.Fatalf("Close() recursed into outside victim via <sessionHash> symlink: got=%q err=%v", string(gotNested), err)
	}
	if afterTree := listRelTree3458(t, victim); !slices.Equal(beforeTree, afterTree) {
		t.Fatalf("victim tree mutated via <sessionHash> symlink:\nbefore=%v\nafter=%v", beforeTree, afterTree)
	}
	if info, err := os.Lstat(sessionDir); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected symlink at sessionDir to fail closed without removal, info=%v err=%v", info, err)
	}
}

func TestOutputGuard3458NestedSymlinkInsideSessionDirAndSymlinkLeafAreConfined(t *testing.T) {
	t.Run("symlink_inside_session_dir_does_not_recurse_outside_on_close", func(t *testing.T) {
		workspace := t.TempDir()
		victim := t.TempDir()
		victimPrecious := filepath.Join(victim, "precious-inside.txt")
		if err := os.WriteFile(victimPrecious, []byte("intact-outside"), 0o600); err != nil {
			t.Fatal(err)
		}
		spec := provider.OperationSpec{
			Provider:         "antigravity",
			WorkingDirectory: workspace,
			ExecutionRunRef:  "run-3458-nested-link",
		}
		guard := newToolOutputGuard(spec, t.TempDir())
		if path := guard.writeSpillFile("snap", "payload"); path == "" {
			t.Fatal("writeSpillFile failed")
		}
		if err := os.Symlink(victim, filepath.Join(guard.spillDir, "escape-dir")); err != nil {
			t.Fatal(err)
		}

		guard.Close()

		if _, err := os.Lstat(guard.spillDir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected real session dir to be cleaned up, err=%v", err)
		}
		got, err := os.ReadFile(victimPrecious)
		if err != nil || string(got) != "intact-outside" {
			t.Fatalf("Close() followed symlink inside session dir: got=%q err=%v", string(got), err)
		}
	})

	t.Run("symlinked_leaf_file_refused_by_discard_without_touching_target", func(t *testing.T) {
		workspace := t.TempDir()
		victim := t.TempDir()
		victimLeaf := filepath.Join(victim, "precious-leaf.txt")
		if err := os.WriteFile(victimLeaf, []byte("leaf-intact"), 0o600); err != nil {
			t.Fatal(err)
		}
		spec := provider.OperationSpec{
			Provider:         "codex",
			WorkingDirectory: workspace,
			ExecutionRunRef:  "run-3458-leaf-link",
		}
		guard := newToolOutputGuard(spec, t.TempDir())
		defer guard.Close()

		spillPath := guard.writeSpillFile("snap", "payload")
		if spillPath == "" {
			t.Fatal("writeSpillFile failed")
		}
		if err := os.Remove(spillPath); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(victimLeaf, spillPath); err != nil {
			t.Fatal(err)
		}

		discardSpillFile(spillPath)

		got, err := os.ReadFile(victimLeaf)
		if err != nil || string(got) != "leaf-intact" {
			t.Fatalf("discardSpillFile modified outside symlink target: got=%q err=%v", string(got), err)
		}
		if info, err := os.Lstat(spillPath); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("expected symlinked leaf to remain refused, info=%v err=%v", info, err)
		}
	})
}

func TestOutputGuard3458BenignLifecycleDiscardAndClose(t *testing.T) {
	workspace := t.TempDir()
	spec := provider.OperationSpec{
		Provider:         "claude",
		WorkingDirectory: workspace,
		ExecutionRunRef:  "run-3458-benign",
		TaskID:           "task-3458-benign",
	}
	guard := newToolOutputGuard(spec, t.TempDir())

	masked := guard.MaskResult("browser_snapshot", newOversizedToolPayload3458(t, "benign"))
	spillPath1 := extractSpillPath3458(t, masked)
	wantPrefix := filepath.Join(workspace, "playground", ".tool-outputs")
	if !strings.HasPrefix(spillPath1, wantPrefix) {
		t.Fatalf("spillPath1 %q not under %q", spillPath1, wantPrefix)
	}
	chunk, err := guard.ReadSpill(filepath.Base(spillPath1), 0, 64)
	if err != nil || !strings.HasPrefix(string(chunk.Data), "HEAD_benign\n") {
		t.Fatalf("ReadSpill(%q) failed: chunk=%+v err=%v", spillPath1, chunk, err)
	}

	spillPath2 := guard.writeSpillFile("snap", "temporary orphan spill")
	if spillPath2 == "" {
		t.Fatal("second writeSpillFile failed")
	}
	if _, err := os.Lstat(spillPath2); err != nil {
		t.Fatalf("expected spillPath2 to exist before discard: %v", err)
	}
	discardSpillFile(spillPath2)
	if _, err := os.Lstat(spillPath2); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected discardSpillFile to delete %q, err=%v", spillPath2, err)
	}
	if _, err := guard.ReadSpill(filepath.Base(spillPath2), 0, 64); !errors.Is(err, mcpproxy.ErrSpillUnavailable) {
		t.Fatalf("expected discarded spill to be unregistered, got %v", err)
	}

	// First spill remains intact until Close().
	if _, err := os.Lstat(spillPath1); err != nil {
		t.Fatalf("expected spillPath1 to remain intact after discarding sibling: %v", err)
	}

	// Marshal failure fallback also cleans up via RemoveSpillFileConfined.
	guard.marshalFn = func(any) ([]byte, error) {
		return nil, errors.New("forced marshal error")
	}
	raw3 := newOversizedToolPayload3458(t, "marshal_fail")
	if got := guard.MaskResult("ui_exec", raw3); !bytes.Equal(got, raw3) {
		t.Fatal("expected original payload on marshal error")
	}
	entries, err := os.ReadDir(guard.spillDir)
	if err != nil {
		t.Fatalf("readdir spillDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != filepath.Base(spillPath1) {
		t.Fatalf("expected only spillPath1 to remain after marshal fallback, got %d entries", len(entries))
	}

	// Empty path discard is a safe no-op.
	discardSpillFile("")

	guard.Close()
	if _, err := os.Lstat(guard.spillDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected Close() to remove session spill dir %q, err=%v", guard.spillDir, err)
	}
	if info, err := os.Lstat(filepath.Dir(guard.spillDir)); err != nil || !info.IsDir() {
		t.Fatalf("expected parent .tool-outputs dir to remain intact, info=%v err=%v", info, err)
	}
	// Repeated Close() is idempotent.
	guard.Close()
}

func TestOutputGuard3458RemoveSpillFileConfinedEdgeCases(t *testing.T) {
	workspace := t.TempDir()
	victim := t.TempDir()
	spillDir := mcpproxy.OperationSpillDir(workspace, ".tool-outputs", "edge-cases-3458")
	if spillDir == "" {
		t.Fatal("OperationSpillDir returned empty path")
	}

	t.Run("regular_file_removed", func(t *testing.T) {
		spillPath := mcpproxy.WriteSpillFile(spillDir, "tool", "regular", 1, "regular-data", 1024)
		if spillPath == "" {
			t.Fatal("WriteSpillFile failed")
		}
		if err := mcpproxy.RemoveSpillFileConfined(spillPath); err != nil {
			t.Fatalf("RemoveSpillFileConfined(regular) failed: %v", err)
		}
		if _, err := os.Lstat(spillPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected regular file to be removed, err=%v", err)
		}
	})

	t.Run("symlinked_leaf_and_dangling_leaf_refused", func(t *testing.T) {
		outsideFile := filepath.Join(victim, "keep-leaf.txt")
		if err := os.WriteFile(outsideFile, []byte("keep-leaf"), 0o600); err != nil {
			t.Fatal(err)
		}
		liveLink := filepath.Join(spillDir, "tool-002-live.txt")
		if err := os.Symlink(outsideFile, liveLink); err != nil {
			t.Fatal(err)
		}
		if err := mcpproxy.RemoveSpillFileConfined(liveLink); err == nil {
			t.Fatal("expected error when removing live symlink leaf")
		}
		if got, err := os.ReadFile(outsideFile); err != nil || string(got) != "keep-leaf" {
			t.Fatalf("outside target modified: got=%q err=%v", string(got), err)
		}
		if info, err := os.Lstat(liveLink); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("live symlink leaf was deleted or altered: info=%v err=%v", info, err)
		}

		danglingLink := filepath.Join(spillDir, "tool-003-dangling.txt")
		if err := os.Symlink(filepath.Join(victim, "does-not-exist.txt"), danglingLink); err != nil {
			t.Fatal(err)
		}
		if err := mcpproxy.RemoveSpillFileConfined(danglingLink); err == nil {
			t.Fatal("expected error when removing dangling symlink leaf")
		}
		if info, err := os.Lstat(danglingLink); err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("dangling symlink leaf was deleted or altered: info=%v err=%v", info, err)
		}
	})

	t.Run("non_existent_paths_return_nil", func(t *testing.T) {
		if err := mcpproxy.RemoveSpillFileConfined(filepath.Join(spillDir, "tool-999-missing.txt")); err != nil {
			t.Fatalf("missing file in existing spillDir should return nil, got %v", err)
		}
		absentDir := mcpproxy.OperationSpillDir(t.TempDir(), ".tool-outputs", "never-created")
		if err := mcpproxy.RemoveSpillFileConfined(filepath.Join(absentDir, "tool-001-missing.txt")); err != nil {
			t.Fatalf("missing ancestor dirs should return nil, got %v", err)
		}
	})

	t.Run("directory_target_refused", func(t *testing.T) {
		nestedDir := filepath.Join(spillDir, "nested-dir")
		if err := os.MkdirAll(nestedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		inside := filepath.Join(nestedDir, "keep.txt")
		if err := os.WriteFile(inside, []byte("keep-dir"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := mcpproxy.RemoveSpillFileConfined(nestedDir); err == nil {
			t.Fatal("expected RemoveSpillFileConfined to refuse a directory target")
		}
		if err := mcpproxy.RemoveSpillFileConfined(spillDir); err == nil {
			t.Fatal("expected RemoveSpillFileConfined to refuse session spill directory")
		}
		if got, err := os.ReadFile(inside); err != nil || string(got) != "keep-dir" {
			t.Fatalf("directory contents damaged: got=%q err=%v", string(got), err)
		}
	})

	t.Run("invalid_paths_rejected", func(t *testing.T) {
		reg := mcpproxy.WriteSpillFile(spillDir, "tool", "keep", 4, "must-not-delete", 1024)
		if reg == "" {
			t.Fatal("WriteSpillFile failed")
		}
		sep := string(filepath.Separator)
		volRoot := filepath.VolumeName(workspace) + sep
		cases := []string{
			"",
			"   ",
			".",
			"..",
			"relative/tool-001.txt",
			volRoot,
			filepath.Join(volRoot, "root-level-file.txt"),
			reg + "/",
			reg + `\`,
			spillDir + "/.",
			spillDir + `\.`,
			spillDir + sep + ".." + sep + "escape.txt",
			reg + "\x00",
		}
		for _, bad := range cases {
			if err := mcpproxy.RemoveSpillFileConfined(bad); err == nil {
				t.Fatalf("RemoveSpillFileConfined(%q) unexpectedly succeeded", bad)
			}
		}
		if got, err := os.ReadFile(reg); err != nil || string(got) != "must-not-delete" {
			t.Fatalf("regular file damaged by invalid path calls: got=%q err=%v", string(got), err)
		}
	})

	t.Run("symlinked_ancestors_refused", func(t *testing.T) {
		levels := []struct {
			name  string
			setup func(t *testing.T, ws, outside, session string) string
		}{
			{
				name: "playground_symlink",
				setup: func(t *testing.T, ws, outside, session string) string {
					t.Helper()
					target := filepath.Join(outside, ".tool-outputs", session, "tool-001-snap.txt")
					if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(target, []byte("keep-playground"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(outside, filepath.Join(ws, "playground")); err != nil {
						t.Fatal(err)
					}
					return target
				},
			},
			{
				name: "tool_outputs_symlink",
				setup: func(t *testing.T, ws, outside, session string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, "playground"), 0o700); err != nil {
						t.Fatal(err)
					}
					target := filepath.Join(outside, session, "tool-001-snap.txt")
					if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(target, []byte("keep-tool-outputs"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(outside, filepath.Join(ws, "playground", ".tool-outputs")); err != nil {
						t.Fatal(err)
					}
					return target
				},
			},
			{
				name: "session_hash_symlink",
				setup: func(t *testing.T, ws, outside, session string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, "playground", ".tool-outputs"), 0o700); err != nil {
						t.Fatal(err)
					}
					target := filepath.Join(outside, "tool-001-snap.txt")
					if err := os.WriteFile(target, []byte("keep-session"), 0o600); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(outside, filepath.Join(ws, "playground", ".tool-outputs", session)); err != nil {
						t.Fatal(err)
					}
					return target
				},
			},
			{
				name: "dangling_tool_outputs_symlink",
				setup: func(t *testing.T, ws, outside, _ string) string {
					t.Helper()
					if err := os.MkdirAll(filepath.Join(ws, "playground"), 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(filepath.Join(outside, "does-not-exist"), filepath.Join(ws, "playground", ".tool-outputs")); err != nil {
						t.Fatal(err)
					}
					return ""
				},
			},
		}
		for _, tc := range levels {
			t.Run(tc.name, func(t *testing.T) {
				ws := t.TempDir()
				outside := t.TempDir()
				dir := mcpproxy.OperationSpillDir(ws, ".tool-outputs", "anc-"+tc.name)
				session := filepath.Base(dir)
				victimTarget := tc.setup(t, ws, outside, session)

				if err := mcpproxy.RemoveSpillFileConfined(filepath.Join(dir, "tool-001-snap.txt")); err == nil {
					t.Fatalf("RemoveSpillFileConfined(%s) unexpectedly succeeded through symlink", tc.name)
				}
				if victimTarget != "" {
					if _, err := os.Stat(victimTarget); err != nil {
						t.Fatalf("victim target %q was deleted or damaged: %v", victimTarget, err)
					}
				}
			})
		}
	})

	t.Run("remove_spill_dir_confined_rejects_invalid_and_regular_file", func(t *testing.T) {
		reg := mcpproxy.WriteSpillFile(spillDir, "tool", "notadir", 5, "regular", 1024)
		if reg == "" {
			t.Fatal("WriteSpillFile failed")
		}
		if err := mcpproxy.RemoveSpillDirConfined(""); err == nil {
			t.Fatal("RemoveSpillDirConfined empty should fail")
		}
		if err := mcpproxy.RemoveSpillDirConfined("relative/dir"); err == nil {
			t.Fatal("RemoveSpillDirConfined relative should fail")
		}
		if err := mcpproxy.RemoveSpillDirConfined(reg); err == nil {
			t.Fatal("RemoveSpillDirConfined regular file should fail")
		}
		if got, err := os.ReadFile(reg); err != nil || string(got) != "regular" {
			t.Fatalf("regular file damaged by RemoveSpillDirConfined: got=%q err=%v", string(got), err)
		}
	})
}
