//go:build linux

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/unix"
)

var (
	linuxProbeOnce sync.Once
	linuxProbeCaps Capabilities
)

// landlockRulesetAttrV1 matches the ABI v1 prefix of struct
// landlock_ruleset_attr (handled_access_fs), which every Landlock ABI (v1-v6+)
// accepts cleanly via copy_struct_from_user.
type landlockRulesetAttrV1 struct {
	AccessFS uint64
}

// Probe detects Linux Landlock LSM support (preferred, zero external binary
// or root requirement) and optional Bubblewrap (bwrap) availability.
func Probe() Capabilities {
	linuxProbeOnce.Do(func() {
		linuxProbeCaps = probeLinuxSandbox()
	})
	return linuxProbeCaps
}

func probeLinuxSandbox() Capabilities {
	abi, err := landlockABIVersion()
	bwrapPath := probeBwrapBinary()
	if err == nil && abi >= 1 {
		return Capabilities{
			Available:         true,
			Backend:           BackendLandlock,
			LandlockABI:       abi,
			SupportsWrapCmd:   bwrapPath != "",
			SupportsApplySelf: true,
		}
	}
	if bwrapPath != "" {
		return Capabilities{
			Available:         true,
			Backend:           BackendBubblewrap,
			SupportsWrapCmd:   true,
			SupportsApplySelf: false,
			DegradedReason:    fmt.Sprintf("Landlock unavailable (%v); using Bubblewrap fallback", err),
		}
	}
	reason := "Linux Landlock LSM is unavailable and bwrap is not installed"
	if err != nil {
		reason = fmt.Sprintf("Linux Landlock LSM unavailable (%v) and bwrap is not available", err)
	}
	return Capabilities{
		Available:      false,
		Backend:        BackendNone,
		DegradedReason: reason,
	}
}

func landlockABIVersion() (int, error) {
	r1, _, errno := unix.Syscall(
		unix.SYS_LANDLOCK_CREATE_RULESET,
		0,
		0,
		unix.LANDLOCK_CREATE_RULESET_VERSION,
	)
	if errno != 0 {
		return 0, errno
	}
	return int(r1), nil
}

func probeBwrapBinary() string {
	path, err := exec.LookPath("bwrap")
	if err != nil {
		return ""
	}
	cmd := exec.Command(path, "--ro-bind", "/", "/", "--", "/bin/true")
	if cmd.Run() != nil {
		return ""
	}
	return path
}

func landlockAccessMasks(abi int) (handledFS, readDir, readFile, writeDir, writeFile uint64) {
	readFile = unix.LANDLOCK_ACCESS_FS_READ_FILE | unix.LANDLOCK_ACCESS_FS_EXECUTE
	readDir = readFile | unix.LANDLOCK_ACCESS_FS_READ_DIR
	writeFile = readFile | unix.LANDLOCK_ACCESS_FS_WRITE_FILE
	writeDir = readDir |
		unix.LANDLOCK_ACCESS_FS_WRITE_FILE |
		unix.LANDLOCK_ACCESS_FS_REMOVE_DIR |
		unix.LANDLOCK_ACCESS_FS_REMOVE_FILE |
		unix.LANDLOCK_ACCESS_FS_MAKE_CHAR |
		unix.LANDLOCK_ACCESS_FS_MAKE_DIR |
		unix.LANDLOCK_ACCESS_FS_MAKE_REG |
		unix.LANDLOCK_ACCESS_FS_MAKE_SOCK |
		unix.LANDLOCK_ACCESS_FS_MAKE_FIFO |
		unix.LANDLOCK_ACCESS_FS_MAKE_BLOCK |
		unix.LANDLOCK_ACCESS_FS_MAKE_SYM

	handledFS = writeDir
	if abi >= 2 {
		handledFS |= unix.LANDLOCK_ACCESS_FS_REFER
		writeDir |= unix.LANDLOCK_ACCESS_FS_REFER
	}
	if abi >= 3 {
		handledFS |= unix.LANDLOCK_ACCESS_FS_TRUNCATE
		writeDir |= unix.LANDLOCK_ACCESS_FS_TRUNCATE
		writeFile |= unix.LANDLOCK_ACCESS_FS_TRUNCATE
	}
	return handledFS, readDir, readFile, writeDir, writeFile
}

// ApplyCurrentProcess restricts the calling OS thread (and any process it
// execs) using Linux Landlock LSM according to policy. Callers in a Go program
// must invoke runtime.LockOSThread() before calling ApplyCurrentProcess so
// subsequent operations or unix.Exec run on the restricted OS thread.
func ApplyCurrentProcess(policy Policy) error {
	if err := policy.Validate(); err != nil {
		return err
	}
	abi, err := landlockABIVersion()
	if err != nil {
		return fmt.Errorf("%w: Landlock ABI probe failed: %w", ErrSandboxUnavailable, err)
	}
	if abi < 1 {
		return fmt.Errorf("%w: Landlock ABI %d is unsupported", ErrSandboxUnavailable, abi)
	}
	handledFS, readDir, readFile, writeDir, writeFile := landlockAccessMasks(abi)
	attr := landlockRulesetAttrV1{AccessFS: handledFS}
	rulesetFD, _, errno := unix.Syscall(
		unix.SYS_LANDLOCK_CREATE_RULESET,
		uintptr(unsafe.Pointer(&attr)), //nolint:gosec // Linux Landlock syscall ABI
		unsafe.Sizeof(attr),
		0,
	)
	if errno != 0 {
		return fmt.Errorf("landlock_create_ruleset: %w", errno)
	}
	fd := int(rulesetFD)
	defer func() { _ = unix.Close(fd) }()

	denied := canonicalList(policy.DeniedPaths)
	readOnly := canonicalList(policy.ReadOnlyPaths)
	readable := canonicalList(policy.ReadablePaths)
	writable := canonicalList(policy.WritablePaths)

	systemReadOnly := []string{
		"/usr", "/bin", "/sbin", "/lib", "/lib64", "/lib32",
		"/etc", "/opt", "/nix", "/run", "/proc", "/sys",
	}
	if exe, exeErr := os.Executable(); exeErr == nil && exe != "" {
		systemReadOnly = append(systemReadOnly, resolvePathPreserveMissing(exe))
	}

	// Grant read+exec on standard system directories without exposing denied subtrees.
	for _, sysPath := range systemReadOnly {
		if err := addAllowedTree(fd, sysPath, denied, readDir, readFile); err != nil {
			return err
		}
	}
	// Grant standard character devices.
	for _, devPath := range []string{"/dev/zero", "/dev/urandom", "/dev/random", "/dev/fd"} {
		_ = addLandlockPathRule(fd, devPath, readDir, readFile)
	}
	_ = addLandlockPathRule(fd, "/dev/null", writeDir, writeFile)

	// Grant read-only access on ReadOnlyPaths and ReadablePaths (excluding DeniedPaths).
	for _, roPath := range slices.Concat(readOnly, readable) {
		if err := addAllowedTree(fd, roPath, denied, readDir, readFile); err != nil {
			return err
		}
	}

	// Grant read+write access on WritablePaths (excluding DeniedPaths and ReadOnlyPaths).
	writeExcluded := slices.Concat(denied, readOnly)
	for _, wPath := range writable {
		if err := addAllowedTree(fd, wPath, writeExcluded, writeDir, writeFile); err != nil {
			return err
		}
	}

	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("prctl(PR_SET_NO_NEW_PRIVS): %w", err)
	}
	_, _, restrictErr := unix.Syscall(unix.SYS_LANDLOCK_RESTRICT_SELF, uintptr(fd), 0, 0)
	if restrictErr != 0 {
		return fmt.Errorf("landlock_restrict_self: %w", restrictErr)
	}
	return nil
}

// ExecSandboxed locks the current OS thread, enforces policy via Linux Landlock
// LSM, and replaces the process image with binary via unix.Exec so the entire
// child process inherits the Landlock domain.
func ExecSandboxed(policy Policy, binary string, argv, env []string) error {
	resolved, err := exec.LookPath(binary)
	if err != nil {
		return err
	}
	runtime.LockOSThread()
	if err := ApplyCurrentProcess(policy); err != nil {
		runtime.UnlockOSThread()
		return err
	}
	if err := unix.Exec(resolved, argv, env); err != nil {
		runtime.UnlockOSThread()
		return err
	}
	return nil
}

// WrapCommand wraps name with Bubblewrap (bwrap) when available on Linux.
// When bwrap is unavailable, callers should invoke a helper subprocess that
// calls ExecSandboxed / ApplyCurrentProcess with Landlock LSM.
func WrapCommand(ctx context.Context, policy Policy, name string, args ...string) (*exec.Cmd, error) {
	if err := policy.Validate(); err != nil {
		return nil, err
	}
	bwrapPath := probeBwrapBinary()
	if bwrapPath == "" {
		return nil, fmt.Errorf("%w: bwrap is unavailable; use ExecSandboxed with Landlock LSM", ErrSandboxUnavailable)
	}
	resolvedBin, err := exec.LookPath(name)
	if err != nil {
		return nil, err
	}
	bwrapArgs := []string{"--die-with-parent", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"}
	for _, p := range canonicalList(policy.WritablePaths) {
		if _, statErr := os.Stat(p); statErr == nil {
			bwrapArgs = append(bwrapArgs, "--bind", p, p)
		}
	}
	for _, p := range canonicalList(policy.ReadOnlyPaths) {
		if _, statErr := os.Stat(p); statErr == nil {
			bwrapArgs = append(bwrapArgs, "--ro-bind", p, p)
		}
	}
	for _, p := range canonicalList(policy.DeniedPaths) {
		if info, statErr := os.Stat(p); statErr == nil && info.IsDir() {
			bwrapArgs = append(bwrapArgs, "--tmpfs", p)
		}
	}
	bwrapArgs = append(bwrapArgs, "--", resolvedBin)
	bwrapArgs = append(bwrapArgs, args...)
	return exec.CommandContext(ctx, bwrapPath, bwrapArgs...), nil
}

func canonicalList(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		out = append(out, resolvePathPreserveMissing(p))
	}
	return out
}

// addAllowedTree adds Landlock rules for root while skipping any excluded path
// and expanding intermediate directories that contain excluded descendants.
func addAllowedTree(rulesetFD int, root string, excluded []string, dirAccess, fileAccess uint64) error {
	cleanRoot := resolvePathPreserveMissing(root)
	for _, ex := range excluded {
		if isPathWithin(cleanRoot, ex) {
			return nil
		}
	}
	hasExcludedChild := false
	for _, ex := range excluded {
		if isStrictAncestor(cleanRoot, ex) {
			hasExcludedChild = true
			break
		}
	}
	if !hasExcludedChild {
		return addLandlockPathRule(rulesetFD, cleanRoot, dirAccess, fileAccess)
	}
	entries, err := os.ReadDir(cleanRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		child := filepath.Join(cleanRoot, entry.Name())
		if err := addAllowedTree(rulesetFD, child, excluded, dirAccess, fileAccess); err != nil {
			return err
		}
	}
	return nil
}

func addLandlockPathRule(rulesetFD int, path string, dirAccess, fileAccess uint64) error {
	pathFD, err := unix.Open(path, unix.O_PATH|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENOTDIR) || errors.Is(err, unix.EACCES) {
			return nil
		}
		return fmt.Errorf("open landlock rule path %q: %w", path, err)
	}
	defer func() { _ = unix.Close(pathFD) }()

	var st unix.Stat_t
	if err := unix.Fstat(pathFD, &st); err != nil {
		return fmt.Errorf("fstat landlock rule path %q: %w", path, err)
	}
	allowed := fileAccess
	if (st.Mode & unix.S_IFMT) == unix.S_IFDIR {
		allowed = dirAccess
	}
	ruleAttr := unix.LandlockPathBeneathAttr{
		Allowed_access: allowed,
		Parent_fd:      int32(pathFD),
	}
	_, _, errno := unix.Syscall6(
		unix.SYS_LANDLOCK_ADD_RULE,
		uintptr(rulesetFD),
		unix.LANDLOCK_RULE_PATH_BENEATH,
		uintptr(unsafe.Pointer(&ruleAttr)), //nolint:gosec // Linux Landlock syscall ABI
		0,
		0,
		0,
	)
	if errno != 0 {
		return fmt.Errorf("landlock_add_rule(%q): %w", path, errno)
	}
	return nil
}

func isPathWithin(path, parent string) bool {
	rel, err := filepath.Rel(parent, path)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)))
}

func isStrictAncestor(ancestor, descendant string) bool {
	if ancestor == descendant {
		return false
	}
	return isPathWithin(descendant, ancestor)
}
