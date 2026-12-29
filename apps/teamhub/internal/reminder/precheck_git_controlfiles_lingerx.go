package reminder

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	maxGitControlWalkDepth   = 32
	maxGitControlWalkDirs    = 16384
	maxGitControlWalkEntries = 262144
)

var gitWorkingTreeControlFiles = []string{
	".gitattributes",
	".mailmap",
	".gitignore",
	".gitmodules",
}

func isGitWorkingTreeControlFileName(name string) bool {
	switch len(name) {
	case len(".mailmap"):
		return strings.EqualFold(name, ".mailmap")
	case len(".gitignore"):
		return strings.EqualFold(name, ".gitignore")
	case len(".gitmodules"):
		return strings.EqualFold(name, ".gitmodules")
	case len(".gitattributes"):
		return strings.EqualFold(name, ".gitattributes")
	default:
		return false
	}
}

// isGitControlFilePathBytes reports whether a slash-separated Git index path's
// basename is one of Git's working-tree control files using a zero-allocation
// byte check so large 131k+ tracked index scans stay allocation-free.
func isGitControlFilePathBytes(relPath []byte) bool {
	if len(relPath) < len(".mailmap") {
		return false
	}
	last := relPath[len(relPath)-1]
	switch last {
	case 's', 'S', 'e', 'E', 'p', 'P':
	default:
		return false
	}
	base := relPath
	if idx := bytes.LastIndexByte(relPath, '/'); idx >= 0 {
		base = relPath[idx+1:]
	}
	switch len(base) {
	case len(".mailmap"):
		return bytes.EqualFold(base, []byte(".mailmap"))
	case len(".gitignore"):
		return bytes.EqualFold(base, []byte(".gitignore"))
	case len(".gitmodules"):
		return bytes.EqualFold(base, []byte(".gitmodules"))
	case len(".gitattributes"):
		return bytes.EqualFold(base, []byte(".gitattributes"))
	default:
		return false
	}
}

func verifyConfinedGitControlFileOnDisk(fullPath string) bool {
	info, err := os.Lstat(fullPath)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(fullPath, info) || !info.Mode().IsRegular() {
		return false
	}
	links, lerr := precheckFileLinkCount(fullPath, info)
	if errors.Is(lerr, os.ErrNotExist) {
		return true
	}
	return lerr == nil && links == 1
}

func verifyConfinedGitControlFilesInDir(dir string) bool {
	for _, name := range gitWorkingTreeControlFiles {
		if !verifyConfinedGitControlFileOnDisk(filepath.Join(dir, name)) {
			return false
		}
	}
	return true
}

func verifyConfinedGitAncestorControlDirs(topLevel, relSlash string, checkedDirs map[string]uint8) bool {
	trimmed := strings.Trim(strings.ReplaceAll(relSlash, `\`, "/"), "/")
	if trimmed == "" || trimmed == "." {
		return true
	}
	parts := strings.Split(trimmed, "/")
	for i := 1; i <= len(parts); i++ {
		seg := parts[i-1]
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
		ancestor := strings.Join(parts[:i], "/")
		if state, done := checkedDirs[ancestor]; done {
			if state == gitCheckedDirMissing {
				return true
			}
			continue
		}
		if len(checkedDirs) >= maxGitCheckedDirsCache {
			clear(checkedDirs)
		}
		dirPath := filepath.Join(topLevel, filepath.FromSlash(ancestor))
		dinfo, derr := os.Lstat(dirPath)
		if errors.Is(derr, os.ErrNotExist) {
			checkedDirs[ancestor] = gitCheckedDirMissing
			return true
		}
		if derr != nil || dinfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(dirPath, dinfo) {
			return false
		}
		if !dinfo.IsDir() {
			return true
		}
		if !verifyConfinedGitControlFilesInDir(dirPath) {
			return false
		}
		checkedDirs[ancestor] = gitCheckedDirPresent
	}
	return true
}

// verifyConfinedGitControlFiles audits working-tree Git control files
// (.gitattributes, .mailmap, .gitignore, .gitmodules) against symlinks and
// multi-link hardlinks across the repository root, all ancestors of the
// effective -C directory and path operands, and (for status/ls-files) bounded
// untracked subdirectories. It returns the verified repository topLevel so
// callers do not re-resolve it.
func verifyConfinedGitControlFiles(
	inv parsedReadOnlyGitInvocation,
	workDir, resolvedRoot string,
) (topLevel string, ok bool) {
	if resolvedRoot == "" {
		return "", false
	}
	effectiveDir := workDir
	for _, cDir := range inv.globalCDirs {
		effectiveDir = filepath.Join(effectiveDir, cDir)
	}
	resolvedEff, err := resolveDirectoryInsideRoot(resolvedRoot, effectiveDir)
	if err != nil {
		return "", false
	}
	topLevel, _, err = findConfinedGitRepoRoot(resolvedRoot, resolvedEff)
	if err != nil {
		return "", false
	}
	if !verifyConfinedGitControlFilesInDir(topLevel) {
		return "", false
	}

	checkedDirs := make(map[string]uint8, 16)
	auditTargetDir := func(absPath string) bool {
		rel, relErr := filepath.Rel(topLevel, filepath.Clean(absPath))
		if relErr != nil || !isWithinPrecheckRel(rel) || rel == "." {
			return true
		}
		return verifyConfinedGitAncestorControlDirs(topLevel, filepath.ToSlash(rel), checkedDirs)
	}
	auditOperandPath := func(raw string) bool {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			return true
		}
		slashed := strings.ReplaceAll(trimmed, `\`, "/")
		if strings.HasPrefix(slashed, "/") || strings.ContainsRune(slashed, '\x00') {
			return true
		}
		absPath := filepath.Clean(filepath.Join(resolvedEff, filepath.FromSlash(slashed)))
		if !auditTargetDir(filepath.Dir(absPath)) {
			return false
		}
		return auditTargetDir(absPath)
	}

	if !auditTargetDir(resolvedEff) {
		return "", false
	}
	for _, p := range inv.flagPathArgs {
		if !auditOperandPath(p) {
			return "", false
		}
	}
	for _, spec := range inv.lineRangeSpecs {
		if filePath, parsed := extractGitLineRangeFilePath(spec); parsed {
			if !auditOperandPath(filePath) {
				return "", false
			}
		}
	}
	for _, arg := range inv.positionalArgs {
		if _, pathPart, _, isRevPath := splitGitRevPathSpec(arg); isRevPath {
			if !auditOperandPath(pathPart) {
				return "", false
			}
			continue
		}
		if !auditOperandPath(arg) {
			return "", false
		}
	}

	if inv.subcommand == "status" || inv.subcommand == "ls-files" {
		if !verifyConfinedGitWorkingTreeUntrackedControlDirs(topLevel) {
			return "", false
		}
	}
	return topLevel, true
}

func verifyConfinedGitWorkingTreeUntrackedControlDirs(topLevel string) bool {
	type walkNode struct {
		dir   string
		depth int
	}
	stack := []walkNode{{dir: topLevel, depth: 0}}
	dirsVisited := 0
	entriesVisited := 0

	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		dirsVisited++
		if dirsVisited > maxGitControlWalkDirs {
			return false
		}

		f, err := os.Open(cur.dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return false
		}
		dirOK := func() bool {
			defer func() { _ = f.Close() }()
			for {
				batch, rerr := f.ReadDir(256)
				for _, de := range batch {
					entriesVisited++
					if entriesVisited > maxGitControlWalkEntries {
						return false
					}
					name := de.Name()
					if name == ".git" {
						continue
					}
					childPath := filepath.Join(cur.dir, name)
					if isGitWorkingTreeControlFileName(name) {
						if !verifyConfinedGitControlFileOnDisk(childPath) {
							return false
						}
						continue
					}
					typ := de.Type()
					if typ&os.ModeSymlink != 0 {
						continue
					}
					if !typ.IsDir() {
						continue
					}
					linfo, lerr := os.Lstat(childPath)
					if errors.Is(lerr, os.ErrNotExist) {
						continue
					}
					if lerr != nil {
						return false
					}
					if linfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(childPath, linfo) || !linfo.IsDir() {
						continue
					}
					if cur.depth+1 > maxGitControlWalkDepth {
						return false
					}
					stack = append(stack, walkNode{dir: childPath, depth: cur.depth + 1})
				}
				if errors.Is(rerr, io.EOF) {
					return true
				}
				if rerr != nil {
					return false
				}
			}
		}()
		if !dirOK {
			return false
		}
	}
	return true
}
