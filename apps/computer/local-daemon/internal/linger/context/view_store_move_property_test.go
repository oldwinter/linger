package lingercontext

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"

	"pgregory.net/rapid"
)

// Commit 3c1121e0f: context-view-store-moved-workspace-adoption.
func TestPropertyWorkspaceMovedAndAdopt3c1121e0f(t *testing.T) {
	t.Run("workspaceMoved_predicate", func(t *testing.T) {
		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			iterDir, err := os.MkdirTemp(baseRoot, "wm-*")
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.RemoveAll(iterDir) }()

			hashA := rapid.StringMatching(`[0-9a-f]{16}`).Draw(t, "hash_a")
			hashB := hashA
			if rapid.Bool().Draw(t, "diff_hash") {
				hashB = rapid.StringMatching(`[0-9a-f]{16}`).Draw(t, "hash_b")
			}
			leafA := rapid.SampledFrom([]string{"workspace", "workspace", "other"}).Draw(t, "leaf_a")
			leafB := rapid.SampledFrom([]string{"workspace", "workspace", "other"}).Draw(t, "leaf_b")

			var retainedPath string
			workspacePath := filepath.Join(iterDir, "new", hashB, leafB)
			switch rapid.IntRange(0, 3).Draw(t, "ret_shape") {
			case 0:
				retainedPath = ""
			case 1:
				retainedPath = workspacePath
			default:
				retainedPath = filepath.Join(iterDir, "old", hashA, leafA)
			}

			retState := rapid.SampledFrom([]string{"absent", "absent", "dir", "file"}).Draw(t, "ret_state")
			wsState := rapid.SampledFrom([]string{"dir", "dir", "absent", "file", "symlink"}).Draw(t, "ws_state")

			if retainedPath != "" && retainedPath != workspacePath && retState != "absent" {
				if err := os.MkdirAll(filepath.Dir(retainedPath), 0o700); err != nil {
					t.Fatal(err)
				}
				if retState == "dir" {
					if err := os.Mkdir(retainedPath, 0o700); err != nil {
						t.Fatal(err)
					}
				} else {
					if err := os.WriteFile(retainedPath, []byte("x"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
			}

			if wsState != "absent" {
				if err := os.MkdirAll(filepath.Dir(workspacePath), 0o700); err != nil {
					t.Fatal(err)
				}
				switch wsState {
				case "dir":
					if err := os.Mkdir(workspacePath, 0o700); err != nil {
						t.Fatal(err)
					}
				case "file":
					if err := os.WriteFile(workspacePath, []byte("x"), 0o600); err != nil {
						t.Fatal(err)
					}
				case "symlink":
					realDir := filepath.Join(iterDir, "real-target")
					if err := os.Mkdir(realDir, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := createTestDirectoryLink(realDir, workspacePath); err != nil {
						t.Fatal(err)
					}
				}
			}

			got := workspaceMoved(retainedPath, workspacePath)

			_, retStatErr := os.Lstat(retainedPath)
			wsInfo, wsStatErr := os.Lstat(workspacePath)
			want := retainedPath != "" &&
				retainedPath != workspacePath &&
				filepath.Base(retainedPath) == filepath.Base(workspacePath) &&
				filepath.Base(filepath.Dir(retainedPath)) == filepath.Base(filepath.Dir(workspacePath)) &&
				errors.Is(retStatErr, os.ErrNotExist) &&
				wsStatErr == nil && wsInfo.IsDir()

			if got != want {
				t.Fatalf("workspaceMoved(%q [%s], %q [%s]) = %v, want %v",
					retainedPath, retState, workspacePath, wsState, got, want)
			}
		})
	})

	t.Run("adoptMovedWorkspace_preserves_claims_or_noop", func(t *testing.T) {
		baseRoot := t.TempDir()
		rapid.Check(t, func(t *rapid.T) {
			iterDir, err := os.MkdirTemp(baseRoot, "adopt-*")
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = os.RemoveAll(iterDir) }()

			ctxKey := "ctx-" + rapid.StringMatching(`[a-z0-9_-]{4,20}`).Draw(t, "ctx_key")
			oldRoot := filepath.Join(iterDir, "before", "views")
			newRoot := filepath.Join(iterDir, "after", "views")
			wantWS := contextWorkspace(newRoot, ctxKey)

			// Build arbitrary retained file claims in View.Mappings.
			nFiles := rapid.IntRange(1, 5).Draw(t, "n_files")
			files := make([]FileInput, nFiles)
			for i := range nFiles {
				body := []byte(rapid.StringMatching(`[a-z0-9 ]{1,32}`).Draw(t, fmt.Sprintf("body_%d", i)))
				sum := sha256.Sum256(body)
				files[i] = FileInput{
					RelativePath: fmt.Sprintf("file_%d.md", i),
					MediaType:    "text/markdown",
					SizeBytes:    int64(len(body)),
					SHA256:       hex.EncodeToString(sum[:]),
				}
			}
			record := ViewRecord{
				View: View{
					TenantID:            "tenant-1",
					AgentID:             "agent-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					Mappings: []Mapping{{
						Kind:       "memory",
						TargetPath: "memory",
						Access:     "read_only",
						Files:      files,
					}},
				},
				WorkspacePath: contextWorkspace(oldRoot, ctxKey),
			}

			shouldMove := rapid.Bool().Draw(t, "should_move")
			if shouldMove {
				if err := os.MkdirAll(wantWS, 0o700); err != nil {
					t.Fatal(err)
				}
			} else {
				// Make workspaceMoved false via one of three failure conditions.
				switch rapid.IntRange(0, 2).Draw(t, "nomove_reason") {
				case 0:
					// Retained path still exists.
					if err := os.MkdirAll(record.WorkspacePath, 0o700); err != nil {
						t.Fatal(err)
					}
					if err := os.MkdirAll(wantWS, 0o700); err != nil {
						t.Fatal(err)
					}
				case 1:
					// Same path already.
					record.WorkspacePath = wantWS
					if err := os.MkdirAll(wantWS, 0o700); err != nil {
						t.Fatal(err)
					}
				default:
					// New workspace does not exist.
				}
			}

			store := &ViewStore{root: newRoot}
			adopted, moved, err := store.adoptMovedWorkspace(record)
			if err != nil {
				t.Fatalf("adoptMovedWorkspace err=%v", err)
			}
			if moved != shouldMove {
				t.Fatalf("adoptMovedWorkspace moved=%v, want %v", moved, shouldMove)
			}
			if shouldMove {
				if adopted.WorkspacePath != wantWS {
					t.Fatalf("adopted.WorkspacePath=%q, want %q", adopted.WorkspacePath, wantWS)
				}
				if !reflect.DeepEqual(adopted.View, record.View) {
					t.Fatalf("adoptMovedWorkspace altered retained View claims")
				}
			} else if !reflect.DeepEqual(adopted, record) {
				t.Fatalf("non-moved adoptMovedWorkspace mutated record")
			}
		})
	})

	t.Run("ensure_adopts_moved_workspace_without_fetching", func(t *testing.T) {
		content := newTestContent(t)
		baseRoot := t.TempDir()
		dbPath := filepath.Join(baseRoot, "views.sqlite")
		oldRoot := filepath.Join(baseRoot, "before", "views")
		newRoot := filepath.Join(baseRoot, "after", "views")
		if err := os.MkdirAll(newRoot, 0o700); err != nil {
			t.Fatal(err)
		}
		store, err := OpenViewStore(dbPath, newRoot, nil)
		if err != nil {
			t.Fatal(err)
		}
		store.logger = slog.New(slog.NewTextHandler(io.Discard, nil))
		defer func() {
			_ = store.Close()
			makeWritable(newRoot)
		}()

		iter := 0
		rapid.Check(t, func(rt *rapid.T) {
			iter++
			ctxKey := fmt.Sprintf("ctx-%d-%s", iter, rapid.StringMatching(`[a-z0-9]{3,8}`).Draw(rt, "k"))
			fileName := rapid.StringMatching(`[a-z]{2,8}`).Draw(rt, "fn") + ".md"
			body := []byte(rapid.StringMatching(`[A-Za-z0-9 _-]{1,40}`).Draw(rt, "body") + "\n")
			fSum := sha256.Sum256(body)
			vSum := sha256.Sum256([]byte(ctxKey + fileName + string(body)))
			digest := hex.EncodeToString(vSum[:])

			oldWS := contextWorkspace(oldRoot, ctxKey)
			newWS := contextWorkspace(newRoot, ctxKey)

			// Seed the moved workspace on disk at newWS (oldWS is absent) and retain oldWS in SQLite.
			memDir := filepath.Join(newWS, "memory")
			if err := os.MkdirAll(memDir, 0o700); err != nil {
				rt.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(memDir, fileName), body, 0o400); err != nil {
				rt.Fatal(err)
			}
			req := testRequest(ctxKey, digest)
			retained := ViewRecord{
				View: View{
					TenantID:            req.TenantID,
					RunnerID:            req.RunnerID,
					AgentID:             req.AgentID,
					WorkspaceGrantID:    req.WorkspaceGrantID,
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   req.RuntimeInstanceID,
					ViewDigest:          digest,
					Mappings: []Mapping{{
						Kind:       "memory",
						TargetPath: "memory",
						Access:     "read_only",
						Files: []FileInput{{
							RelativePath: fileName,
							MediaType:    "text/markdown",
							SizeBytes:    int64(len(body)),
							SHA256:       hex.EncodeToString(fSum[:]),
						}},
					}},
				},
				WorkspacePath: oldWS,
			}
			store.mu.Lock()
			writeErr := store.write(context.Background(), retained)
			store.mu.Unlock()
			if writeErr != nil {
				rt.Fatalf("seed retained view: %v", writeErr)
			}
			content.takeRequests()

			adopted, err := store.Ensure(context.Background(), req, ContentSource{ContentURL: content.url()})
			if err != nil {
				rt.Fatalf("Ensure after move: %v", err)
			}
			if adopted.WorkspacePath != newWS {
				rt.Fatalf("adopted.WorkspacePath=%q, want %q", adopted.WorkspacePath, newWS)
			}
			if reqs := content.takeRequests(); len(reqs) != 0 {
				rt.Fatalf("Ensure after move made unexpected content requests: %v", reqs)
			}
			gotBody, err := os.ReadFile(filepath.Join(newWS, "memory", fileName))
			if err != nil || string(gotBody) != string(body) {
				rt.Fatalf("retained file mismatch: got %q err=%v, want %q", string(gotBody), err, string(body))
			}
			var storedPath string
			if err := store.db.QueryRow(`SELECT workspace_path FROM context_views_v3 WHERE execution_context_key=?`, ctxKey).Scan(&storedPath); err != nil || storedPath != newWS {
				rt.Fatalf("SQLite workspace_path=%q err=%v, want %q", storedPath, err, newWS)
			}
		})
	})
}

// Commit 3c1121e0f: context-workspace-moved-link-repair-confinement.
func TestPropertyRepairMovedWorkspaceLinksConfinement3c1121e0f(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX file and directory symlink fixture")
	}
	baseRoot := t.TempDir()

	rapid.Check(t, func(t *rapid.T) {
		iterDir, err := os.MkdirTemp(baseRoot, "rep-*")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.RemoveAll(iterDir) }()

		retainedWS := filepath.Join(iterDir, "old", "abc123", "workspace")
		adoptedWS := filepath.Join(iterDir, "new", "abc123", "workspace")
		outsideDir := filepath.Join(iterDir, "outside")
		if err := os.MkdirAll(adoptedWS, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(outsideDir, 0o700); err != nil {
			t.Fatal(err)
		}
		// Create a real file/dir outside that resolving links may point to.
		outsideExistingDir := filepath.Join(outsideDir, "existing-dir")
		if err := os.Mkdir(outsideExistingDir, 0o700); err != nil {
			t.Fatal(err)
		}
		outsideExistingFile := filepath.Join(outsideDir, "existing-file.txt")
		if err := os.WriteFile(outsideExistingFile, []byte("ext"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Create counterpart targets (dirs and files) under adoptedWS.
		nTargets := rapid.IntRange(1, 4).Draw(t, "n_targets")
		targetRels := make([]string, nTargets)
		targetIsDir := make([]bool, nTargets)
		for i := range nTargets {
			sub := rapid.SampledFrom([]string{".agents", "skills", "nested/sub", "data"}).Draw(t, fmt.Sprintf("sub_%d", i))
			name := fmt.Sprintf("t%d", i)
			rel := filepath.Join(sub, name)
			full := filepath.Join(adoptedWS, rel)
			isDir := rapid.Bool().Draw(t, fmt.Sprintf("isdir_%d", i))
			if isDir {
				if err := os.MkdirAll(full, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(full, "marker.txt"), []byte(rel), 0o600); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(full, []byte(rel), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			targetRels[i] = rel
			targetIsDir[i] = isDir
		}

		type linkExpectation struct {
			linkPath    string
			origTarget  string
			wantTarget  string
			shouldPoint bool // true if link should be re-pointed under adoptedWS
			isDir       bool
		}
		var links []linkExpectation

		nLinks := rapid.IntRange(2, 10).Draw(t, "n_links")
		for i := range nLinks {
			linkDir := filepath.Join(adoptedWS, rapid.SampledFrom([]string{"links", ".claude", "deep/dir"}).Draw(t, fmt.Sprintf("ld_%d", i)))
			if err := os.MkdirAll(linkDir, 0o700); err != nil {
				t.Fatal(err)
			}
			linkPath := filepath.Join(linkDir, fmt.Sprintf("lnk_%d", i))

			var target string
			var wantTarget string
			var shouldPoint bool
			var isDir bool

			switch rapid.IntRange(0, 6).Draw(t, fmt.Sprintf("lkind_%d", i)) {
			case 0, 1:
				// Dangling link targeting strictly inside retainedWS WITH existing counterpart under adoptedWS.
				idx := rapid.IntRange(0, nTargets-1).Draw(t, fmt.Sprintf("tidx_%d", i))
				rel := targetRels[idx]
				target = filepath.Join(retainedWS, rel)
				wantTarget = filepath.Join(adoptedWS, rel)
				shouldPoint = true
				isDir = targetIsDir[idx]
			case 2:
				// Dangling link targeting inside retainedWS WITHOUT a counterpart under adoptedWS -> untouched.
				target = filepath.Join(retainedWS, "missing", fmt.Sprintf("gone_%d", i))
				wantTarget = target
			case 3:
				// Already-resolving link pointing to outside existing dir/file -> untouched.
				if rapid.Bool().Draw(t, fmt.Sprintf("ext_dir_%d", i)) {
					target = outsideExistingDir
				} else {
					target = outsideExistingFile
				}
				wantTarget = target
			case 4:
				// Already-resolving link pointing directly to adoptedWS counterpart -> untouched.
				idx := rapid.IntRange(0, nTargets-1).Draw(t, fmt.Sprintf("res_idx_%d", i))
				target = filepath.Join(adoptedWS, targetRels[idx])
				wantTarget = target
			case 5:
				// Dangling link targeting outside retainedWS -> untouched.
				target = filepath.Join(outsideDir, "absent", fmt.Sprintf("x_%d", i))
				wantTarget = target
			default:
				// Dangling link targeting retainedWS itself (relative == ".") or escaping via ".." -> untouched.
				if rapid.Bool().Draw(t, fmt.Sprintf("self_root_%d", i)) {
					target = retainedWS
				} else {
					target = retainedWS + "/../outside-escape/secret"
				}
				wantTarget = target
			}

			if err := os.Symlink(target, linkPath); err != nil {
				t.Fatal(err)
			}
			links = append(links, linkExpectation{
				linkPath:    linkPath,
				origTarget:  target,
				wantTarget:  wantTarget,
				shouldPoint: shouldPoint,
				isDir:       isDir,
			})
		}

		if err := repairMovedWorkspaceLinks(retainedWS, adoptedWS); err != nil {
			t.Fatalf("repairMovedWorkspaceLinks failed: %v", err)
		}

		for _, exp := range links {
			gotTarget, err := os.Readlink(exp.linkPath)
			if err != nil {
				t.Fatalf("Readlink(%q) failed: %v", exp.linkPath, err)
			}
			if exp.shouldPoint {
				if filepath.Clean(gotTarget) != filepath.Clean(exp.wantTarget) {
					t.Fatalf("repaired link %q target = %q, want %q", exp.linkPath, gotTarget, exp.wantTarget)
				}
				info, statErr := os.Stat(exp.linkPath)
				if statErr != nil || info.IsDir() != exp.isDir {
					t.Fatalf("repaired link %q does not resolve to expected counterpart (err=%v isDir=%v wantDir=%v)",
						exp.linkPath, statErr, info != nil && info.IsDir(), exp.isDir)
				}
			} else {
				if gotTarget != exp.origTarget {
					t.Fatalf("link %q should NOT have been modified: got %q, want original %q",
						exp.linkPath, gotTarget, exp.origTarget)
				}
			}
		}
	})
}
