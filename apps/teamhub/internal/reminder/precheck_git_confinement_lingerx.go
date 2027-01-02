package reminder

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
)

const (
	maxGitMetadataFileBytes   = 4 << 10
	maxGitAlternatesFileBytes = 16 << 10
	maxGitInfoPacksBytes      = 256 << 10
	maxGitAlternatesDepth     = 8
	maxGitDirWalkDepth        = 32
	maxGitDirWalkEntries      = 131072
)

var gitCommitGraphHeader = []byte{'C', 'G', 'P', 'H', 1}

type parsedReadOnlyGitInvocation struct {
	subcommandIdx      int
	globalCDirs        []string
	subcommand         string
	subArgs            []string
	flagPathArgs       []string
	lineRangeSpecs     []string
	hasDoubleDash      bool
	preDoubleDashArgs  []string
	postDoubleDashArgs []string
	positionalArgs     []string
}

func parseReadOnlyGitInvocation(args []string) (parsedReadOnlyGitInvocation, bool) {
	var inv parsedReadOnlyGitInvocation
	idx := 0
	for idx < len(args) && strings.HasPrefix(args[idx], "-") {
		flag := args[idx]
		switch flag {
		case "--no-pager":
			idx++
		case "-C":
			rest := args[idx:]
			if len(rest) < 3 {
				return parsedReadOnlyGitInvocation{}, false
			}
			dir := rest[1]
			if dir == "" || strings.HasPrefix(dir, "-") || !validateGitPathOperandLexical(dir) {
				return parsedReadOnlyGitInvocation{}, false
			}
			inv.globalCDirs = append(inv.globalCDirs, dir)
			idx += 2
		default:
			return parsedReadOnlyGitInvocation{}, false
		}
	}
	if idx >= len(args) {
		return parsedReadOnlyGitInvocation{}, false
	}
	subcommand := args[idx]
	if subcommand == "branch" {
		subArgs := args[idx+1:]
		if !isAllowedReadOnlyGitBranchArgs(subArgs) {
			return parsedReadOnlyGitInvocation{}, false
		}
		inv.subcommandIdx = idx
		inv.subcommand = subcommand
		inv.subArgs = subArgs
		return inv, true
	}
	if !slices.Contains(allowedReadOnlyGitSubcommands, subcommand) {
		return parsedReadOnlyGitInvocation{}, false
	}

	inv.subcommandIdx = idx
	inv.subcommand = subcommand
	inv.subArgs = args[idx+1:]

	if hasPreDoubleDashBannedReadOnlyGitFlag(subcommand, inv.subArgs) {
		return parsedReadOnlyGitInvocation{}, false
	}

	afterOptions := false
	afterDoubleDash := false
	expectPathVal := false
	expectLineRangeVal := false
	expectNonPathVal := false
	expectGrepPatternVal := false
	isLineLogSubcmd := subcommand == "log" || subcommand == "show"
	grepHasExplicitPattern := false
	grepSeenPositionalPattern := false
	prevBareFlag := ""

	for _, arg := range inv.subArgs {
		if expectPathVal {
			expectPathVal = false
			prevBareFlag = ""
			if strings.HasPrefix(arg, "-") || !validateGitPathOperandLexical(arg) {
				return parsedReadOnlyGitInvocation{}, false
			}
			inv.flagPathArgs = append(inv.flagPathArgs, arg)
			continue
		}
		if expectLineRangeVal {
			expectLineRangeVal = false
			prevBareFlag = ""
			if strings.HasPrefix(arg, "-") || !validateGitLineRangeSpecLexical(arg) {
				return parsedReadOnlyGitInvocation{}, false
			}
			inv.lineRangeSpecs = append(inv.lineRangeSpecs, arg)
			continue
		}
		if expectGrepPatternVal {
			expectGrepPatternVal = false
			prevBareFlag = ""
			if strings.ContainsRune(arg, '\x00') || strings.HasPrefix(arg, "--") {
				return parsedReadOnlyGitInvocation{}, false
			}
			continue
		}
		if expectNonPathVal {
			expectNonPathVal = false
			prevBareFlag = ""
			if strings.ContainsRune(arg, '\x00') || strings.HasPrefix(arg, "-") {
				return parsedReadOnlyGitInvocation{}, false
			}
			continue
		}
		if !afterOptions && arg == "--" {
			if prevBareFlag != "" && !isVerifiedZeroArgBoolGitFlag(subcommand, prevBareFlag) {
				return parsedReadOnlyGitInvocation{}, false
			}
			prevBareFlag = ""
			afterOptions = true
			if subcommand != "grep" || grepHasExplicitPattern || grepSeenPositionalPattern {
				afterDoubleDash = true
				inv.hasDoubleDash = true
			}
			continue
		}
		if subcommand == "grep" && afterOptions && !afterDoubleDash &&
			(grepHasExplicitPattern || grepSeenPositionalPattern) && arg == "--" {
			prevBareFlag = ""
			afterDoubleDash = true
			inv.hasDoubleDash = true
			continue
		}
		if !afterOptions && strings.HasPrefix(arg, "-") {
			if flagName, _, _ := strings.Cut(arg, "="); flagName == "--end-of-options" {
				return parsedReadOnlyGitInvocation{}, false
			}
			if isBannedReadOnlyGitFlag(subcommand, arg) {
				return parsedReadOnlyGitInvocation{}, false
			}
			if strings.HasPrefix(arg, "--") {
				if name, eqVal, hasEq := strings.Cut(arg, "="); hasEq {
					prevBareFlag = ""
					if isGitPathValueFlag(name) {
						if eqVal != "" {
							if !validateGitPathOperandLexical(eqVal) {
								return parsedReadOnlyGitInvocation{}, false
							}
							inv.flagPathArgs = append(inv.flagPathArgs, eqVal)
						}
					} else if subcommand == "grep" {
						setsPattern, recognized := parseGitGrepEqLongFlag(name)
						if !recognized {
							return parsedReadOnlyGitInvocation{}, false
						}
						if setsPattern {
							grepHasExplicitPattern = true
						}
					}
					continue
				}
			}
			if isGitSeparatePathValueFlag(arg) {
				prevBareFlag = ""
				expectPathVal = true
				continue
			}
			if isLineLogSubcmd {
				if foundL, needsNextL, inlineSpec := extractGitLineRangeFlag(arg); foundL {
					prevBareFlag = ""
					if needsNextL {
						expectLineRangeVal = true
					} else {
						if !validateGitLineRangeSpecLexical(inlineSpec) {
							return parsedReadOnlyGitInvocation{}, false
						}
						inv.lineRangeSpecs = append(inv.lineRangeSpecs, inlineSpec)
					}
					continue
				}
			}
			if subcommand == "grep" {
				hasPattern, needsNext, recognized := parseGitGrepOption(arg)
				if !recognized {
					return parsedReadOnlyGitInvocation{}, false
				}
				if hasPattern {
					grepHasExplicitPattern = true
				}
				if needsNext {
					prevBareFlag = ""
					if hasPattern && !strings.HasPrefix(arg, "--") {
						expectGrepPatternVal = true
					} else {
						expectNonPathVal = true
					}
				} else {
					prevBareFlag = arg
				}
				continue
			}
			if isGitSubcommandNonPathValueFlag(subcommand, arg) {
				prevBareFlag = ""
				expectNonPathVal = true
				continue
			}
			prevBareFlag = arg
			continue
		}

		prevBareFlag = ""
		// The first positional operand of git grep without -e/--regexp is the
		// search pattern, not a pathspec or revision.
		if subcommand == "grep" && !grepHasExplicitPattern && !grepSeenPositionalPattern {
			grepSeenPositionalPattern = true
			continue
		}

		if !validateGitPositionalArgLexical(arg) {
			return parsedReadOnlyGitInvocation{}, false
		}
		if !afterDoubleDash {
			inv.preDoubleDashArgs = append(inv.preDoubleDashArgs, arg)
		} else {
			inv.postDoubleDashArgs = append(inv.postDoubleDashArgs, arg)
		}
		inv.positionalArgs = append(inv.positionalArgs, arg)
	}

	if expectPathVal || expectLineRangeVal || expectNonPathVal || expectGrepPatternVal {
		return parsedReadOnlyGitInvocation{}, false
	}
	if subcommand == "grep" && !grepHasExplicitPattern && !grepSeenPositionalPattern {
		return parsedReadOnlyGitInvocation{}, false
	}
	if len(inv.lineRangeSpecs) > 0 && hasDisallowedGitFollowRefFlag(subcommand, inv.subArgs) {
		return parsedReadOnlyGitInvocation{}, false
	}
	if subcommand == "log" {
		if hasFollow, _, _, followOK := gitLogFollowPathspec(inv); hasFollow {
			if !followOK || hasDisallowedGitFollowRefFlag(subcommand, inv.subArgs) {
				return parsedReadOnlyGitInvocation{}, false
			}
		}
	}
	return inv, true
}

func validateServerFallbackGitClause(args []string, resolvedRoot string) error {
	inv, ok := parseReadOnlyGitInvocation(args)
	if !ok {
		return errors.New("git arguments rejected by read-only policy")
	}

	effectiveDir := resolvedRoot
	for _, dir := range inv.globalCDirs {
		if dir == "" || dir != strings.TrimSpace(dir) || !validateGitPathOperandLexical(dir) {
			return fmt.Errorf("git -C path %q rejected: invalid path", dir)
		}
		resolvedDir, err := resolveConfinedNonProtectedDirectoryNoLexicalClean(resolvedRoot, effectiveDir, dir)
		if err != nil {
			return fmt.Errorf("git -C path %q rejected: %w", dir, err)
		}
		effectiveDir = resolvedDir
	}

	if err := verifyConfinedGitRepository(resolvedRoot, effectiveDir); err != nil {
		return err
	}

	relEffective, err := filepath.Rel(resolvedRoot, effectiveDir)
	if err != nil || !isWithinPrecheckRel(relEffective) {
		return errors.New("git effective directory escapes confined workspace")
	}

	confinePath := func(raw string) error {
		if !validateGitPathOperandLexical(raw) {
			return errors.New("unsafe or protected git path operand")
		}
		if _, err := confineServerPrecheckPath(resolvedRoot, raw); err != nil {
			return err
		}
		if relEffective != "." {
			if _, err := confineServerPrecheckPath(resolvedRoot, filepath.Join(relEffective, raw)); err != nil {
				return err
			}
		}
		return nil
	}

	for _, p := range inv.flagPathArgs {
		if err := confinePath(p); err != nil {
			return fmt.Errorf("git flag path %q rejected: %w", p, err)
		}
	}
	if len(inv.lineRangeSpecs) > 0 && len(inv.postDoubleDashArgs) > 0 {
		return errors.New("git -L cannot be combined with post-double-dash pathspecs")
	}
	for _, spec := range inv.lineRangeSpecs {
		filePath, ok := extractGitLineRangeFilePath(spec)
		if !ok {
			return fmt.Errorf("git -L spec %q is invalid", spec)
		}
		if err := confinePath(filePath); err != nil {
			return fmt.Errorf("git -L path %q rejected: %w", spec, err)
		}
		lineTargetAbs := filepath.Join(effectiveDir, filepath.FromSlash(filePath))
		if info, statErr := os.Lstat(lineTargetAbs); statErr == nil &&
			(info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(lineTargetAbs, info)) {
			return errors.New("git -L file target must not be a directory or symlink")
		}
	}
	for _, arg := range inv.positionalArgs {
		if err := confineGitPositionalArg(arg, resolvedRoot, relEffective, confinePath); err != nil {
			return fmt.Errorf("git argument %q rejected: %w", arg, err)
		}
	}
	if inv.subcommand == "cat-file" {
		if _, ok := gitCatFileObjectOperand(inv); !ok {
			return errors.New("git cat-file requires an explicit confined rev:path blob operand")
		}
	}
	if inv.subcommand == "ls-tree" && len(inv.preDoubleDashArgs) == 0 {
		return errors.New("git ls-tree requires an explicit tree-ish operand")
	}
	if inv.subcommand == "log" {
		if hasFollow, _, followPath, followOK := gitLogFollowPathspec(inv); hasFollow {
			if !followOK {
				return errors.New("git log --follow requires a single literal non-protected file pathspec")
			}
			followAbs := filepath.Join(effectiveDir, filepath.FromSlash(followPath))
			if info, statErr := os.Lstat(followAbs); statErr == nil &&
				(info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(followAbs, info)) {
				return errors.New("git log --follow pathspec must not be a directory or symlink")
			}
		}
	}
	if inv.subcommand == "blame" {
		_, blamePath, blameOK := gitBlameTarget(inv)
		if !blameOK {
			return errors.New("git blame requires a single literal non-protected file target")
		}
		blameAbs := filepath.Join(effectiveDir, filepath.FromSlash(blamePath))
		if info, statErr := os.Lstat(blameAbs); statErr == nil &&
			(info.IsDir() || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(blameAbs, info)) {
			return errors.New("git blame target must not be a directory or symlink")
		}
	}
	return nil
}

func confineGitPositionalArg(arg, resolvedRoot, relEffective string, confinePath func(string) error) error {
	if !validateGitPositionalArgLexical(arg) {
		return errors.New("unsafe or protected git argument")
	}
	if !strings.ContainsRune(arg, ':') {
		return confinePath(arg)
	}
	// If an on-disk entry with a literal colon exists inside the workspace,
	// enforce full symlink confinement on it as well.
	if candidate := filepath.Clean(filepath.Join(resolvedRoot, arg)); existsOnDisk(candidate) {
		if _, err := confineServerPrecheckPath(resolvedRoot, arg); err != nil {
			return err
		}
	}
	if relEffective != "." {
		relCandidate := filepath.Join(relEffective, arg)
		if candidate := filepath.Clean(filepath.Join(resolvedRoot, relCandidate)); existsOnDisk(candidate) {
			if _, err := confineServerPrecheckPath(resolvedRoot, relCandidate); err != nil {
				return err
			}
		}
	}
	for rest := arg; ; {
		_, pathPart, ok := strings.Cut(rest, ":")
		if !ok {
			break
		}
		if pathPart == "" {
			return errors.New("empty git object path")
		}
		if !strings.ContainsRune(pathPart, ':') {
			if err := confinePath(pathPart); err != nil {
				return err
			}
		}
		rest = pathPart
	}
	return nil
}

func existsOnDisk(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

// verifyConfinedGitRepository ensures effectiveDir sits inside a real Git
// repository contained strictly within resolvedRoot, preventing implicit
// --no-index fallback in non-Git directories and rejecting .git symlinks,
// gitdir pointers, commondir pointers, or object alternates that escape
// resolvedRoot.
func verifyConfinedGitRepository(resolvedRoot, effectiveDir string) error {
	_, _, err := verifyConfinedGitRepositoryDetailed(resolvedRoot, effectiveDir)
	return err
}

func findConfinedGitRepoRoot(resolvedRoot, effectiveDir string) (repoRoot, gitDir string, err error) {
	cur := filepath.Clean(effectiveDir)
	for {
		rel, relErr := filepath.Rel(resolvedRoot, cur)
		if relErr != nil || !isWithinPrecheckRel(rel) {
			return "", "", errors.New("git command requires a git repository inside the confined workspace")
		}
		dotGit := filepath.Join(cur, ".git")
		linfo, lerr := os.Lstat(dotGit)
		if lerr != nil {
			if !errors.Is(lerr, os.ErrNotExist) {
				return "", "", errors.New("git metadata cannot be inspected safely")
			}
			if cur == resolvedRoot {
				return "", "", errors.New("git command requires a git repository inside the confined workspace")
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				return "", "", errors.New("git command requires a git repository inside the confined workspace")
			}
			cur = parent
			continue
		}
		if linfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(dotGit, linfo) {
			return "", "", errors.New("git metadata symlink is forbidden")
		}

		switch {
		case linfo.IsDir():
			gitDir = dotGit
		case linfo.Mode().IsRegular():
			resolvedTarget, ptrErr := resolveConfinedGitDirPointer(resolvedRoot, cur, dotGit)
			if ptrErr != nil {
				return "", "", ptrErr
			}
			gitDir = resolvedTarget
		default:
			return "", "", errors.New("git metadata entry is invalid")
		}
		resolvedRepoRoot, rootErr := resolveDirectoryInsideRoot(resolvedRoot, cur)
		if rootErr != nil {
			return "", "", rootErr
		}
		return resolvedRepoRoot, gitDir, nil
	}
}

func verifyConfinedGitRepositoryDetailed(resolvedRoot, effectiveDir string) (repoRoot, gitDir string, err error) {
	repoRoot, gitDir, err = findConfinedGitRepoRoot(resolvedRoot, effectiveDir)
	if err != nil {
		return "", "", err
	}
	if err := verifyConfinedGitDirMetadata(resolvedRoot, gitDir); err != nil {
		return "", "", err
	}
	return repoRoot, gitDir, nil
}

// parseSingleLineGitMetadata decodes a single-line Git metadata file (such as
// `.git` or `.git/commondir`), rejecting NUL bytes and multi-line content while
// stripping at most one trailing LF or CRLF line ending so significant path
// whitespace is preserved verbatim for strict validation.
func parseSingleLineGitMetadata(raw []byte) (string, bool) {
	if bytes.IndexByte(raw, 0) >= 0 {
		return "", false
	}
	line := string(raw)
	if strings.HasSuffix(line, "\r\n") {
		line = line[:len(line)-2]
	} else if strings.HasSuffix(line, "\n") {
		line = line[:len(line)-1]
	}
	if strings.ContainsAny(line, "\r\n") {
		return "", false
	}
	return line, true
}

func resolveConfinedGitDirPointer(resolvedRoot, repoDir, dotGitFile string) (string, error) {
	raw, err := readBoundedRegularSingleLinkFile(dotGitFile, maxGitMetadataFileBytes)
	if err != nil {
		return "", errors.New("gitdir pointer file cannot be read safely")
	}
	line, ok := parseSingleLineGitMetadata(raw)
	if !ok {
		return "", errors.New("git metadata file is not a valid gitdir pointer")
	}
	// Git's read_gitfile_gently requires the exact literal "gitdir: " prefix
	// (single ASCII space) and treats any additional leading or trailing
	// whitespace as part of the target path. Reject any extra whitespace so Go
	// confinement cannot desync from Git onto a space-padded symlink.
	target, hasPrefix := strings.CutPrefix(line, "gitdir: ")
	if !hasPrefix || target == "" || target != strings.TrimSpace(target) {
		return "", errors.New("gitdir pointer target is invalid")
	}
	resolvedTarget, err := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, repoDir, target)
	if err != nil {
		return "", errors.New("gitdir pointer cannot be resolved safely inside confined workspace")
	}
	return resolvedTarget, nil
}

func verifyConfinedGitDirMetadata(resolvedRoot, gitDir string) error {
	headPath := filepath.Join(gitDir, "HEAD")
	headInfo, err := os.Lstat(headPath)
	if err != nil || headInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(headPath, headInfo) || !headInfo.Mode().IsRegular() {
		return errors.New("git repository HEAD is missing or unsafe")
	}
	if err := rejectHardLinkPrecheckFile(headPath); err != nil {
		return errors.New("git repository HEAD hardlink is forbidden")
	}

	visited := make(map[string]struct{}, 4)
	if err := verifyConfinedGitDirTree(gitDir, false, visited); err != nil {
		return err
	}
	if err := verifyConfinedGitReftableTablesList(resolvedRoot, gitDir); err != nil {
		return err
	}
	if err := verifyConfinedGitAlternates(resolvedRoot, gitDir, visited); err != nil {
		return err
	}

	resolvedCommon, hasCommon, commonErr := resolveConfinedGitCommonDir(resolvedRoot, gitDir)
	if commonErr != nil {
		return commonErr
	}
	if hasCommon {
		if err := verifyConfinedGitDirTree(resolvedCommon, false, visited); err != nil {
			return err
		}
		if err := verifyConfinedGitReftableTablesList(resolvedRoot, resolvedCommon); err != nil {
			return err
		}
		if err := verifyConfinedGitAlternates(resolvedRoot, resolvedCommon, visited); err != nil {
			return err
		}
	}
	return nil
}

// verifyConfinedGitDirTree recursively inspects a Git metadata directory tree
// using os.Lstat and os.ReadDir without following symlinks, rejecting any
// symlink, reparse point, special file, excessive nesting/size, or multi-link
// hardlink on mutable metadata files (while permitting immutable content-
// addressed packfiles/loose objects and format-verified objects/info/packs and
// objects/info/commit-graph files produced by `git gc` + `git clone --local`).
func verifyConfinedGitDirTree(rootDir string, isObjectsRoot bool, visited map[string]struct{}) error {
	cleanRoot := filepath.Clean(rootDir)
	if _, seen := visited[cleanRoot]; seen {
		return nil
	}
	visited[cleanRoot] = struct{}{}

	rootInfo, err := os.Lstat(cleanRoot)
	if err != nil || rootInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(cleanRoot, rootInfo) || !rootInfo.IsDir() {
		return errors.New("git metadata directory is unsafe")
	}

	type walkItem struct {
		dir   string
		rel   string
		depth int
	}
	stack := []walkItem{{dir: cleanRoot, rel: "", depth: 0}}
	entriesSeen := 0

	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]

		dirEntries, readErr := os.ReadDir(cur.dir)
		if readErr != nil {
			return errors.New("git metadata directory cannot be read safely")
		}
		for _, de := range dirEntries {
			entriesSeen++
			if entriesSeen > maxGitDirWalkEntries {
				return errors.New("git metadata directory exceeds safety walk budget")
			}
			name := de.Name()
			childPath := filepath.Join(cur.dir, name)
			childRel := name
			if cur.rel != "" {
				childRel = cur.rel + "/" + name
			}
			linfo, lerr := os.Lstat(childPath)
			if lerr != nil {
				return errors.New("git metadata entry cannot be inspected safely")
			}
			if linfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(childPath, linfo) {
				return errors.New("git metadata symlink is forbidden")
			}
			switch {
			case linfo.IsDir():
				if cur.depth+1 > maxGitDirWalkDepth {
					return errors.New("git metadata directory nesting exceeds safety depth")
				}
				if !isObjectsRoot && isGitReftableDirRelPath(childRel, childPath) {
					if err := verifyConfinedGitReftableDir(childPath); err != nil {
						return err
					}
				}
				stack = append(stack, walkItem{dir: childPath, rel: childRel, depth: cur.depth + 1})
			case linfo.Mode().IsRegular():
				if isAllowedHardLinkedGitObjectRelPath(childRel, isObjectsRoot) {
					continue
				}
				links, linkErr := precheckFileLinkCount(childPath, linfo)
				if linkErr != nil {
					return errors.New("git metadata hardlink is forbidden")
				}
				if links != 1 {
					if err := verifyFormatValidatedHardLinkedGitObjectsInfoFile(childPath, childRel, isObjectsRoot); err != nil {
						return err
					}
				}
			default:
				return errors.New("git metadata special file is forbidden")
			}
		}
	}
	return nil
}

func isAllowedHardLinkedGitObjectRelPath(rel string, isObjectsRoot bool) bool {
	trimmed := rel
	if !isObjectsRoot {
		var ok bool
		trimmed, ok = strings.CutPrefix(trimmed, "objects/")
		if !ok {
			return false
		}
	}
	dir, file, ok := strings.Cut(trimmed, "/")
	if !ok || file == "" || strings.ContainsRune(file, '/') {
		return false
	}
	if dir == "pack" {
		return isAllowedHardLinkedGitPackFileName(file)
	}
	return len(dir) == 2 && isLowerHexString(dir) &&
		(len(file) == 38 || len(file) == 62) && isLowerHexString(file)
}

func isAllowedHardLinkedGitPackFileName(name string) bool {
	rest, ok := strings.CutPrefix(name, "pack-")
	if !ok {
		return false
	}
	hash, ext, hasDot := strings.Cut(rest, ".")
	if !hasDot || (len(hash) != 40 && len(hash) != 64) || !isLowerHexString(hash) {
		return false
	}
	switch ext {
	case "pack", "idx", "rev", "bitmap", "keep", "promisor", "mtimes":
		return true
	default:
		return false
	}
}

func verifyFormatValidatedHardLinkedGitObjectsInfoFile(filePath, rel string, isObjectsRoot bool) error {
	trimmed := rel
	if !isObjectsRoot {
		var ok bool
		trimmed, ok = strings.CutPrefix(trimmed, "objects/")
		if !ok {
			return errors.New("git metadata hardlink is forbidden")
		}
	}
	switch trimmed {
	case "info/packs":
		return verifyHardLinkedGitInfoPacksFile(filePath)
	case "info/commit-graph":
		return verifyHardLinkedGitCommitGraphFile(filePath)
	default:
		return errors.New("git metadata hardlink is forbidden")
	}
}

func verifyHardLinkedGitInfoPacksFile(filePath string) error {
	raw, err := readBoundedRegularFile(filePath, maxGitInfoPacksBytes)
	if err != nil {
		return errors.New("git metadata hardlink is forbidden")
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if line == "" {
			continue
		}
		rest, ok := strings.CutPrefix(line, "P pack-")
		if !ok {
			return errors.New("git metadata hardlink is forbidden")
		}
		hash, hasSuffix := strings.CutSuffix(rest, ".pack")
		if !hasSuffix || (len(hash) != 40 && len(hash) != 64) || !isLowerHexString(hash) {
			return errors.New("git metadata hardlink is forbidden")
		}
	}
	return nil
}

func verifyHardLinkedGitCommitGraphFile(filePath string) error {
	prefix, err := readRegularFilePrefix(filePath, len(gitCommitGraphHeader))
	if err != nil || !bytes.Equal(prefix, gitCommitGraphHeader) {
		return errors.New("git metadata hardlink is forbidden")
	}
	return nil
}

func isLowerHexString(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func verifyConfinedGitAlternates(resolvedRoot, gitDir string, visited map[string]struct{}) error {
	objectsDir := filepath.Join(gitDir, "objects")
	objInfo, err := os.Lstat(objectsDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil || objInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(objectsDir, objInfo) || !objInfo.IsDir() {
		return errors.New("git objects directory is unsafe")
	}
	resolvedObjectsDir, err := resolveDirectoryInsideRoot(resolvedRoot, objectsDir)
	if err != nil {
		return errors.New("git objects directory escapes confined workspace")
	}
	altVisited := make(map[string]struct{}, 4)
	return verifyConfinedGitObjectsAlternates(resolvedRoot, resolvedObjectsDir, 0, visited, altVisited)
}

func verifyConfinedGitObjectsAlternates(
	resolvedRoot, objectsDir string,
	depth int,
	treeVisited, altVisited map[string]struct{},
) error {
	if depth > maxGitAlternatesDepth {
		return errors.New("git alternates chain exceeds safety depth")
	}
	cleanObjectsDir := filepath.Clean(objectsDir)
	if _, seen := altVisited[cleanObjectsDir]; seen {
		return nil
	}
	altVisited[cleanObjectsDir] = struct{}{}

	infoDir := filepath.Join(cleanObjectsDir, "info")
	infoDirStat, infoDirErr := os.Lstat(infoDir)
	if errors.Is(infoDirErr, os.ErrNotExist) {
		return nil
	}
	if infoDirErr != nil || infoDirStat.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(infoDir, infoDirStat) || !infoDirStat.IsDir() {
		return errors.New("git alternates info directory is unsafe")
	}

	httpAltPath := filepath.Join(infoDir, "http-alternates")
	if _, err := os.Lstat(httpAltPath); !errors.Is(err, os.ErrNotExist) {
		return errors.New("git http-alternates metadata is forbidden")
	}

	altPath := filepath.Join(infoDir, "alternates")
	raw, err := readBoundedRegularSingleLinkFile(altPath, maxGitAlternatesFileBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.New("git alternates metadata is unsafe")
	}
	if bytes.IndexByte(raw, 0) >= 0 {
		return errors.New("git alternates entry is invalid")
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		// Git's alternates parser splits strictly on LF and preserves CR
		// literally in entry paths, so reject any CR, C-quoted entry, or
		// leading/trailing whitespace fail-closed.
		if strings.ContainsRune(line, '\r') || strings.HasPrefix(line, "\"") || line != strings.TrimSpace(line) {
			return errors.New("git alternates entry is invalid")
		}
		resolvedAlt, dirErr := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, cleanObjectsDir, line)
		if dirErr != nil {
			return errors.New("git alternates target escapes confined workspace")
		}
		if err := verifyConfinedGitDirTree(resolvedAlt, true, treeVisited); err != nil {
			return err
		}
		if depth+1 > maxGitAlternatesDepth {
			return errors.New("git alternates chain exceeds safety depth")
		}
		if err := verifyConfinedGitObjectsAlternates(resolvedRoot, resolvedAlt, depth+1, treeVisited, altVisited); err != nil {
			return err
		}
	}
	return nil
}

func resolveDirectoryInsideRoot(resolvedRoot, target string) (string, error) {
	return resolveConfinedDirectoryNoLexicalClean(resolvedRoot, resolvedRoot, target)
}

func resolveNonProtectedDirectoryInsideRoot(resolvedRoot, target string) (string, error) {
	return resolveConfinedNonProtectedDirectoryNoLexicalClean(resolvedRoot, resolvedRoot, target)
}

func resolveConfinedGitEffectiveDir(resolvedRoot, workDir string, globalCDirs []string) (string, error) {
	effectiveDir, err := resolveNonProtectedDirectoryInsideRoot(resolvedRoot, workDir)
	if err != nil {
		return "", err
	}
	for _, cDir := range globalCDirs {
		if cDir == "" || cDir != strings.TrimSpace(cDir) || strings.HasPrefix(cDir, "-") || !validateGitPathOperandLexical(cDir) {
			return "", errors.New("git -C path rejected")
		}
		resolvedStep, stepErr := resolveConfinedNonProtectedDirectoryNoLexicalClean(resolvedRoot, effectiveDir, cDir)
		if stepErr != nil {
			return "", stepErr
		}
		effectiveDir = resolvedStep
	}
	return effectiveDir, nil
}

func gitProtectedExcludePathspecs() []string {
	excludes := []string{
		":(top,exclude,icase,glob).env*",
		":(top,exclude,icase,glob).env*/**",
		":(top,exclude,icase,glob)**/.env*",
		":(top,exclude,icase,glob)**/.env*/**",
	}
	segments := make([]string, 0, len(protectedPrecheckSegments))
	for seg := range protectedPrecheckSegments {
		if seg == ".git" || strings.HasPrefix(seg, ".env") {
			continue
		}
		segments = append(segments, seg)
	}
	sort.Strings(segments)
	for _, seg := range segments {
		excludes = append(excludes,
			":(top,exclude,icase,glob)"+seg,
			":(top,exclude,icase,glob)"+seg+"/**",
			":(top,exclude,icase,glob)**/"+seg,
			":(top,exclude,icase,glob)**/"+seg+"/**",
		)
	}
	rootDirs := make([]string, 0, len(protectedPrecheckRootDirs))
	for dir := range protectedPrecheckRootDirs {
		rootDirs = append(rootDirs, dir)
	}
	sort.Strings(rootDirs)
	for _, dir := range rootDirs {
		excludes = append(excludes,
			":(top,exclude,icase,glob)"+dir,
			":(top,exclude,icase,glob)"+dir+"/**",
		)
	}
	return excludes
}

func withGitCeilingEnv(procVars []string, resolvedRoot string) []string {
	if resolvedRoot == "" {
		return procVars
	}
	parent := filepath.Dir(filepath.Clean(resolvedRoot))
	if parent == "" || parent == filepath.Clean(resolvedRoot) {
		return procVars
	}
	const keyPrefix = "GIT_CEILING_DIRECTORIES="
	out := make([]string, 0, len(procVars)+1)
	for _, entry := range procVars {
		if strings.HasPrefix(entry, keyPrefix) {
			continue
		}
		out = append(out, entry)
	}
	return append(out, keyPrefix+parent)
}
