//go:build linux

package sandbox

import (
	"context"
	"encoding/base64"
	"encoding/json"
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
	linuxProbeOnce     sync.Once
	linuxProbeCaps     Capabilities
	bwrapProbeMu       sync.Mutex
	bwrapVerifiedPath  string
	bwrapVerifiedMtime int64
	bwrapVerifiedSize  int64
	probeBwrapBinaryFn = probeBwrapBinary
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
	bwrapPath := probeBwrapBinaryFn()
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
	info, statErr := os.Stat(path)
	if statErr != nil || info.IsDir() {
		return ""
	}
	mtime := info.ModTime().UnixNano()
	size := info.Size()

	bwrapProbeMu.Lock()
	if bwrapVerifiedPath == path && bwrapVerifiedMtime == mtime && bwrapVerifiedSize == size {
		bwrapProbeMu.Unlock()
		return path
	}
	bwrapProbeMu.Unlock()

	cmd := exec.Command(path, "--ro-bind", "/", "/", "--", "/bin/true")
	if cmd.Run() != nil {
		return ""
	}

	bwrapProbeMu.Lock()
	bwrapVerifiedPath = path
	bwrapVerifiedMtime = mtime
	bwrapVerifiedSize = size
	bwrapProbeMu.Unlock()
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

	denied := canonicalList(slices.Concat(policy.DeniedPaths, policy.DeniedUnixSockets))
	readOnly := canonicalList(policy.ReadOnlyPaths)
	readable := canonicalList(policy.ReadablePaths)
	writable := canonicalList(policy.WritablePaths)

	if policy.ReadOnlySweep {
		// Read-only sweep: allow reading the filesystem (excluding DeniedPaths)
		// so binaries, libraries, and workspaces stay readable while restricting
		// writes strictly to WritablePaths and standard character/PTY devices.
		if err := addAllowedTree(fd, "/", denied, readDir, readFile); err != nil {
			return err
		}
		for _, roPath := range slices.Concat(readOnly, readable) {
			if err := addAllowedTree(fd, roPath, denied, readDir, readFile); err != nil {
				return err
			}
		}
		writeExcluded := slices.Concat(denied, readOnly)
		for _, wPath := range writable {
			if err := addAllowedTree(fd, wPath, writeExcluded, writeDir, writeFile); err != nil {
				return err
			}
		}
		for _, devPath := range []string{"/dev/null", "/dev/tty", "/dev/ptmx", "/dev/pts"} {
			_ = addLandlockPathRule(fd, resolvePathPreserveMissing(devPath), writeDir, writeFile)
		}
	} else {
		// Standard mode: preserve normal host execution (including PTYs, temp,
		// workspace, and isolated RuntimeHome) while enforcing read-only seals
		// on ReadOnlyPaths and total read/write denial on DeniedPaths.
		writeExcluded := slices.Concat(denied, readOnly)
		if err := addAllowedTree(fd, "/", writeExcluded, writeDir, writeFile); err != nil {
			return err
		}
		for _, roPath := range slices.Concat(readOnly, readable) {
			if err := addAllowedTree(fd, roPath, denied, readDir, readFile); err != nil {
				return err
			}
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
	bwrapPath := probeBwrapBinaryFn()
	if bwrapPath == "" {
		return nil, fmt.Errorf("%w: bwrap is unavailable; use ExecSandboxed with Landlock LSM", ErrSandboxUnavailable)
	}
	resolvedBin, err := exec.LookPath(name)
	if err != nil {
		return nil, err
	}
	bwrapArgs, err := buildBwrapArgsChecked(policy, resolvedBin, args)
	if err != nil {
		return nil, err
	}
	return exec.CommandContext(ctx, bwrapPath, bwrapArgs...), nil
}

func buildBwrapArgs(policy Policy, resolvedBin string, targetArgs []string) []string {
	args, err := buildBwrapArgsChecked(policy, resolvedBin, targetArgs)
	if err != nil {
		return nil
	}
	return args
}

func hasActiveBwrapRules(policy Policy) bool {
	if policy.ReadOnlySweep {
		return true
	}
	for _, p := range canonicalList(policy.ReadOnlyPaths) {
		if _, err := os.Lstat(p); err == nil {
			return true
		}
	}
	for _, p := range policy.SealedFilesInWritableDirs {
		if _, err := os.Lstat(filepath.Clean(p)); err == nil {
			return true
		}
	}
	for _, p := range canonicalList(slices.Concat(policy.DeniedPaths, policy.DeniedUnixSockets)) {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	return false
}

func applyPlatform(cmd *exec.Cmd, policy Policy, opts ApplyOptions) (Applied, error) {
	caps := Probe()
	if !caps.Available {
		return Applied{
			Enforced:       false,
			Backend:        BackendNone,
			FallbackReason: caps.DegradedReason,
		}, nil
	}
	targetPath, targetArgs, err := resolveCommandPath(cmd)
	if err != nil {
		return Applied{}, err
	}

	if caps.Backend == BackendLandlock && strings.TrimSpace(opts.HelperExecutable) != "" {
		sealedFiles, err := resolveSealedFilesForBwrap(policy.SealedFilesInWritableDirs)
		if err != nil {
			return Applied{}, err
		}
		innerPolicy := policy
		innerPolicy.SealedFilesInWritableDirs = nil
		rawJSON, err := json.Marshal(innerPolicy)
		if err != nil {
			return Applied{}, fmt.Errorf("marshal landlock policy: %w", err)
		}
		encoded := base64.RawURLEncoding.EncodeToString(rawJSON)
		helperTail := make([]string, 0, len(opts.HelperLeadingArgs)+len(targetArgs)+4)
		helperTail = append(helperTail, opts.HelperLeadingArgs...)
		helperTail = append(helperTail, "--policy-json", encoded, "--", targetPath)
		helperTail = append(helperTail, targetArgs...)

		if len(sealedFiles) > 0 {
			if bwrapPath := probeBwrapBinaryFn(); bwrapPath != "" {
				bwrapArgs := buildBwrapSealLayerArgs(policy, sealedFiles, opts.HelperExecutable, helperTail)
				cmd.Path = bwrapPath
				cmd.Args = append([]string{bwrapPath}, bwrapArgs...)
				return Applied{
					Enforced: true,
					Backend:  BackendLandlock,
				}, nil
			}
			if opts.Logger != nil {
				opts.Logger.Warn("process.sandbox.claude_settings_unsealed",
					"os", runtime.GOOS,
					"read_only_sweep", policy.ReadOnlySweep,
					"reason", "bwrap unavailable; degrading to Landlock-only without per-file read-only mounts",
					"sealed_file_count", len(sealedFiles),
				)
			}
		}

		wrappedArgs := make([]string, 0, 1+len(helperTail))
		wrappedArgs = append(wrappedArgs, opts.HelperExecutable)
		wrappedArgs = append(wrappedArgs, helperTail...)
		cmd.Path = opts.HelperExecutable
		cmd.Args = wrappedArgs
		return Applied{
			Enforced: true,
			Backend:  BackendLandlock,
		}, nil
	}

	if hasActiveBwrapRules(policy) {
		if bwrapPath := probeBwrapBinaryFn(); bwrapPath != "" {
			bwrapArgs, err := buildBwrapArgsChecked(policy, targetPath, targetArgs)
			if err != nil {
				return Applied{}, err
			}
			cmd.Path = bwrapPath
			cmd.Args = append([]string{bwrapPath}, bwrapArgs...)
			return Applied{
				Enforced: true,
				Backend:  BackendBubblewrap,
			}, nil
		}
	}

	reason := caps.DegradedReason
	if reason == "" {
		reason = "landlock helper executable is not configured"
	}
	return Applied{
		Enforced:       false,
		Backend:        BackendNone,
		FallbackReason: reason,
	}, nil
}

func runHelperPlatform(policy Policy, target string, targetArgs []string) int {
	argv := append([]string{target}, targetArgs...)
	if err := ExecSandboxed(policy, target, argv, os.Environ()); err != nil {
		fmt.Fprintf(os.Stderr, "sandbox-exec: %v\n", err)
		return 1
	}
	return 0
}

func canonicalList(paths []string) []string {
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		out = append(out, resolvePathPreserveMissing(p))
	}
	return out
}

type dirIdentity struct {
	dev uint64
	ino uint64
}

// addAllowedTree adds Landlock rules for root while skipping any excluded path
// and expanding intermediate directories that contain excluded descendants.
func addAllowedTree(rulesetFD int, root string, excluded []string, dirAccess, fileAccess uint64) error {
	return walkAllowedTree(root, excluded, func(path string) error {
		return addLandlockPathRule(rulesetFD, path, dirAccess, fileAccess)
	})
}

// walkAllowedTree resolves root once and walks non-symlink descendants,
// expanding only directories that are strict ancestors of an excluded path.
// Skipping symlinks prevents symlink-loop recursion (such as /usr/bin/X11 -> .)
// and prevents symlinks inside an expanded directory from granting access to
// excluded paths or escaping a bounded root.
func walkAllowedTree(root string, excluded []string, addRule func(path string) error) error {
	cleanRoot := resolvePathPreserveMissing(root)
	visitedPaths := make(map[string]struct{})
	visitedDirs := make(map[dirIdentity]struct{})
	return walkAllowedTreeRecursive(cleanRoot, excluded, visitedPaths, visitedDirs, addRule)
}

func walkAllowedTreeRecursive(
	cur string,
	excluded []string,
	visitedPaths map[string]struct{},
	visitedDirs map[dirIdentity]struct{},
	addRule func(path string) error,
) error {
	for _, ex := range excluded {
		if isPathWithin(cur, ex) {
			return nil
		}
	}
	var subExcluded []string
	for _, ex := range excluded {
		if isStrictAncestor(cur, ex) {
			subExcluded = append(subExcluded, ex)
		}
	}
	if len(subExcluded) == 0 {
		return addRule(cur)
	}
	if _, seen := visitedPaths[cur]; seen {
		return nil
	}

	dirFD, err := unix.Open(cur, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		if errors.Is(err, unix.ENOENT) ||
			errors.Is(err, unix.ENOTDIR) ||
			errors.Is(err, unix.ELOOP) ||
			errors.Is(err, unix.EACCES) ||
			errors.Is(err, unix.EPERM) {
			return nil
		}
		return err
	}
	var st unix.Stat_t
	if err := unix.Fstat(dirFD, &st); err != nil {
		_ = unix.Close(dirFD)
		if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.EACCES) || errors.Is(err, unix.EPERM) {
			return nil
		}
		return err
	}
	var dirKey dirIdentity
	if st.Ino != 0 {
		dirKey = dirIdentity{dev: st.Dev, ino: st.Ino}
		if _, seen := visitedDirs[dirKey]; seen {
			_ = unix.Close(dirFD)
			return nil
		}
	}

	dirFile := os.NewFile(uintptr(dirFD), cur)
	entries, readErr := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if readErr != nil {
		if errors.Is(readErr, os.ErrNotExist) ||
			errors.Is(readErr, os.ErrPermission) ||
			errors.Is(readErr, unix.EACCES) ||
			errors.Is(readErr, unix.EPERM) {
			return nil
		}
		return readErr
	}
	slices.SortFunc(entries, func(a, b os.DirEntry) int {
		return strings.Compare(a.Name(), b.Name())
	})

	visitedPaths[cur] = struct{}{}
	defer delete(visitedPaths, cur)
	if st.Ino != 0 {
		visitedDirs[dirKey] = struct{}{}
		defer delete(visitedDirs, dirKey)
	}

	for _, entry := range entries {
		// Go's ReadDir resolves DT_UNKNOWN via lstatat before returning, and
		// both directory expansion and addLandlockPathRule enforce O_NOFOLLOW
		// so symlink entries are never traversed or granted rules even under
		// concurrent replacement.
		if entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		name := entry.Name()
		if name == "" || name == "." || name == ".." || strings.ContainsRune(name, filepath.Separator) {
			continue
		}
		child := filepath.Join(cur, name)
		if err := walkAllowedTreeRecursive(child, subExcluded, visitedPaths, visitedDirs, addRule); err != nil {
			return err
		}
	}
	return nil
}

func addLandlockPathRule(rulesetFD int, path string, dirAccess, fileAccess uint64) error {
	// O_PATH|O_NOFOLLOW opens a trailing symlink without following it so Fstat
	// can drop symlinks atomically and prevent TOCTOU symlink escapes.
	pathFD, err := unix.Open(path, unix.O_PATH|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		if errors.Is(err, unix.ENOENT) ||
			errors.Is(err, unix.ENOTDIR) ||
			errors.Is(err, unix.ELOOP) ||
			errors.Is(err, unix.EACCES) ||
			errors.Is(err, unix.EPERM) {
			return nil
		}
		return fmt.Errorf("open landlock rule path %q: %w", path, err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(pathFD, &st); err != nil {
		_ = unix.Close(pathFD)
		return fmt.Errorf("fstat landlock rule path %q: %w", path, err)
	}
	if (st.Mode & unix.S_IFMT) == unix.S_IFLNK {
		_ = unix.Close(pathFD)
		return nil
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
	_ = unix.Close(pathFD)
	if errno != 0 {
		return fmt.Errorf("landlock_add_rule(%q): %w", path, errno)
	}
	return nil
}

func isPathWithin(path, parent string) bool {
	cleanPath := filepath.Clean(path)
	cleanParent := filepath.Clean(parent)
	if filepath.IsAbs(cleanPath) != filepath.IsAbs(cleanParent) {
		return false
	}
	if cleanParent == "/" {
		return strings.HasPrefix(cleanPath, "/")
	}
	if cleanPath == cleanParent {
		return true
	}
	return len(cleanPath) > len(cleanParent) &&
		cleanPath[len(cleanParent)] == os.PathSeparator &&
		strings.HasPrefix(cleanPath, cleanParent)
}

func isStrictAncestor(ancestor, descendant string) bool {
	if ancestor == descendant {
		return false
	}
	return isPathWithin(descendant, ancestor)
}
