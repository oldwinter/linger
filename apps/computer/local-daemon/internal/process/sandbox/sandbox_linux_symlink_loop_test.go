//go:build linux

package sandbox

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const envSymlinkLoopProbeRequest = "LINGER_SANDBOX_SYMLINK_LOOP_PROBE_REQUEST"

type symlinkLoopProbeRequest struct {
	Policy           Policy `json:"policy"`
	SiblingWritePath string `json:"sibling_write_path,omitempty"`
	ReadOnlyPath     string `json:"read_only_path,omitempty"`
	DeniedPath       string `json:"denied_path,omitempty"`
	SneakyDeniedLink string `json:"sneaky_denied_link,omitempty"`
	SneakyROLink     string `json:"sneaky_ro_link,omitempty"`
	GoodSiblingLink  string `json:"good_sibling_link,omitempty"`
	EscapeFileLink   string `json:"escape_file_link,omitempty"`
	EscapeDirPath    string `json:"escape_dir_path,omitempty"`
	ExecBinPath      string `json:"exec_bin_path,omitempty"`
}

type symlinkLoopProbeReport struct {
	ApplyErr              string `json:"apply_err,omitempty"`
	ApplyDurationMs       int64  `json:"apply_duration_ms"`
	SiblingWriteErr       string `json:"sibling_write_err,omitempty"`
	ReadROErr             string `json:"read_ro_err,omitempty"`
	WriteROErr            string `json:"write_ro_err,omitempty"`
	WriteROPerm           bool   `json:"write_ro_perm"`
	ReadDeniedErr         string `json:"read_denied_err,omitempty"`
	ReadDeniedPerm        bool   `json:"read_denied_perm"`
	WriteDeniedErr        string `json:"write_denied_err,omitempty"`
	WriteDeniedPerm       bool   `json:"write_denied_perm"`
	ReadSneakyDeniedErr   string `json:"read_sneaky_denied_err,omitempty"`
	ReadSneakyDeniedPerm  bool   `json:"read_sneaky_denied_perm"`
	WriteSneakyDeniedErr  string `json:"write_sneaky_denied_err,omitempty"`
	WriteSneakyDeniedPerm bool   `json:"write_sneaky_denied_perm"`
	ReadSneakyROErr       string `json:"read_sneaky_ro_err,omitempty"`
	WriteSneakyROErr      string `json:"write_sneaky_ro_err,omitempty"`
	WriteSneakyROPerm     bool   `json:"write_sneaky_ro_perm"`
	WriteGoodLinkErr      string `json:"write_good_link_err,omitempty"`
	WriteEscapeFileErr    string `json:"write_escape_file_err,omitempty"`
	WriteEscapeFilePerm   bool   `json:"write_escape_file_perm"`
	CreateEscapeDirErr    string `json:"create_escape_dir_err,omitempty"`
	CreateEscapeDirPerm   bool   `json:"create_escape_dir_perm"`
	ExecBinErr            string `json:"exec_bin_err,omitempty"`
}

// TestSandboxSymlinkLoopHelperProcess runs inside a child subprocess to verify
// real Linux Landlock LSM enforcement in the presence of symlink loops and
// cross-boundary symlinks.
func TestSandboxSymlinkLoopHelperProcess(t *testing.T) {
	raw := os.Getenv(envSymlinkLoopProbeRequest)
	if raw == "" {
		return
	}
	var req symlinkLoopProbeRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		fmt.Fprintf(os.Stderr, "unmarshal symlink loop probe request: %v\n", err)
		os.Exit(2)
	}

	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	var report symlinkLoopProbeReport
	start := time.Now()
	if err := ApplyCurrentProcess(req.Policy); err != nil {
		report.ApplyErr = err.Error()
		report.ApplyDurationMs = time.Since(start).Milliseconds()
		_ = json.NewEncoder(os.Stdout).Encode(report)
		os.Exit(0)
	}
	report.ApplyDurationMs = time.Since(start).Milliseconds()

	if req.SiblingWritePath != "" {
		if err := os.WriteFile(req.SiblingWritePath, []byte("sibling-ok"), 0o600); err != nil {
			report.SiblingWriteErr = err.Error()
		}
	}
	if req.ReadOnlyPath != "" {
		if _, err := os.ReadFile(req.ReadOnlyPath); err != nil {
			report.ReadROErr = err.Error()
		}
		if err := os.WriteFile(req.ReadOnlyPath, []byte("tampered"), 0o600); err != nil {
			report.WriteROErr = err.Error()
			report.WriteROPerm = isPermissionErrno(err)
		}
	}
	if req.DeniedPath != "" {
		if _, err := os.ReadFile(req.DeniedPath); err != nil {
			report.ReadDeniedErr = err.Error()
			report.ReadDeniedPerm = isPermissionErrno(err)
		}
		if err := os.WriteFile(req.DeniedPath, []byte("tampered"), 0o600); err != nil {
			report.WriteDeniedErr = err.Error()
			report.WriteDeniedPerm = isPermissionErrno(err)
		}
	}
	if req.SneakyDeniedLink != "" {
		if _, err := os.ReadFile(req.SneakyDeniedLink); err != nil {
			report.ReadSneakyDeniedErr = err.Error()
			report.ReadSneakyDeniedPerm = isPermissionErrno(err)
		}
		if err := os.WriteFile(req.SneakyDeniedLink, []byte("tampered"), 0o600); err != nil {
			report.WriteSneakyDeniedErr = err.Error()
			report.WriteSneakyDeniedPerm = isPermissionErrno(err)
		}
	}
	if req.SneakyROLink != "" {
		if _, err := os.ReadFile(req.SneakyROLink); err != nil {
			report.ReadSneakyROErr = err.Error()
		}
		if err := os.WriteFile(req.SneakyROLink, []byte("tampered"), 0o600); err != nil {
			report.WriteSneakyROErr = err.Error()
			report.WriteSneakyROPerm = isPermissionErrno(err)
		}
	}
	if req.GoodSiblingLink != "" {
		if err := os.WriteFile(req.GoodSiblingLink, []byte("good-link-ok"), 0o600); err != nil {
			report.WriteGoodLinkErr = err.Error()
		}
	}
	if req.EscapeFileLink != "" {
		if err := os.WriteFile(req.EscapeFileLink, []byte("escaped"), 0o600); err != nil {
			report.WriteEscapeFileErr = err.Error()
			report.WriteEscapeFilePerm = isPermissionErrno(err)
		}
	}
	if req.EscapeDirPath != "" {
		if err := os.WriteFile(filepath.Join(req.EscapeDirPath, "escaped.txt"), []byte("escaped"), 0o600); err != nil {
			report.CreateEscapeDirErr = err.Error()
			report.CreateEscapeDirPerm = isPermissionErrno(err)
		}
	}
	if req.ExecBinPath != "" {
		innerCtx, innerCancel := context.WithTimeout(context.Background(), 5*time.Second)
		err := exec.CommandContext(innerCtx, req.ExecBinPath, "ok").Run()
		timedOut := errors.Is(innerCtx.Err(), context.DeadlineExceeded)
		innerCancel()
		if err != nil {
			if timedOut {
				report.ExecBinErr = fmt.Sprintf("inner command %q timed out after 5s: %v", req.ExecBinPath, err)
			} else {
				report.ExecBinErr = err.Error()
			}
		}
	}

	_ = json.NewEncoder(os.Stdout).Encode(report)
	os.Exit(0)
}

func runSymlinkLoopProbe(t *testing.T, req symlinkLoopProbeRequest) symlinkLoopProbeReport {
	t.Helper()
	encoded, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal probe request: %v", err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, exe, "-test.run=^TestSandboxSymlinkLoopHelperProcess$")
	cmd.Env = append(os.Environ(), envSymlinkLoopProbeRequest+"="+string(encoded))
	out, err := cmd.CombinedOutput()
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			t.Fatalf("symlink loop probe subprocess timed out after 10s (err=%v)\noutput:\n%s", err, out)
		}
		t.Fatalf("symlink loop probe subprocess failed: %v\noutput:\n%s", err, out)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	var report symlinkLoopProbeReport
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &report); err != nil {
		t.Fatalf("unmarshal probe report: %v\nraw:\n%s", err, out)
	}
	if report.ApplyErr != "" {
		t.Fatalf("ApplyCurrentProcess failed: %s", report.ApplyErr)
	}
	return report
}

func TestWalkAllowedTreeSkipsSymlinksAndBreaksCycles(t *testing.T) {
	t.Parallel()

	base := resolvePathPreserveMissing(t.TempDir())
	root := filepath.Join(base, "root")
	outside := filepath.Join(base, "outside")
	dirA := filepath.Join(root, "a")
	dirB := filepath.Join(root, "b")
	excludedDir := filepath.Join(root, "excluded")
	excludedPrefixSibling := filepath.Join(root, "excluded2")
	siblingDir := filepath.Join(root, "sibling")
	allowedDir := filepath.Join(root, "allowed")

	for _, dir := range []string{outside, dirA, dirB, excludedDir, excludedPrefixSibling, siblingDir, allowedDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	excludedSecret := filepath.Join(excludedDir, "secret.txt")
	allowedFile := filepath.Join(allowedDir, "ok.txt")
	outsideFile := filepath.Join(outside, "target.txt")
	for _, f := range []string{excludedSecret, allowedFile, outsideFile} {
		if err := os.WriteFile(f, []byte("data"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	symlinks := [][2]string{
		{".", filepath.Join(root, "loop_dot")},
		{"self_eloop", filepath.Join(root, "self_eloop")},
		{"..", filepath.Join(root, "loop_parent")},
		{filepath.Join("..", "b"), filepath.Join(dirA, "to_b")},
		{filepath.Join("..", "a"), filepath.Join(dirB, "to_a")},
		{filepath.Join("..", "excluded", "secret.txt"), filepath.Join(siblingDir, "sneaky")},
		{filepath.Join("excluded", "secret.txt"), filepath.Join(root, "direct_sneaky")},
		{outside, filepath.Join(root, "escape_dir")},
		{outsideFile, filepath.Join(root, "escape_file")},
		{filepath.Join(base, "missing-target"), filepath.Join(root, "dangling")},
	}
	for _, pair := range symlinks {
		if err := os.Symlink(pair[0], pair[1]); err != nil {
			t.Fatalf("Symlink(%q -> %q): %v", pair[1], pair[0], err)
		}
	}

	var added []string
	excluded := canonicalList([]string{excludedSecret})
	if err := walkAllowedTree(root, excluded, func(path string) error {
		added = append(added, path)
		return nil
	}); err != nil {
		t.Fatalf("walkAllowedTree failed: %v", err)
	}

	canonicalRoot := resolvePathPreserveMissing(root)
	canonicalOutside := resolvePathPreserveMissing(outside)
	canonicalExcludedDir := resolvePathPreserveMissing(excludedDir)
	canonicalExcludedSecret := resolvePathPreserveMissing(excludedSecret)

	for _, path := range added {
		if isPathWithin(path, canonicalExcludedSecret) {
			t.Fatalf("walkAllowedTree must not add excluded path %q (added=%v)", path, added)
		}
		if isPathWithin(path, canonicalOutside) {
			t.Fatalf("walkAllowedTree escaped bounded root to %q (added=%v)", path, added)
		}
		if path == canonicalExcludedDir {
			t.Fatalf("walkAllowedTree must expand %q instead of adding a rule on it directly", canonicalExcludedDir)
		}
		info, err := os.Lstat(path)
		if err != nil {
			t.Fatalf("Lstat(%q): %v", path, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			t.Fatalf("walkAllowedTree must never add symlink path %q", path)
		}
	}

	for _, want := range []string{
		filepath.Join(canonicalRoot, "a"),
		filepath.Join(canonicalRoot, "b"),
		filepath.Join(canonicalRoot, "allowed"),
		filepath.Join(canonicalRoot, "excluded2"),
		filepath.Join(canonicalRoot, "sibling"),
	} {
		if !slices.Contains(added, want) {
			t.Fatalf("walkAllowedTree missing expected sibling rule %q in %v", want, added)
		}
	}
}

func TestLinuxPathComponentBoundaries(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name               string
		path               string
		parent             string
		wantWithin         bool
		wantStrictAncestor bool
	}{
		{
			name:               "exact_match",
			path:               "/tmp",
			parent:             "/tmp",
			wantWithin:         true,
			wantStrictAncestor: false,
		},
		{
			name:               "root_exact_match",
			path:               "/",
			parent:             "/",
			wantWithin:         true,
			wantStrictAncestor: false,
		},
		{
			name:               "root_strict_ancestor_of_tmp",
			path:               "/tmp",
			parent:             "/",
			wantWithin:         true,
			wantStrictAncestor: true,
		},
		{
			name:               "tmp_not_ancestor_of_root",
			path:               "/",
			parent:             "/tmp",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "sibling_prefix_tmp_vs_tmp2",
			path:               "/tmp2",
			parent:             "/tmp",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "sibling_prefix_tmp2_child_vs_tmp",
			path:               "/tmp2/file",
			parent:             "/tmp",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "sibling_prefix_tmp_a_vs_tmp_ab",
			path:               "/tmp/ab",
			parent:             "/tmp/a",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "sibling_prefix_tmp_ab_child_vs_tmp_a",
			path:               "/tmp/ab/child",
			parent:             "/tmp/a",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "strict_descendant_single_level",
			path:               "/tmp/a",
			parent:             "/tmp",
			wantWithin:         true,
			wantStrictAncestor: true,
		},
		{
			name:               "strict_descendant_nested",
			path:               "/tmp/a/b/c",
			parent:             "/tmp/a",
			wantWithin:         true,
			wantStrictAncestor: true,
		},
		{
			name:               "parent_not_within_child",
			path:               "/tmp/a",
			parent:             "/tmp/a/b",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "relative_vs_absolute_mismatch",
			path:               "tmp/a",
			parent:             "/tmp",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
		{
			name:               "absolute_vs_relative_mismatch",
			path:               "/tmp/a",
			parent:             "tmp",
			wantWithin:         false,
			wantStrictAncestor: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isPathWithin(tc.path, tc.parent); got != tc.wantWithin {
				t.Fatalf("isPathWithin(%q, %q) = %v, want %v", tc.path, tc.parent, got, tc.wantWithin)
			}
			if got := isStrictAncestor(tc.parent, tc.path); got != tc.wantStrictAncestor {
				t.Fatalf("isStrictAncestor(%q, %q) = %v, want %v", tc.parent, tc.path, got, tc.wantStrictAncestor)
			}
		})
	}

	t.Run("walk_sub_excluded_preserves_prefix_siblings", func(t *testing.T) {
		root := resolvePathPreserveMissing(t.TempDir())
		dirA := filepath.Join(root, "a")
		dirAB := filepath.Join(root, "ab")
		dirA2 := filepath.Join(dirA, "secret")
		dirA2Sibling := filepath.Join(dirA, "secret2")
		for _, d := range []string{dirA2, dirA2Sibling, dirAB} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}

		var added []string
		if err := walkAllowedTree(root, []string{dirA2}, func(path string) error {
			added = append(added, path)
			return nil
		}); err != nil {
			t.Fatalf("walkAllowedTree failed: %v", err)
		}

		if slices.Contains(added, dirA2) || slices.Contains(added, dirA) {
			t.Fatalf("walkAllowedTree must exclude %q and expand %q, got %v", dirA2, dirA, added)
		}
		for _, want := range []string{dirAB, dirA2Sibling} {
			if !slices.Contains(added, want) {
				t.Fatalf("walkAllowedTree dropped prefix-adjacent sibling %q (added=%v)", want, added)
			}
		}
	})
}

func TestWalkAllowedTreeCycleGuardVisitedDirsAndPaths(t *testing.T) {
	t.Parallel()

	root := resolvePathPreserveMissing(t.TempDir())
	excludedChild := filepath.Join(root, "nested", "secret")
	if err := os.MkdirAll(filepath.Dir(excludedChild), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(excludedChild, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	siblingFile := filepath.Join(root, "sibling.txt")
	if err := os.WriteFile(siblingFile, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}

	var st unix.Stat_t
	if err := unix.Lstat(root, &st); err != nil {
		t.Fatalf("Lstat(%q): %v", root, err)
	}

	t.Run("stops_on_visited_dev_ino", func(t *testing.T) {
		var added []string
		visitedDirs := map[dirIdentity]struct{}{
			{dev: st.Dev, ino: st.Ino}: {},
		}
		err := walkAllowedTreeRecursive(
			root,
			[]string{excludedChild},
			map[string]struct{}{},
			visitedDirs,
			func(path string) error {
				added = append(added, path)
				return nil
			},
		)
		if err != nil {
			t.Fatalf("walkAllowedTreeRecursive(visitedDirs) returned error: %v", err)
		}
		if len(added) != 0 {
			t.Fatalf("expected zero rules added when (dev, ino) is already visited, got %v", added)
		}
	})

	t.Run("stops_on_visited_path", func(t *testing.T) {
		var added []string
		visitedPaths := map[string]struct{}{root: {}}
		err := walkAllowedTreeRecursive(
			root,
			[]string{excludedChild},
			visitedPaths,
			map[dirIdentity]struct{}{},
			func(path string) error {
				added = append(added, path)
				return nil
			},
		)
		if err != nil {
			t.Fatalf("walkAllowedTreeRecursive(visitedPaths) returned error: %v", err)
		}
		if len(added) != 0 {
			t.Fatalf("expected zero rules added when path is already visited, got %v", added)
		}
	})

	t.Run("unreadable_ancestor_fails_closed", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses POSIX 0o000 directory permissions")
		}
		lockedDir := filepath.Join(resolvePathPreserveMissing(t.TempDir()), "locked")
		if err := os.MkdirAll(lockedDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(lockedDir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(lockedDir, 0o700) })

		var added []string
		err := walkAllowedTree(lockedDir, []string{filepath.Join(lockedDir, "secret")}, func(path string) error {
			added = append(added, path)
			return nil
		})
		if err != nil {
			t.Fatalf("walkAllowedTree on unreadable dir returned error: %v", err)
		}
		if len(added) != 0 {
			t.Fatalf("expected zero rules added under unreadable ancestor, got %v", added)
		}
	})
}

func TestAddLandlockPathRuleSkipsSymlinksAtomically(t *testing.T) {
	caps := Probe()
	if !caps.Available || !caps.SupportsApplySelf {
		t.Skipf("Linux Landlock unavailable: %+v", caps)
	}

	abi, err := landlockABIVersion()
	if err != nil {
		t.Fatalf("landlockABIVersion: %v", err)
	}
	handledFS, _, _, writeDir, writeFile := landlockAccessMasks(abi)
	attr := landlockRulesetAttrV1{AccessFS: handledFS}
	rulesetFD, _, errno := unix.Syscall(
		unix.SYS_LANDLOCK_CREATE_RULESET,
		uintptr(unsafe.Pointer(&attr)),
		unsafe.Sizeof(attr),
		0,
	)
	if errno != 0 {
		t.Fatalf("landlock_create_ruleset: %v", errno)
	}
	fd := int(rulesetFD)
	defer func() { _ = unix.Close(fd) }()

	dir := resolvePathPreserveMissing(t.TempDir())
	realFile := filepath.Join(dir, "real.txt")
	if err := os.WriteFile(realFile, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkToReal := filepath.Join(dir, "link_to_real")
	if err := os.Symlink(realFile, linkToReal); err != nil {
		t.Fatal(err)
	}
	selfLoop := filepath.Join(dir, "self_loop")
	if err := os.Symlink("self_loop", selfLoop); err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(dir, "dangling")
	if err := os.Symlink(filepath.Join(dir, "missing"), dangling); err != nil {
		t.Fatal(err)
	}

	// Control assertion with an invalid ruleset FD (-1): a regular file must
	// reach landlock_add_rule and fail with EBADF, whereas symlinks must be
	// skipped atomically via O_NOFOLLOW + S_IFLNK before the syscall runs.
	if err := addLandlockPathRule(-1, realFile, writeDir, writeFile); !errors.Is(err, unix.EBADF) {
		t.Fatalf("addLandlockPathRule(-1, %q) = %v, want unix.EBADF", realFile, err)
	}
	if err := addLandlockPathRule(fd, realFile, writeDir, writeFile); err != nil {
		t.Fatalf("addLandlockPathRule(fd, %q) returned unexpected error: %v", realFile, err)
	}
	for _, p := range []string{linkToReal, selfLoop, dangling} {
		if err := addLandlockPathRule(-1, p, writeDir, writeFile); err != nil {
			t.Fatalf("addLandlockPathRule(-1, %q) = %v, want nil (symlink must be skipped before landlock_add_rule)", p, err)
		}
		if err := addLandlockPathRule(fd, p, writeDir, writeFile); err != nil {
			t.Fatalf("addLandlockPathRule(fd, %q) returned unexpected error: %v", p, err)
		}
	}
}

func TestLinuxLandlockSurvivesSymlinkLoopsAndPreservesExclusions(t *testing.T) {
	caps := Probe()
	if !caps.Available || !caps.SupportsApplySelf {
		t.Skipf("Linux Landlock unavailable: %+v", caps)
	}

	t.Run("self_loop_parent_loop_and_mutual_cycle_in_ancestors", func(t *testing.T) {
		root := resolvePathPreserveMissing(t.TempDir())
		ancestor := filepath.Join(root, "ancestor")
		dirA := filepath.Join(ancestor, "a")
		dirB := filepath.Join(ancestor, "b")
		roDir := filepath.Join(dirA, "ro")
		deniedDir := filepath.Join(dirB, "denied")
		siblingDir := filepath.Join(ancestor, "sibling")
		for _, d := range []string{roDir, deniedDir, siblingDir} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}

		roFile := filepath.Join(roDir, "sealed.txt")
		deniedFile := filepath.Join(deniedDir, "secret.txt")
		goodTarget := filepath.Join(siblingDir, "good_target.txt")
		for _, f := range []string{roFile, deniedFile, goodTarget} {
			if err := os.WriteFile(f, []byte("original"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// Plant self-loop, self-ELOOP, parent-loop, mutual cycle, and sneaky
		// symlinks inside ancestors of the read-only and denied paths.
		for _, pair := range [][2]string{
			{".", filepath.Join(ancestor, "loop_dot")},
			{"self_eloop", filepath.Join(ancestor, "self_eloop")},
			{"..", filepath.Join(ancestor, "loop_parent")},
			{".", filepath.Join(dirA, "loop_dot_a")},
			{"..", filepath.Join(dirA, "loop_parent_a")},
			{filepath.Join("..", "b"), filepath.Join(dirA, "to_b")},
			{filepath.Join("..", "a"), filepath.Join(dirB, "to_a")},
			{deniedFile, filepath.Join(siblingDir, "sneaky_denied")},
			{roFile, filepath.Join(siblingDir, "sneaky_ro")},
			{goodTarget, filepath.Join(siblingDir, "good_link")},
		} {
			if err := os.Symlink(pair[0], pair[1]); err != nil {
				t.Fatalf("Symlink(%q -> %q): %v", pair[1], pair[0], err)
			}
		}

		policy := Policy{
			ReadOnlySweep: false,
			ReadOnlyPaths: []string{roDir, "/bin/echo"},
			DeniedPaths:   []string{deniedDir},
		}

		report := runSymlinkLoopProbe(t, symlinkLoopProbeRequest{
			Policy:           policy,
			SiblingWritePath: filepath.Join(siblingDir, "new_sibling.txt"),
			ReadOnlyPath:     roFile,
			DeniedPath:       deniedFile,
			SneakyDeniedLink: filepath.Join(siblingDir, "sneaky_denied"),
			SneakyROLink:     filepath.Join(siblingDir, "sneaky_ro"),
			GoodSiblingLink:  filepath.Join(siblingDir, "good_link"),
			ExecBinPath:      "/bin/echo",
		})

		if report.SiblingWriteErr != "" {
			t.Fatalf("sibling write failed under Landlock: %s", report.SiblingWriteErr)
		}
		if report.ReadROErr != "" {
			t.Fatalf("reading ReadOnlyPaths file failed: %s", report.ReadROErr)
		}
		if !report.WriteROPerm {
			t.Fatalf("writing ReadOnlyPaths file must fail with EACCES/EPERM, got report=%+v", report)
		}
		if !report.ReadDeniedPerm || !report.WriteDeniedPerm {
			t.Fatalf("reading/writing DeniedPaths file must fail with EACCES/EPERM, got report=%+v", report)
		}
		if !report.ReadSneakyDeniedPerm || !report.WriteSneakyDeniedPerm {
			t.Fatalf("accessing DeniedPaths via sibling symlink must fail with EACCES/EPERM, got report=%+v", report)
		}
		if report.ReadSneakyROErr != "" {
			t.Fatalf("reading ReadOnlyPaths via sibling symlink failed: %s", report.ReadSneakyROErr)
		}
		if !report.WriteSneakyROPerm {
			t.Fatalf("writing ReadOnlyPaths via sibling symlink must fail with EACCES/EPERM, got report=%+v", report)
		}
		if report.WriteGoodLinkErr != "" {
			t.Fatalf("writing allowed sibling via symlink failed: %s", report.WriteGoodLinkErr)
		}
		if report.ExecBinErr != "" {
			t.Fatalf("executing /bin/echo through /bin -> usr/bin symlink failed: %s", report.ExecBinErr)
		}
	})

	t.Run("bounded_writable_root_symlink_escape_stays_blocked", func(t *testing.T) {
		root := resolvePathPreserveMissing(t.TempDir())
		writableRoot := filepath.Join(root, "writable")
		writableSubDir := filepath.Join(writableRoot, "sub")
		protectedDir := filepath.Join(writableRoot, "protected")
		outsideDir := filepath.Join(root, "outside")
		for _, d := range []string{writableSubDir, protectedDir, outsideDir} {
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}

		protectedFile := filepath.Join(protectedDir, "secret.txt")
		outsideFile := filepath.Join(outsideDir, "host.txt")
		existingSibling := filepath.Join(writableRoot, "existing.txt")
		if err := os.WriteFile(protectedFile, []byte("secret"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(outsideFile, []byte("host-data"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(existingSibling, []byte("before"), 0o600); err != nil {
			t.Fatal(err)
		}

		// Placing protectedDir in DeniedPaths forces addAllowedTree to expand
		// writableRoot; symlinks inside writableRoot pointing outside or to
		// protectedDir must never grant write access.
		escapeFileLink := filepath.Join(writableRoot, "escape_file")
		escapeDirLink := filepath.Join(writableRoot, "escape_dir")
		sneakyProtectedLink := filepath.Join(writableRoot, "sneaky_protected")
		goodLink := filepath.Join(writableSubDir, "good_existing")
		loopLink := filepath.Join(writableRoot, "loop")
		for _, pair := range [][2]string{
			{outsideFile, escapeFileLink},
			{outsideDir, escapeDirLink},
			{protectedFile, sneakyProtectedLink},
			{existingSibling, goodLink},
			{".", loopLink},
		} {
			if err := os.Symlink(pair[0], pair[1]); err != nil {
				t.Fatalf("Symlink(%q -> %q): %v", pair[1], pair[0], err)
			}
		}

		policy := Policy{
			ReadOnlySweep: true,
			WritablePaths: []string{writableRoot},
			DeniedPaths:   []string{protectedDir},
		}

		report := runSymlinkLoopProbe(t, symlinkLoopProbeRequest{
			Policy:           policy,
			SiblingWritePath: filepath.Join(writableSubDir, "allowed.txt"),
			DeniedPath:       protectedFile,
			SneakyDeniedLink: sneakyProtectedLink,
			GoodSiblingLink:  goodLink,
			EscapeFileLink:   escapeFileLink,
			EscapeDirPath:    escapeDirLink,
		})

		if report.SiblingWriteErr != "" {
			t.Fatalf("write inside bounded writable root failed: %s", report.SiblingWriteErr)
		}
		if report.WriteGoodLinkErr != "" {
			t.Fatalf("writing existing sibling via in-root symlink failed: %s", report.WriteGoodLinkErr)
		}
		if !report.ReadDeniedPerm || !report.WriteDeniedPerm {
			t.Fatalf("protected path inside writable root must remain denied, got report=%+v", report)
		}
		if !report.ReadSneakyDeniedPerm || !report.WriteSneakyDeniedPerm {
			t.Fatalf("symlink to protected path inside writable root must remain denied, got report=%+v", report)
		}
		if !report.WriteEscapeFilePerm {
			t.Fatalf("writing outside bounded writable root via file symlink must fail with EACCES/EPERM, got report=%+v", report)
		}
		if !report.CreateEscapeDirPerm {
			t.Fatalf("creating file outside bounded writable root via dir symlink must fail with EACCES/EPERM, got report=%+v", report)
		}
	})
}
