package localmodels

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRelocationChecksRetainedFileAtCleanup(t *testing.T) {
	for _, mode := range []string{"unchanged", "same_size_same_time", "unreadable", "unknown_identity"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			source := writeRelocationFixture(t, root)
			target, staging := filepath.Join(root, "models"), filepath.Join(root, "copy")
			r := NewDirRelocator(source, nil, nil)
			manifest, err := r.copyTree(t.Context(), source, staging, &RelocationPreflight{FilesTotal: 2})
			if err != nil {
				t.Fatal(err)
			}
			if err := verifyTreesIdentical(t.Context(), source, staging); err != nil {
				t.Fatal(err)
			}
			if err := publishStagingDir(staging, target); err != nil {
				t.Fatal(err)
			}
			if err := verifyPublishedModels(target, manifest); err != nil {
				t.Fatal(err)
			}

			// Change only the second file after verification of the whole tree.
			const name = "model-b.bin"
			dst := filepath.Join(target, name)
			info, err := os.Stat(dst)
			if err != nil {
				t.Fatal(err)
			}
			wantTarget := "weights-b"
			switch mode {
			case "same_size_same_time":
				wantTarget = "changed-b"
				if err := os.WriteFile(dst, []byte(wantTarget), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(dst, info.ModTime(), info.ModTime()); err != nil {
					t.Fatal(err)
				}
			case "unreadable":
				if runtime.GOOS == "windows" {
					t.Skip("requires Unix file permissions")
				}
				if err := os.Chmod(dst, 0); err != nil {
					t.Fatal(err)
				}
				if _, err := os.ReadFile(dst); err == nil {
					t.Skip("test process can read mode 000")
				} else if !os.IsPermission(err) {
					t.Fatal(err)
				}
			}
			if !manifestMetadataMatches(dst, manifest[name], true) {
				t.Fatal("fixture did not preserve checked metadata")
			}
			if mode == "unknown_identity" {
				rec := manifest[name]
				rec.Destination = nil
				manifest[name] = rec
			}
			kept, err := cleanupManifestTree(source, target, manifest, false)
			if err != nil {
				t.Fatal(err)
			}
			if mode == "unreadable" {
				if err := os.Chmod(dst, info.Mode().Perm()); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := os.ReadFile(dst); err != nil || string(got) != wantTarget {
				t.Fatalf("destination changed: %q, %v", got, err)
			}
			if _, err := os.Stat(filepath.Join(source, "model-a", "model.gguf")); !os.IsNotExist(err) {
				t.Error("unchanged sibling was not cleaned")
			}
			if mode == "unchanged" {
				if _, err := os.Stat(source); !os.IsNotExist(err) || len(kept) != 0 {
					t.Fatalf("ordinary cleanup failed: %v, kept=%v", err, kept)
				}
				return
			}
			original := filepath.Join(source, name)
			if got, err := os.ReadFile(original); err != nil || string(got) != "weights-b" || len(kept) != 1 || kept[0] != original {
				t.Fatalf("lost readable original: %q, %v, kept=%v", got, err, kept)
			}
		})
	}
}

func TestRelocationCancellationKeepsOnlyNeededCopies(t *testing.T) {
	for _, mode := range []string{"normal", "changed_after_verification", "changed_during_copy"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			source := writeRelocationFixture(t, root)
			target := filepath.Join(root, "drive", "models")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			r := NewDirRelocator(source, nil, nil)
			r.job = &relocationJob{ctx: ctx, cancel: cancel}
			first := filepath.Join("model-a", "model.gguf")
			change := func() {
				if err := os.WriteFile(filepath.Join(source, first), []byte("changed-a"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if mode == "changed_after_verification" {
				// The final busy check runs between verification and the commit gate.
				r.IsBusy = func() (bool, string) {
					change()
					if !r.Cancel() {
						t.Fatal("cancel refused before commit")
					}
					return false, ""
				}
			} else {
				// The synchronous runner timestamps the progress update before opening file two.
				r.Now = func() time.Time {
					if r.job.status.CurrentFile == "model-b.bin" && ctx.Err() == nil {
						if mode == "changed_during_copy" {
							change()
						}
						cancel()
					}
					return time.Unix(1, 0)
				}
			}
			r.runCrossFilesystem(ctx, source, target, RelocationPreflight{FilesTotal: 2})
			st := r.Status()
			if st.Phase != RelocationPhaseCancelled {
				t.Fatalf("status %+v", st)
			}
			entries, err := os.ReadDir(filepath.Dir(target))
			if err != nil {
				t.Fatal(err)
			}
			if mode == "normal" {
				if len(entries) != 0 || st.Warning != "" {
					t.Fatalf("unexpected residue: %v, %q", entries, st.Warning)
				}
				return
			}
			if len(entries) != 1 || !strings.HasPrefix(entries[0].Name(), ".linger-models-staging-") {
				t.Fatalf("expected one recovery folder, got %v", entries)
			}
			stage := filepath.Join(filepath.Dir(target), entries[0].Name())
			if !strings.Contains(st.Warning, stage) {
				t.Fatalf("recovery location missing: %q", st.Warning)
			}
			if got, err := os.ReadFile(filepath.Join(stage, first)); err != nil || string(got) != "weights-a" {
				t.Fatalf("lost staged copy: %q, %v", got, err)
			}
			if got, err := os.ReadFile(filepath.Join(source, first)); err != nil || string(got) != "changed-a" {
				t.Fatalf("source edited: %q, %v", got, err)
			}
			if _, err := os.Stat(filepath.Join(stage, "model-b.bin")); !os.IsNotExist(err) {
				t.Error("unnecessary second file left behind")
			}
		})
	}
}

// Check the write boundary without relying on the scheduler or a large fixture.
type cancelOnFullStagingFile struct {
	context.Context
	afterWrite func()
}

func (c cancelOnFullStagingFile) Err() error {
	if c.Context.Err() == nil {
		c.afterWrite()
	}
	return c.Context.Err()
}

func TestRelocationCancelAtFullWriteVerifiesCopy(t *testing.T) {
	const payload = "fixture"
	for _, mode := range []string{"ordinary", "source_changed", "source_unreadable", "source_replaced", "output_replaced", "short_replacement"} {
		t.Run(mode, func(t *testing.T) {
			if runtime.GOOS == "windows" && mode != "ordinary" && mode != "source_changed" {
				t.Skip("requires Unix permissions or renaming an open file")
			}
			root := t.TempDir()
			source, target := filepath.Join(root, "source"), filepath.Join(root, "models")
			if err := os.Mkdir(source, 0o700); err != nil {
				t.Fatal(err)
			}
			original := filepath.Join(source, "a")
			write := func(path, text string) {
				t.Helper()
				if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			write(original, payload)
			wantSource, wantStaged := payload, payload
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var staged string
			hook := cancelOnFullStagingFile{ctx, func() {
				entries, err := os.ReadDir(root)
				if err != nil {
					t.Fatal(err)
				}
				for _, entry := range entries {
					if !strings.HasPrefix(entry.Name(), ".linger-models-staging-") {
						continue
					}
					path := filepath.Join(root, entry.Name(), "a")
					if info, err := os.Stat(path); err != nil || info.Size() != int64(len(payload)) {
						continue
					}
					staged = path
					cancel()
					switch mode {
					case "source_changed", "source_replaced", "output_replaced", "short_replacement":
						if strings.HasPrefix(mode, "source_") {
							path = original
						}
						before, err := os.Stat(path)
						if err != nil {
							t.Fatal(err)
						}
						if mode == "source_changed" {
							wantSource = "changed"
							write(path, wantSource)
						} else {
							if err := os.Rename(path, filepath.Join(root, "previous")); err != nil {
								t.Fatal(err)
							}
							if mode == "short_replacement" {
								wantStaged = "new"
							}
							write(path, wantStaged)
						}
						if err := os.Chtimes(path, before.ModTime(), before.ModTime()); err != nil {
							t.Fatal(err)
						}
					case "source_unreadable":
						if err := os.Chmod(original, 0); err != nil {
							t.Fatal(err)
						}
						if _, err := os.ReadFile(original); err == nil {
							t.Skip("test process can read mode 000")
						} else if !os.IsPermission(err) {
							t.Fatal(err)
						}
					}
				}
			}}
			r := NewDirRelocator(source, nil, nil)
			r.CopyBufferBytes = 3
			r.job = &relocationJob{ctx: ctx, cancel: cancel}
			pf := RelocationPreflight{FilesTotal: 1, BytesTotal: int64(len(payload))}
			r.runCrossFilesystem(hook, source, target, pf)
			st := r.Status()
			if staged == "" || st.Phase != RelocationPhaseCancelled {
				t.Fatalf("missed cancel at full write: %+v", st)
			}
			if _, err := os.Stat(target); !os.IsNotExist(err) {
				t.Fatalf("published while cancelled: %v", err)
			}
			if mode == "source_unreadable" {
				if err := os.Chmod(original, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := os.ReadFile(original); err != nil || string(got) != wantSource {
				t.Fatalf("source changed: %q %v", got, err)
			}
			if mode != "ordinary" {
				if got, err := os.ReadFile(staged); err != nil || string(got) != wantStaged || !strings.Contains(st.Warning, filepath.Dir(staged)) {
					t.Fatalf("missing retained file or recovery location: %q %v warning=%q", got, err, st.Warning)
				}
				return
			}
			r.job = &relocationJob{ctx: t.Context()}
			r.runCrossFilesystem(t.Context(), source, target, pf)
			if got, err := os.ReadFile(filepath.Join(target, "a")); err != nil || string(got) != payload || r.Status().Phase != RelocationPhaseDone {
				t.Fatalf("retry failed: %q %v %+v", got, err, r.Status())
			}
			if _, err := os.Stat(filepath.Dir(staged)); !os.IsNotExist(err) || st.Warning != "" {
				t.Fatalf("redundant staging copy after retry: %v warning=%q", err, st.Warning)
			}
		})
	}
}
