//go:build linux

package sandbox

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

func resolveSealedFileForBwrap(raw string) (string, bool, error) {
	clean := filepath.Clean(raw)
	info, err := os.Lstat(clean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("inspect sealed file %q: %w", clean, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", false, fmt.Errorf("sealed file %q must not be a symlink", clean)
	}
	if !info.Mode().IsRegular() {
		return "", false, fmt.Errorf("sealed file %q must be a regular file", clean)
	}
	parent := filepath.Dir(clean)
	resolvedParent, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", false, fmt.Errorf("resolve sealed file parent %q: %w", parent, err)
	}
	canonical := filepath.Join(filepath.Clean(resolvedParent), filepath.Base(clean))
	canonInfo, err := os.Lstat(canonical)
	if err != nil {
		return "", false, fmt.Errorf("verify canonical sealed file %q: %w", canonical, err)
	}
	if canonInfo.Mode()&os.ModeSymlink != 0 || !canonInfo.Mode().IsRegular() {
		return "", false, fmt.Errorf("canonical sealed file %q must be a regular non-symlink file", canonical)
	}
	if !os.SameFile(info, canonInfo) {
		return "", false, fmt.Errorf("sealed file %q changed during resolution", clean)
	}
	return canonical, true, nil
}

func resolveSealedFilesForBwrap(paths []string) ([]string, error) {
	if len(paths) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{}, len(paths))
	out := make([]string, 0, len(paths))
	for _, raw := range paths {
		canonical, exists, err := resolveSealedFileForBwrap(raw)
		if err != nil {
			return nil, err
		}
		if !exists {
			continue
		}
		if _, dup := seen[canonical]; dup {
			continue
		}
		seen[canonical] = struct{}{}
		out = append(out, canonical)
	}
	slices.Sort(out)
	return out, nil
}

func linuxPathDepth(p string) int {
	clean := filepath.Clean(p)
	if clean == "/" {
		return 0
	}
	return strings.Count(clean, "/")
}

func sortPathsShallowestFirst(paths []string) {
	slices.SortFunc(paths, func(a, b string) int {
		da, db := linuxPathDepth(a), linuxPathDepth(b)
		if da != db {
			return da - db
		}
		return strings.Compare(a, b)
	})
}

func isPathWithinAny(candidate string, roots []string) bool {
	for _, root := range roots {
		if root != "" && isPathWithin(candidate, root) {
			return true
		}
	}
	return false
}

// collectBwrapPinAncestors returns the deduplicated ancestor directories (sorted
// shallowest-to-deepest) that must be bind-mounted before per-file --ro-bind
// mounts so every enclosing writable directory becomes a VFS mountpoint. That
// prevents directory rename and RENAME_EXCHANGE attacks from swapping out an
// ancestor directory around a sealed file while leaving sibling writes inside
// those directories intact.
func collectBwrapPinAncestors(
	sealedFiles []string,
	readOnlySweep bool,
	writablePaths []string,
	alreadyMounted map[string]struct{},
	readOnlyDirs []string,
) []string {
	if len(sealedFiles) == 0 {
		return nil
	}
	seen := make(map[string]struct{})
	var ancestors []string
	for _, file := range sealedFiles {
		cur := filepath.Dir(filepath.Clean(file))
		for cur != "" && cur != "/" && cur != "." {
			if _, ok := alreadyMounted[cur]; !ok &&
				cur != "/dev" && cur != "/proc" && cur != "/sys" && cur != "/dev/pts" {
				var include bool
				if readOnlySweep {
					include = isPathWithinAny(cur, writablePaths)
				} else {
					include = !isPathWithinAny(cur, readOnlyDirs)
				}
				if include {
					if _, dup := seen[cur]; !dup {
						seen[cur] = struct{}{}
						ancestors = append(ancestors, cur)
					}
				}
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	sortPathsShallowestFirst(ancestors)
	return ancestors
}

func buildBwrapBaseArgs(policy Policy) (args []string, mounted map[string]struct{}, writableCanonical []string) {
	mounted = map[string]struct{}{
		"/":     {},
		"/dev":  {},
		"/proc": {},
	}
	args = []string{"--die-with-parent"}
	if policy.ReadOnlySweep {
		args = append(args, "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc")
		if _, err := os.Stat("/dev/pts"); err == nil {
			args = append(args, "--dev-bind", "/dev/pts", "/dev/pts")
			mounted["/dev/pts"] = struct{}{}
		}
		if _, err := os.Stat("/sys"); err == nil {
			args = append(args, "--ro-bind", "/sys", "/sys")
			mounted["/sys"] = struct{}{}
		}
		for _, p := range canonicalList(policy.WritablePaths) {
			if _, statErr := os.Stat(p); statErr == nil && !slices.Contains(writableCanonical, p) {
				writableCanonical = append(writableCanonical, p)
			}
		}
		sortPathsShallowestFirst(writableCanonical)
		for _, p := range writableCanonical {
			if _, exists := mounted[p]; exists {
				continue
			}
			args = append(args, "--bind", p, p)
			mounted[p] = struct{}{}
		}
		return args, mounted, writableCanonical
	}

	args = append(args, "--bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc")
	if _, err := os.Stat("/dev/pts"); err == nil {
		args = append(args, "--dev-bind", "/dev/pts", "/dev/pts")
		mounted["/dev/pts"] = struct{}{}
	}
	if _, err := os.Stat("/sys"); err == nil {
		args = append(args, "--ro-bind", "/sys", "/sys")
		mounted["/sys"] = struct{}{}
	}
	for _, mount := range []string{"/tmp", "/run", "/dev/shm"} {
		if _, err := os.Stat(mount); err == nil {
			args = append(args, "--bind", mount, mount)
			mounted[mount] = struct{}{}
		}
	}
	for _, p := range canonicalList(policy.WritablePaths) {
		if !slices.Contains(writableCanonical, p) {
			writableCanonical = append(writableCanonical, p)
		}
	}
	return args, mounted, writableCanonical
}

// buildBwrapSealLayerArgs constructs the outer Bubblewrap command that pins
// every writable ancestor directory with --bind and seals each regular file in
// sealedFiles with --ro-bind before executing the inner Landlock helper.
// DeniedPaths and ReadOnlyPaths enforcement stays in the inner Landlock layer
// so denied credentials return EACCES rather than disappearing behind a tmpfs.
func buildBwrapSealLayerArgs(policy Policy, sealedFiles []string, innerBin string, innerArgs []string) []string {
	bwrapArgs, mounted, writableCanonical := buildBwrapBaseArgs(policy)
	ancestors := collectBwrapPinAncestors(sealedFiles, policy.ReadOnlySweep, writableCanonical, mounted, nil)
	for _, anc := range ancestors {
		bwrapArgs = append(bwrapArgs, "--bind", anc, anc)
	}
	for _, file := range sealedFiles {
		bwrapArgs = append(bwrapArgs, "--ro-bind", file, file)
	}
	bwrapArgs = append(bwrapArgs, "--", innerBin)
	bwrapArgs = append(bwrapArgs, innerArgs...)
	return bwrapArgs
}

func buildBwrapArgsChecked(policy Policy, resolvedBin string, targetArgs []string) ([]string, error) {
	bwrapArgs, mounted, writableCanonical := buildBwrapBaseArgs(policy)
	sealedFiles, err := resolveSealedFilesForBwrap(policy.SealedFilesInWritableDirs)
	if err != nil {
		return nil, err
	}

	var roDirs []string
	var roFiles []string
	addUnique := func(dst *[]string, item string) {
		if !slices.Contains(*dst, item) {
			*dst = append(*dst, item)
		}
	}

	for _, raw := range policy.ReadOnlyPaths {
		clean := filepath.Clean(raw)
		info, statErr := os.Lstat(clean)
		if statErr != nil {
			if errors.Is(statErr, os.ErrNotExist) {
				continue
			}
			return nil, fmt.Errorf("inspect read-only path %q: %w", clean, statErr)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			parentCanonical := resolvePathPreserveMissing(filepath.Dir(clean))
			if isPathWithinAny(clean, policy.WritablePaths) || isPathWithinAny(parentCanonical, writableCanonical) {
				return nil, fmt.Errorf("read-only path %q inside writable directory must not be a symlink", clean)
			}
			resolved := resolvePathPreserveMissing(clean)
			targetInfo, rerr := os.Lstat(resolved)
			if rerr != nil || targetInfo.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if targetInfo.IsDir() {
				addUnique(&roDirs, resolved)
			} else if targetInfo.Mode().IsRegular() {
				addUnique(&roFiles, resolved)
			}
			continue
		}
		if info.IsDir() {
			addUnique(&roDirs, resolvePathPreserveMissing(clean))
			continue
		}
		if info.Mode().IsRegular() {
			canonical, exists, fileErr := resolveSealedFileForBwrap(clean)
			if fileErr != nil {
				return nil, fileErr
			}
			if exists {
				addUnique(&roFiles, canonical)
			}
			continue
		}
		return nil, fmt.Errorf("read-only path %q must be a regular file or directory", clean)
	}

	sortPathsShallowestFirst(roDirs)
	allSealedFiles := make([]string, 0, len(roFiles)+len(sealedFiles))
	for _, f := range roFiles {
		addUnique(&allSealedFiles, f)
	}
	for _, f := range sealedFiles {
		addUnique(&allSealedFiles, f)
	}
	slices.Sort(allSealedFiles)

	ancestors := collectBwrapPinAncestors(allSealedFiles, policy.ReadOnlySweep, writableCanonical, mounted, roDirs)
	for _, anc := range ancestors {
		bwrapArgs = append(bwrapArgs, "--bind", anc, anc)
	}
	for _, dir := range roDirs {
		bwrapArgs = append(bwrapArgs, "--ro-bind", dir, dir)
	}
	for _, file := range allSealedFiles {
		bwrapArgs = append(bwrapArgs, "--ro-bind", file, file)
	}

	seenDenied := make(map[string]struct{})
	for _, p := range canonicalList(slices.Concat(policy.DeniedPaths, policy.DeniedUnixSockets)) {
		if _, dup := seenDenied[p]; dup {
			continue
		}
		seenDenied[p] = struct{}{}
		info, statErr := os.Stat(p)
		if statErr != nil {
			continue
		}
		if info.IsDir() {
			bwrapArgs = append(bwrapArgs, "--tmpfs", p)
		} else {
			bwrapArgs = append(bwrapArgs, "--ro-bind", "/dev/null", p)
		}
	}
	bwrapArgs = append(bwrapArgs, "--", resolvedBin)
	bwrapArgs = append(bwrapArgs, targetArgs...)
	return bwrapArgs, nil
}
