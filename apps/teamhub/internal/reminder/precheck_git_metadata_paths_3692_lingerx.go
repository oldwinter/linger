package reminder

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	maxConfinedPathSymlinkHops    = 40
	maxConfinedPathWalkSteps      = 4096
	maxGitReftableTablesListBytes = 256 << 10
	maxGitReftableEntries         = 4096
)

var errConfinedWorkspacePathUnsafe = errors.New("path cannot be resolved safely inside confined workspace")

// resolveConfinedDirectoryNoLexicalClean resolves rawTarget relative to baseDir
// (or from the OS filesystem root when rawTarget is absolute) by walking raw
// path segments left-to-right without calling filepath.Clean or filepath.Join
// on rawTarget first. Any symlink or reparse point encountered once inside
// resolvedRoot fails closed immediately, preventing POSIX symlink/.. lexical
// collapse from desynchronizing Go confinement from OS kernel path lookup while
// still resolving OS-level symlinks above resolvedRoot (such as macOS /var ->
// /private/var) in absolute worktree gitdir pointers.
func resolveConfinedDirectoryNoLexicalClean(resolvedRoot, baseDir, rawTarget string) (string, error) {
	if resolvedRoot == "" || rawTarget == "" || strings.ContainsRune(rawTarget, '\x00') {
		return "", errConfinedWorkspacePathUnsafe
	}
	cleanRoot := filepath.Clean(resolvedRoot)
	rootInfo, rootErr := os.Stat(cleanRoot)
	if rootErr != nil || !rootInfo.IsDir() {
		return "", errConfinedWorkspacePathUnsafe
	}
	rootVolume := filepath.VolumeName(cleanRoot)

	isAbs, absRoot, rawSegs, ok := splitRawPathNoClean(rawTarget, rootVolume, false)
	if !ok {
		return "", errConfinedWorkspacePathUnsafe
	}

	var (
		cur         string
		enteredRoot bool
	)
	if isAbs {
		cur = absRoot
		enteredRoot = isPathInsideRootForWalk(cleanRoot, cur)
	} else {
		if baseDir == "" {
			return "", errConfinedWorkspacePathUnsafe
		}
		cleanBase := filepath.Clean(baseDir)
		evalBase, err := filepath.EvalSymlinks(cleanBase)
		if err != nil {
			return "", errConfinedWorkspacePathUnsafe
		}
		evalBase = filepath.Clean(evalBase)
		if evalBase != cleanBase {
			return "", errConfinedWorkspacePathUnsafe
		}
		if rel, relErr := filepath.Rel(cleanRoot, cleanBase); relErr != nil || !isWithinPrecheckRel(rel) {
			return "", errConfinedWorkspacePathUnsafe
		}
		baseInfo, statErr := os.Lstat(cleanBase)
		if statErr != nil || baseInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(cleanBase, baseInfo) || !baseInfo.IsDir() {
			return "", errConfinedWorkspacePathUnsafe
		}
		cur = cleanBase
		enteredRoot = true
	}

	pending := make([]string, len(rawSegs))
	copy(pending, rawSegs)
	symlinkHops := 0
	steps := 0

	for len(pending) > 0 {
		steps++
		if steps > maxConfinedPathWalkSteps {
			return "", errConfinedWorkspacePathUnsafe
		}
		seg := pending[0]
		pending = pending[1:]

		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if enteredRoot {
				if isSamePathForWalk(cleanRoot, cur) {
					return "", errConfinedWorkspacePathUnsafe
				}
				if curInfo, lerr := os.Lstat(cur); lerr != nil || os.SameFile(rootInfo, curInfo) {
					return "", errConfinedWorkspacePathUnsafe
				}
				cur = filepath.Dir(cur)
				continue
			}
			cur = filepath.Dir(cur)
			if isPathInsideRootForWalk(cleanRoot, cur) {
				enteredRoot = true
			}
			continue
		}
		if runtime.GOOS == "windows" && strings.ContainsRune(seg, ':') {
			return "", errConfinedWorkspacePathUnsafe
		}

		next := joinSingleRawSegment(cur, seg)
		info, lerr := os.Lstat(next)
		if lerr != nil {
			return "", errConfinedWorkspacePathUnsafe
		}
		isLink := info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(next, info)
		if isLink {
			if enteredRoot {
				return "", errConfinedWorkspacePathUnsafe
			}
			symlinkHops++
			if symlinkHops > maxConfinedPathSymlinkHops {
				return "", errConfinedWorkspacePathUnsafe
			}
			linkTarget, rerr := os.Readlink(next)
			if rerr != nil {
				return "", errConfinedWorkspacePathUnsafe
			}
			linkAbs, linkRoot, linkSegs, linkOK := splitRawPathNoClean(linkTarget, rootVolume, true)
			if !linkOK || len(linkSegs)+len(pending) > maxConfinedPathWalkSteps {
				return "", errConfinedWorkspacePathUnsafe
			}
			if linkAbs {
				cur = linkRoot
				enteredRoot = isPathInsideRootForWalk(cleanRoot, cur)
			}
			expanded := make([]string, 0, len(linkSegs)+len(pending))
			expanded = append(expanded, linkSegs...)
			expanded = append(expanded, pending...)
			pending = expanded
			continue
		}
		if !info.IsDir() {
			return "", errConfinedWorkspacePathUnsafe
		}
		cur = next
		if !enteredRoot && (os.SameFile(rootInfo, info) || isPathInsideRootForWalk(cleanRoot, cur)) {
			enteredRoot = true
		}
	}

	finalInfo, lerr := os.Lstat(cur)
	if lerr != nil || finalInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(cur, finalInfo) || !finalInfo.IsDir() {
		return "", errConfinedWorkspacePathUnsafe
	}
	evalCur, evalErr := filepath.EvalSymlinks(cur)
	if evalErr != nil {
		return "", errConfinedWorkspacePathUnsafe
	}
	evalCur = filepath.Clean(evalCur)
	evalInfo, statErr := os.Stat(evalCur)
	if statErr != nil || !evalInfo.IsDir() || !os.SameFile(finalInfo, evalInfo) {
		return "", errConfinedWorkspacePathUnsafe
	}
	rel, relErr := filepath.Rel(cleanRoot, evalCur)
	if relErr != nil || !isWithinPrecheckRel(rel) {
		return "", errConfinedWorkspacePathUnsafe
	}
	return evalCur, nil
}

func resolveConfinedNonProtectedDirectoryNoLexicalClean(resolvedRoot, baseDir, rawTarget string) (string, error) {
	resolved, err := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, baseDir, rawTarget)
	if err != nil {
		return "", errConfinedWorkspacePathUnsafe
	}
	rel, err := filepath.Rel(filepath.Clean(resolvedRoot), resolved)
	if err != nil || !isWithinPrecheckRel(rel) {
		return "", errConfinedWorkspacePathUnsafe
	}
	if rel != "." && isProtectedPrecheckPath(rel) {
		return "", errConfinedWorkspacePathUnsafe
	}
	return resolved, nil
}

func splitRawPathNoClean(rawPath, rootVolume string, allowExtendedDrivePrefix bool) (isAbs bool, rootPrefix string, segments []string, ok bool) {
	if rawPath == "" || strings.ContainsRune(rawPath, '\x00') {
		return false, "", nil, false
	}
	if runtime.GOOS != "windows" {
		if strings.HasPrefix(rawPath, "/") {
			return true, "/", strings.Split(rawPath[1:], "/"), true
		}
		return false, "", strings.Split(rawPath, "/"), true
	}

	work := rawPath
	if allowExtendedDrivePrefix && (strings.HasPrefix(work, `\\?\`) || strings.HasPrefix(work, `\??\`)) {
		trimmed := work[4:]
		if len(trimmed) < 3 || !isASCIIAlpha(trimmed[0]) || trimmed[1] != ':' || (trimmed[2] != '\\' && trimmed[2] != '/') {
			return false, "", nil, false
		}
		work = trimmed
	}
	if strings.HasPrefix(work, `\\`) || strings.HasPrefix(work, "//") {
		return false, "", nil, false
	}
	if len(work) >= 2 && isASCIIAlpha(work[0]) && work[1] == ':' {
		if len(work) < 3 || (work[2] != '\\' && work[2] != '/') {
			return false, "", nil, false
		}
		vol := work[:2]
		if rootVolume != "" && strings.EqualFold(vol, rootVolume) {
			vol = rootVolume
		}
		return true, vol + `\`, splitWindowsRawSegments(work[3:]), true
	}
	if strings.HasPrefix(work, `\`) || strings.HasPrefix(work, "/") {
		return false, "", nil, false
	}
	return false, "", splitWindowsRawSegments(work), true
}

func splitWindowsRawSegments(rest string) []string {
	var out []string
	start := 0
	for i := 0; i < len(rest); i++ {
		if rest[i] == '/' || rest[i] == '\\' {
			out = append(out, rest[start:i])
			start = i + 1
		}
	}
	out = append(out, rest[start:])
	return out
}

func joinSingleRawSegment(cur, seg string) string {
	if cur == "" {
		return seg
	}
	sep := string(filepath.Separator)
	if strings.HasSuffix(cur, sep) {
		return cur + seg
	}
	return cur + sep + seg
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isPathInsideRootForWalk(cleanRoot, candidate string) bool {
	cleanCand := filepath.Clean(candidate)
	if rel, err := filepath.Rel(cleanRoot, cleanCand); err == nil && isWithinPrecheckRel(rel) {
		return true
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		if rel, err := filepath.Rel(strings.ToLower(cleanRoot), strings.ToLower(cleanCand)); err == nil && isWithinPrecheckRel(rel) {
			return true
		}
	}
	return false
}

func isSamePathForWalk(cleanRoot, candidate string) bool {
	cleanCand := filepath.Clean(candidate)
	if cleanCand == cleanRoot {
		return true
	}
	return (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && strings.EqualFold(cleanCand, cleanRoot)
}

// verifyConfinedGitReftableTablesList checks that when <gitDir>/reftable exists
// inside resolvedRoot, reftable is a real non-symlink directory, tables.list is
// a regular single-link file containing only strict single-segment .ref names,
// and every listed .ref table exists directly under <gitDir>/reftable as a
// regular single-link file.
func verifyConfinedGitReftableTablesList(resolvedRoot, gitDir string) error {
	if resolvedRoot == "" || gitDir == "" {
		return errors.New("git reftable metadata is unsafe")
	}
	cleanGitDir, err := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, resolvedRoot, gitDir)
	if err != nil {
		return errors.New("git reftable metadata is unsafe")
	}
	reftableDir := joinSingleRawSegment(cleanGitDir, "reftable")
	info, lerr := os.Lstat(reftableDir)
	if errors.Is(lerr, os.ErrNotExist) {
		return nil
	}
	if lerr != nil || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(reftableDir, info) || !info.IsDir() {
		return errors.New("git reftable metadata is unsafe")
	}
	resolvedReftableDir, dirErr := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, cleanGitDir, "reftable")
	if dirErr != nil || resolvedReftableDir != reftableDir {
		return errors.New("git reftable metadata is unsafe")
	}
	return verifyConfinedGitReftableDir(resolvedReftableDir)
}

func verifyConfinedGitReftableDir(reftableDir string) error {
	tablesPath := joinSingleRawSegment(reftableDir, "tables.list")
	raw, err := readBoundedRegularSingleLinkFile(tablesPath, maxGitReftableTablesListBytes)
	if err != nil {
		return errors.New("git reftable metadata is unsafe")
	}
	for _, b := range raw {
		if b == 0 || b == '\r' || b == 0x7f || (b < 0x20 && b != '\n') {
			return errors.New("git reftable metadata is unsafe")
		}
	}
	if len(raw) == 0 {
		return nil
	}
	content := string(raw)
	content = strings.TrimSuffix(content, "\n")
	if content == "" {
		return errors.New("git reftable metadata is unsafe")
	}
	lines := strings.Split(content, "\n")
	if len(lines) > maxGitReftableEntries {
		return errors.New("git reftable metadata is unsafe")
	}
	for _, line := range lines {
		if line == "" || line != strings.TrimSpace(line) || !isValidGitReftableEntryName(line) {
			return errors.New("git reftable metadata is unsafe")
		}
		refPath := joinSingleRawSegment(reftableDir, line)
		if err := verifyExistingRegularSingleLinkFile(refPath); err != nil {
			return errors.New("git reftable metadata is unsafe")
		}
	}
	return nil
}

func isValidGitReftableEntryName(name string) bool {
	if len(name) <= len(".ref") || len(name) > 255 || !strings.HasSuffix(name, ".ref") {
		return false
	}
	if strings.Contains(name, "..") {
		return false
	}
	first := name[0]
	if !isASCIIAlpha(first) && !(first >= '0' && first <= '9') {
		return false
	}
	for i := 1; i < len(name); i++ {
		c := name[i]
		if isASCIIAlpha(c) || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-' {
			continue
		}
		return false
	}
	return true
}

func isGitRefNamespaceTail(tail string) bool {
	return tail == "refs" || strings.HasPrefix(tail, "refs/") ||
		tail == "logs/refs" || strings.HasPrefix(tail, "logs/refs/")
}

func isGitReftableDirRelPath(childRel, childPath string) bool {
	if childRel == "reftable" {
		return true
	}
	if isGitRefNamespaceTail(childRel) {
		return false
	}
	if rest, ok := strings.CutPrefix(childRel, "worktrees/"); ok {
		wtName, tail, hasSlash := strings.Cut(rest, "/")
		if hasSlash && wtName != "" && tail == "reftable" {
			return true
		}
	}
	if (!strings.HasPrefix(childRel, "worktrees/") && !strings.HasPrefix(childRel, "modules/")) ||
		!strings.HasSuffix(childRel, "/reftable") {
		return false
	}
	parentRel := strings.TrimSuffix(childRel, "/reftable")
	if parentRel == "worktrees" || parentRel == "modules" {
		return false
	}
	parentDir := filepath.Dir(childPath)
	parts := strings.Split(parentRel, "/")
	curAncestorDir := parentDir
	for i := len(parts) - 1; i >= 2; i-- {
		curAncestorDir = filepath.Dir(curAncestorDir)
		tail := strings.Join(parts[i:], "/")
		if !isGitRefNamespaceTail(tail) {
			continue
		}
		if _, err := os.Lstat(joinSingleRawSegment(curAncestorDir, "HEAD")); err == nil {
			return false
		}
	}
	_, err := os.Lstat(joinSingleRawSegment(parentDir, "HEAD"))
	return err == nil
}

const maxGitNestedDotGitCount = 256

type confinedNestedGitRepo struct {
	repoDir string
	gitDir  string
}

type gitMetadataWalkBudget struct {
	metaVisited map[string]struct{}
	treeVisited map[string]struct{}
	entriesSeen int
	nestedCount int
	nestedRepos []confinedNestedGitRepo
}

func newGitMetadataWalkBudget() *gitMetadataWalkBudget {
	return &gitMetadataWalkBudget{
		metaVisited: make(map[string]struct{}, 4),
		treeVisited: make(map[string]struct{}, 4),
	}
}

func verifyConfinedGitDirMetadataWithBudget(resolvedRoot, gitDir string, budget *gitMetadataWalkBudget) error {
	if budget == nil {
		budget = newGitMetadataWalkBudget()
	}
	cleanGitDir := filepath.Clean(gitDir)
	if _, seen := budget.metaVisited[cleanGitDir]; seen {
		return nil
	}
	headPath := filepath.Join(cleanGitDir, "HEAD")
	headInfo, err := os.Lstat(headPath)
	if err != nil || headInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(headPath, headInfo) || !headInfo.Mode().IsRegular() {
		return errors.New("git repository HEAD is missing or unsafe")
	}
	if err := rejectHardLinkPrecheckFile(headPath); err != nil {
		return errors.New("git repository HEAD hardlink is forbidden")
	}
	if err := verifyConfinedGitDirTree(cleanGitDir, false, budget.treeVisited, &budget.entriesSeen); err != nil {
		return err
	}
	if err := verifyConfinedGitReftableTablesList(resolvedRoot, cleanGitDir); err != nil {
		return err
	}
	if err := verifyConfinedGitAlternates(resolvedRoot, cleanGitDir, budget.treeVisited, &budget.entriesSeen); err != nil {
		return err
	}
	resolvedCommon, hasCommon, commonErr := resolveConfinedGitCommonDir(resolvedRoot, cleanGitDir)
	if commonErr != nil {
		return commonErr
	}
	if hasCommon {
		if err := verifyConfinedGitDirTree(resolvedCommon, false, budget.treeVisited, &budget.entriesSeen); err != nil {
			return err
		}
		if err := verifyConfinedGitReftableTablesList(resolvedRoot, resolvedCommon); err != nil {
			return err
		}
		if err := verifyConfinedGitAlternates(resolvedRoot, resolvedCommon, budget.treeVisited, &budget.entriesSeen); err != nil {
			return err
		}
	}
	budget.metaVisited[cleanGitDir] = struct{}{}
	return nil
}
