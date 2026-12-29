package precheck

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const maxConfineSymlinkHops = 40

type confinePathEntry struct {
	exists    bool
	isReparse bool
	isSymlink bool
	isDir     bool
	linkCount int64
}

type confineFS struct {
	// rejectSymlinks fails closed on all symlinks and reparse points inside
	// grantRoot (used on Windows where NTFS junctions, mount points, and
	// symlinks must never be traversed). On Unix, symlinks are resolved and
	// strictly confined within grantRoot and verified against protected paths
	// and hardlink counts.
	rejectSymlinks       bool
	checkWindowsDotSpace bool
	evalSymlinks         func(string) (string, error)
	stat                 func(string) (os.FileInfo, error)
	inspectNoFollow      func(string) (confinePathEntry, error)
}

func (f confineFS) withDefaults() confineFS {
	def := defaultConfineFS()
	if f.evalSymlinks == nil {
		f.evalSymlinks = def.evalSymlinks
	}
	if f.stat == nil {
		f.stat = def.stat
	}
	if f.inspectNoFollow == nil {
		f.inspectNoFollow = def.inspectNoFollow
	}
	return f
}

func verifyConfinedSegments(resolvedRoot, rel string) error {
	return verifyConfinedSegmentsWithFS(resolvedRoot, rel, defaultConfineFS())
}

// verifyConfinedSegmentsWithFS walks every path segment of rel strictly below
// resolvedRoot from top to bottom. On Windows it rejects every reparse point
// (NTFS directory junctions, mount points, symlinks, and unknown reparse tags)
// before any missing-tail fallback can run, rejects non-directory intermediate
// segments, and rejects existing non-directory files whose link count is not 1.
// On Unix it confines every symlink segment strictly inside resolvedRoot,
// rejects protected/dangling/looping symlinks and non-directory intermediates,
// and rejects hardlink files (Nlink != 1).
func verifyConfinedSegmentsWithFS(resolvedRoot, rel string, fs confineFS) error {
	if rel == "" || rel == "." {
		return nil
	}
	fs = fs.withDefaults()
	rawParts := strings.Split(filepath.ToSlash(rel), "/")
	parts := make([]string, 0, len(rawParts))
	for _, seg := range rawParts {
		if seg == "" || seg == "." {
			continue
		}
		parts = append(parts, seg)
	}
	if len(parts) == 0 {
		return nil
	}

	cur := filepath.Clean(resolvedRoot)
	hops := 0

	for i, seg := range parts {
		isLast := i == len(parts)-1
		prevDir := cur
		nextCur := filepath.Join(prevDir, seg)

		entry, err := fs.inspectNoFollow(nextCur)
		if err != nil {
			return fmt.Errorf("path segment cannot be verified inside workspace grant: %w", err)
		}
		if fs.checkWindowsDotSpace {
			trimmedSeg := strings.TrimRight(seg, " .")
			if trimmedSeg != seg {
				if trimmedSeg == "" {
					return errors.New("invalid trailing dot or space path segment inside workspace grant")
				}
				altCur := filepath.Join(prevDir, trimmedSeg)
				altEntry, altErr := fs.inspectNoFollow(altCur)
				if altErr != nil {
					return fmt.Errorf("path segment cannot be verified inside workspace grant: %w", altErr)
				}
				if altEntry.exists {
					if altEntry.isReparse || (altEntry.isSymlink && fs.rejectSymlinks) {
						return errors.New("reparse point or directory junction is forbidden inside workspace grant")
					}
					if !isLast && !altEntry.isDir {
						return errors.New("cannot traverse non-directory path segment inside workspace grant")
					}
					if isLast && !altEntry.isDir {
						if err := verifySingleLinkCount(altEntry.linkCount); err != nil {
							return err
						}
					}
					if !entry.exists {
						nextCur = altCur
						entry = altEntry
					} else if !isLast && !entry.isReparse && !entry.isSymlink && entry.isDir && altEntry.isDir {
						nextCur = altCur
					}
				}
			}
		}

		if !entry.exists {
			// The immediate parent prevDir was already verified to be an
			// existing, real, non-reparse directory (or resolvedRoot at i == 0),
			// so a genuine not-found result marks a safe missing tail.
			return nil
		}
		if entry.isReparse {
			return errors.New("reparse point or directory junction is forbidden inside workspace grant")
		}
		if entry.isSymlink {
			if fs.rejectSymlinks {
				return errors.New("reparse point or symbolic link is forbidden inside workspace grant")
			}
			hops++
			if hops > maxConfineSymlinkHops {
				return errors.New("symlink loop is forbidden inside workspace grant")
			}
			resolvedSeg, rerr := fs.evalSymlinks(nextCur)
			if rerr != nil {
				return errors.New("dangling or unresolvable symlink cannot be resolved safely inside workspace grant")
			}
			resolvedSeg = filepath.Clean(resolvedSeg)
			segRel, relErr := filepath.Rel(resolvedRoot, resolvedSeg)
			if relErr != nil || !isWithinRel(segRel) {
				return errors.New("symlink target escapes workspace grant")
			}
			if segRel != "." && (permission.IsProtectedWorkspacePath(segRel) || hasProtectedDotEnvSegment(segRel)) {
				return errors.New("symlink target points to a protected workspace path")
			}
			targetEntry, tErr := fs.inspectNoFollow(resolvedSeg)
			if tErr != nil || !targetEntry.exists || targetEntry.isReparse || targetEntry.isSymlink {
				return errors.New("symlink target cannot be verified safely inside workspace grant")
			}
			if !isLast {
				if !targetEntry.isDir {
					return errors.New("cannot traverse non-directory path segment inside workspace grant")
				}
			} else if !targetEntry.isDir {
				if err := verifySingleLinkCount(targetEntry.linkCount); err != nil {
					return err
				}
			}
			cur = resolvedSeg
			continue
		}

		if !isLast {
			if !entry.isDir {
				return errors.New("cannot traverse non-directory path segment inside workspace grant")
			}
			cur = nextCur
			continue
		}
		if !entry.isDir {
			if err := verifySingleLinkCount(entry.linkCount); err != nil {
				return err
			}
		}
		cur = nextCur
	}
	return nil
}

func verifySingleLinkCount(linkCount int64) error {
	if linkCount > 1 {
		return fmt.Errorf("hardlink file (links=%d) is forbidden inside workspace grant", linkCount)
	}
	if linkCount != 1 {
		return errors.New("file link count cannot be verified inside workspace grant")
	}
	return nil
}

func evalSymlinksWithMissingTail(resolvedRoot, target string) (string, error) {
	return evalSymlinksWithMissingTailWithFS(resolvedRoot, target, defaultConfineFS())
}

func evalSymlinksWithMissingTailWithFS(resolvedRoot, target string, fs confineFS) (string, error) {
	fs = fs.withDefaults()
	cleanRoot := ""
	if resolvedRoot != "" {
		cleanRoot = filepath.Clean(resolvedRoot)
	}
	cleaned := filepath.Clean(target)
	var missing []string
	cur := cleaned
	for {
		resolved, err := fs.evalSymlinks(cur)
		if err == nil {
			cleanResolved := filepath.Clean(resolved)
			if cleanRoot == "" || cleanResolved != cleanRoot {
				entry, inspectErr := fs.inspectNoFollow(cleanResolved)
				if inspectErr != nil || !entry.exists || entry.isReparse || entry.isSymlink {
					return "", errors.New("reparse point or directory junction cannot be resolved safely")
				}
				if len(missing) > 0 && !entry.isDir {
					return "", syscall.ENOTDIR
				}
			} else if len(missing) > 0 {
				info, statErr := fs.stat(cleanResolved)
				if statErr != nil {
					return "", statErr
				}
				if !info.IsDir() {
					return "", syscall.ENOTDIR
				}
			}
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, cleanResolved)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if cleanRoot == "" || cur != cleanRoot {
			if entry, inspectErr := fs.inspectNoFollow(cur); inspectErr == nil && entry.exists && (entry.isReparse || entry.isSymlink) {
				return "", errors.New("dangling symlink or reparse point cannot be resolved safely")
			}
		}
		if cleanRoot != "" && cur == cleanRoot {
			return "", err
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		if cleanRoot == "" || parent != cleanRoot {
			if entry, inspectErr := fs.inspectNoFollow(parent); inspectErr == nil && entry.exists && (entry.isReparse || (entry.isSymlink && fs.rejectSymlinks)) {
				return "", errors.New("reparse point or directory junction ancestor cannot be resolved safely")
			}
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
}
