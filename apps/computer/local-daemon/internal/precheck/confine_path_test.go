package precheck

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVerifyConfinedSegmentsAndEvalMissingTailSimulatedWindows11Matrix(t *testing.T) {
	t.Parallel()

	outer := t.TempDir()
	grant := filepath.Join(outer, "workspace")
	subDir := filepath.Join(grant, "subdir")
	juncOut := filepath.Join(grant, "juncout")
	nestedJuncOut := filepath.Join(subDir, "juncout")
	for _, dir := range []string{subDir, juncOut, nestedJuncOut} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	for _, file := range []string{
		filepath.Join(grant, "README.md"),
		filepath.Join(grant, "hl_env.json"),
		filepath.Join(grant, "zero_links.json"),
		filepath.Join(grant, "access_denied.json"),
		filepath.Join(grant, "path_not_found_err.json"),
		filepath.Join(juncOut, "secret.json"),
		filepath.Join(nestedJuncOut, "secret.json"),
		filepath.Join(subDir, "notes.json"),
	} {
		if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
			t.Fatalf("write %s: %v", file, err)
		}
	}

	resolvedRoot, err := resolveGrantRoot(grant)
	if err != nil {
		t.Fatalf("resolveGrantRoot: %v", err)
	}
	resSub := filepath.Join(resolvedRoot, "subdir")
	resJuncOut := filepath.Join(resolvedRoot, "juncout")
	resJuncOutSecret := filepath.Join(resJuncOut, "secret.json")
	resJuncOutMissing := filepath.Join(resJuncOut, "does_not_exist.json")
	resNestedJunc := filepath.Join(resSub, "juncout")
	resNestedJuncSecret := filepath.Join(resNestedJunc, "secret.json")
	resReadme := filepath.Join(resolvedRoot, "README.md")
	resReadmeChild := filepath.Join(resReadme, "child.txt")
	resHLEnv := filepath.Join(resolvedRoot, "hl_env.json")
	resZeroLinks := filepath.Join(resolvedRoot, "zero_links.json")
	resAccessDenied := filepath.Join(resolvedRoot, "access_denied.json")
	resPathNotFoundErr := filepath.Join(resolvedRoot, "path_not_found_err.json")

	// Simulate Windows 11 Build 26200 / Go 1.27.5 exact behavior:
	// - filepath.EvalSymlinks(juncout) returns juncout unchanged with err == nil.
	// - filepath.EvalSymlinks(juncout/secret.json) returns ERROR_PATH_NOT_FOUND (os.ErrNotExist).
	// - filepath.EvalSymlinks(README.md/child.txt) returns ERROR_PATH_NOT_FOUND (os.ErrNotExist).
	// - inspectNoFollow opens reparse points without following and returns
	//   isReparse=true, linkCount from GetFileInformationByHandle, and fails
	//   closed on ERROR_PATH_NOT_FOUND / ERROR_ACCESS_DENIED.
	simWinFS := confineFS{
		rejectSymlinks:       true,
		checkWindowsDotSpace: true,
		evalSymlinks: func(p string) (string, error) {
			clean := filepath.Clean(p)
			switch clean {
			case resJuncOut:
				return resJuncOut, nil
			case resNestedJunc:
				return resNestedJunc, nil
			case resJuncOutSecret, resJuncOutMissing, resNestedJuncSecret, resReadmeChild:
				return "", os.ErrNotExist
			default:
				return filepath.EvalSymlinks(p)
			}
		},
		stat: os.Stat,
		inspectNoFollow: func(p string) (confinePathEntry, error) {
			clean := filepath.Clean(p)
			switch clean {
			case resJuncOut, resNestedJunc:
				return confinePathEntry{exists: true, isReparse: true, isDir: true, linkCount: 1}, nil
			case resHLEnv:
				return confinePathEntry{exists: true, isDir: false, linkCount: 2}, nil
			case resZeroLinks:
				return confinePathEntry{exists: true, isDir: false, linkCount: 0}, nil
			case resAccessDenied:
				return confinePathEntry{}, errors.New("ERROR_ACCESS_DENIED")
			case resPathNotFoundErr:
				return confinePathEntry{}, errors.New("ERROR_PATH_NOT_FOUND")
			case resSub:
				return confinePathEntry{exists: true, isDir: true, linkCount: 4}, nil
			}
			info, statErr := os.Lstat(clean)
			if statErr != nil {
				if errors.Is(statErr, os.ErrNotExist) {
					return confinePathEntry{exists: false}, nil
				}
				return confinePathEntry{}, statErr
			}
			return confinePathEntry{exists: true, isDir: info.IsDir(), linkCount: 1}, nil
		},
	}

	rejectedRels := []struct {
		name        string
		rel         string
		wantContain string
	}{
		{"juncout_direct", "juncout", "reparse"},
		{"juncout_secret", "juncout/secret.json", "reparse"},
		{"juncout_missing_tail", "juncout/does_not_exist.json", "reparse"},
		{"nested_juncout_direct", "subdir/juncout", "reparse"},
		{"nested_juncout_secret", "subdir/juncout/secret.json", "reparse"},
		{"juncout_trailing_dot", "juncout.", "trailing dot or space"},
		{"juncout_trailing_space", "juncout ", "trailing dot or space"},
		{"juncout_trailing_dot_child", "juncout./secret.json", "trailing dot or space"},
		{"subdir_trailing_dot_nested_juncout", "subdir./juncout/secret.json", "trailing dot or space"},
		{"dots_only_segment", "...", "trailing dot or space"},
		{"hardlink_dotenv", "hl_env.json", "hardlink"},
		{"hardlink_trailing_dot", "hl_env.json.", "trailing dot or space"},
		{"zero_link_file", "zero_links.json", "link count"},
		{"access_denied_error", "access_denied.json", "ERROR_ACCESS_DENIED"},
		{"path_not_found_error", "path_not_found_err.json", "ERROR_PATH_NOT_FOUND"},
		{"nondir_intermediate", "README.md/child.txt", "non-directory"},
		{"nondir_trailing_dot_intermediate", "README.md./child.txt", "trailing dot or space"},
	}

	for _, tc := range rejectedRels {
		t.Run("segments_reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			err := verifyConfinedSegmentsWithFS(resolvedRoot, tc.rel, simWinFS)
			if err == nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q) succeeded unexpectedly", tc.rel)
			}
			if !strings.Contains(strings.ToLower(err.Error()), strings.ToLower(tc.wantContain)) {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q) err = %q, want substring %q", tc.rel, err.Error(), tc.wantContain)
			}
		})
	}

	// evalSymlinksWithMissingTailWithFS must ALSO independently reject unresolved
	// junctions, children beneath junctions, and non-directory intermediates.
	for _, tc := range []struct {
		name   string
		target string
	}{
		{"juncout_direct", resJuncOut},
		{"juncout_secret", resJuncOutSecret},
		{"juncout_missing_tail", resJuncOutMissing},
		{"nested_juncout_secret", resNestedJuncSecret},
		{"nondir_intermediate", resReadmeChild},
	} {
		t.Run("eval_missing_tail_reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if resolved, evalErr := evalSymlinksWithMissingTailWithFS(resolvedRoot, tc.target, simWinFS); evalErr == nil {
				t.Fatalf("evalSymlinksWithMissingTailWithFS(%q) = %q, nil; want error", tc.name, resolved)
			}
		})
	}

	// Benign files, directories (even with linkCount > 1), root ".", and missing
	// files/nested tails under real verified directories remain allowed.
	for _, safeRel := range []string{
		".",
		"README.md",
		"subdir",
		"subdir/notes.json",
		"missing.txt",
		"subdir/missing_dir/future.txt",
	} {
		t.Run("allow/"+safeRel, func(t *testing.T) {
			t.Parallel()
			if err := verifyConfinedSegmentsWithFS(resolvedRoot, safeRel, simWinFS); err != nil {
				t.Fatalf("verifyConfinedSegmentsWithFS(%q) rejected benign path: %v", safeRel, err)
			}
			target := filepath.Join(resolvedRoot, filepath.FromSlash(safeRel))
			if _, err := evalSymlinksWithMissingTailWithFS(resolvedRoot, target, simWinFS); err != nil {
				t.Fatalf("evalSymlinksWithMissingTailWithFS(%q) rejected benign path: %v", safeRel, err)
			}
		})
	}
}
