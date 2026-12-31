package reminder

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	maxGitControlWalkDepth   = 32
	maxGitControlWalkDirs    = 16384
	maxGitControlWalkEntries = 262144
	maxGitOutsideSymlinkDirs = 64
	maxGitWalkSymlinkDirs    = 4096
	maxGitSymlinkGraphDepth  = 128
)

type confinedGitSymlinkDir struct {
	relPath            string
	outsideOrProtected bool
	targetRelSlash     string
}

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
	return precheckVerifyRegularSingleLinkControlFile(fullPath, info)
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
// (.gitattributes, .mailmap, .gitignore, .gitmodules) against symlinks,
// special files (including FIFOs), reparse points, and multi-link hardlinks
// across the repository root, all ancestors of the effective -C directory and
// path operands, and all bounded working-tree subdirectories (including
// untracked and deleted-from-HEAD directories) for every allowed Git
// subcommand. It returns the verified repository topLevel and any working-tree
// symlinked directories whose target escapes topLevel or enters a protected
// directory so callers can verify they never appear in repository history.
func verifyConfinedGitControlFiles(
	inv parsedReadOnlyGitInvocation,
	workDir, resolvedRoot string,
) (topLevel string, outsideSymlinkDirs []string, ok bool) {
	if resolvedRoot == "" {
		return "", nil, false
	}
	effectiveDir := workDir
	for _, cDir := range inv.globalCDirs {
		effectiveDir = filepath.Join(effectiveDir, cDir)
	}
	resolvedEff, err := resolveDirectoryInsideRoot(resolvedRoot, effectiveDir)
	if err != nil {
		return "", nil, false
	}
	topLevel, _, err = findConfinedGitRepoRoot(resolvedRoot, resolvedEff)
	if err != nil {
		return "", nil, false
	}
	if !verifyConfinedGitControlFilesInDir(topLevel) {
		return "", nil, false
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
		return "", nil, false
	}
	for _, p := range inv.flagPathArgs {
		if !auditOperandPath(p) {
			return "", nil, false
		}
	}
	for _, spec := range inv.lineRangeSpecs {
		if filePath, parsed := extractGitLineRangeFilePath(spec); parsed {
			if !auditOperandPath(filePath) {
				return "", nil, false
			}
		}
	}
	for _, arg := range inv.positionalArgs {
		if _, pathPart, _, isRevPath := splitGitRevPathSpec(arg); isRevPath {
			if !auditOperandPath(pathPart) {
				return "", nil, false
			}
			continue
		}
		if !auditOperandPath(arg) {
			return "", nil, false
		}
	}

	outsideSymlinkDirs, walkOK := verifyConfinedGitWorkingTreeUntrackedControlDirs(topLevel)
	if !walkOK {
		return "", nil, false
	}
	return topLevel, outsideSymlinkDirs, true
}

func inspectConfinedGitSymlinkDirEntry(topLevel, childPath string) (entry confinedGitSymlinkDir, isDir, ok bool) {
	sinfo, serr := os.Stat(childPath)
	if errors.Is(serr, os.ErrNotExist) {
		return confinedGitSymlinkDir{}, false, true
	}
	if serr != nil {
		return confinedGitSymlinkDir{}, false, false
	}
	if !sinfo.IsDir() {
		return confinedGitSymlinkDir{}, false, true
	}
	resolvedTarget, rerr := filepath.EvalSymlinks(childPath)
	if rerr != nil {
		return confinedGitSymlinkDir{}, false, false
	}
	relTarget, relErr := filepath.Rel(topLevel, filepath.Clean(resolvedTarget))
	if relErr == nil && isWithinPrecheckRel(relTarget) && (relTarget == "." || !isProtectedPrecheckPath(relTarget)) {
		targetRelSlash := ""
		if relTarget != "." {
			targetRelSlash = filepath.ToSlash(relTarget)
		}
		return confinedGitSymlinkDir{
			outsideOrProtected: false,
			targetRelSlash:     targetRelSlash,
		}, true, true
	}
	for _, ctrlName := range gitWorkingTreeControlFiles {
		if _, cerr := os.Lstat(filepath.Join(childPath, ctrlName)); !errors.Is(cerr, os.ErrNotExist) {
			return confinedGitSymlinkDir{}, false, false
		}
	}
	return confinedGitSymlinkDir{outsideOrProtected: true}, true, true
}

func normalizeConfinedGitWalkDirKey(relSlash string) string {
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		return strings.ToLower(relSlash)
	}
	return relSlash
}

func parentConfinedGitRelSlash(relSlash string) string {
	if idx := strings.LastIndexByte(relSlash, '/'); idx >= 0 {
		return relSlash[:idx]
	}
	return ""
}

func markConfinedGitDirAncestors(relSlash string, includeSelf bool, dest map[string]bool) {
	cur := relSlash
	if includeSelf {
		dest[cur] = true
	}
	for cur != "" {
		cur = parentConfinedGitRelSlash(cur)
		dest[cur] = true
	}
}

func collectRiskyConfinedGitSymlinkDirs(dirSymlinks []confinedGitSymlinkDir, protectedDirs []string) ([]string, bool) {
	if len(dirSymlinks) == 0 {
		return nil, true
	}
	hasProtectedUnderDir := make(map[string]bool, len(protectedDirs)*2+1)
	for _, pDir := range protectedDirs {
		markConfinedGitDirAncestors(normalizeConfinedGitWalkDirKey(pDir), true, hasProtectedUnderDir)
	}
	hasOutsideUnderDir := make(map[string]bool, len(dirSymlinks))
	dirChildren := make(map[string][]string)
	dirChildSeen := make(map[string]struct{})
	directInsideTargets := make(map[string][]string)

	for _, sym := range dirSymlinks {
		normRel := normalizeConfinedGitWalkDirKey(sym.relPath)
		if sym.outsideOrProtected {
			markConfinedGitDirAncestors(normRel, false, hasOutsideUnderDir)
			continue
		}
		parentKey := parentConfinedGitRelSlash(normRel)
		targetKey := normalizeConfinedGitWalkDirKey(sym.targetRelSlash)
		directInsideTargets[parentKey] = append(directInsideTargets[parentKey], targetKey)
		cur := parentKey
		for cur != "" {
			anc := parentConfinedGitRelSlash(cur)
			edgeKey := anc + "\x00" + cur
			if _, seen := dirChildSeen[edgeKey]; !seen {
				dirChildSeen[edgeKey] = struct{}{}
				dirChildren[anc] = append(dirChildren[anc], cur)
			}
			cur = anc
		}
	}

	const (
		dfsUnvisited uint8 = iota
		dfsVisiting
		dfsDone
	)
	state := make(map[string]uint8, len(dirSymlinks)*2)
	risky := make(map[string]bool, len(dirSymlinks)*2)

	var dirIsRisky func(dirKey string, depth int) bool
	dirIsRisky = func(dirKey string, depth int) bool {
		if depth > maxGitSymlinkGraphDepth {
			return true
		}
		if hasProtectedUnderDir[dirKey] || hasOutsideUnderDir[dirKey] {
			state[dirKey] = dfsDone
			risky[dirKey] = true
			return true
		}
		switch state[dirKey] {
		case dfsVisiting:
			return true
		case dfsDone:
			return risky[dirKey]
		}
		state[dirKey] = dfsVisiting
		for _, childDir := range dirChildren[dirKey] {
			if dirIsRisky(childDir, depth+1) {
				state[dirKey] = dfsDone
				risky[dirKey] = true
				return true
			}
		}
		for _, targetDir := range directInsideTargets[dirKey] {
			if dirIsRisky(targetDir, depth+1) {
				state[dirKey] = dfsDone
				risky[dirKey] = true
				return true
			}
		}
		state[dirKey] = dfsDone
		risky[dirKey] = false
		return false
	}

	var out []string
	for _, sym := range dirSymlinks {
		if sym.outsideOrProtected || dirIsRisky(normalizeConfinedGitWalkDirKey(sym.targetRelSlash), 0) {
			if len(out) >= maxGitOutsideSymlinkDirs {
				return nil, false
			}
			out = append(out, sym.relPath)
		}
	}
	return out, true
}

func verifyConfinedGitWorkingTreeUntrackedControlDirs(topLevel string) (outsideSymlinkDirs []string, ok bool) {
	type walkNode struct {
		dir      string
		relSlash string
		depth    int
	}
	stack := []walkNode{{dir: topLevel, relSlash: "", depth: 0}}
	dirsVisited := 0
	entriesVisited := 0
	var (
		dirSymlinks   []confinedGitSymlinkDir
		protectedDirs []string
	)

	for len(stack) > 0 {
		cur := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		dirsVisited++
		if dirsVisited > maxGitControlWalkDirs {
			return nil, false
		}

		f, err := os.Open(cur.dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, false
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
					childRel := name
					if cur.relSlash != "" {
						childRel = cur.relSlash + "/" + name
					}
					if name == ".git" {
						protectedDirs = append(protectedDirs, childRel)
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
					if typ == 0 || (typ&(os.ModeSymlink|os.ModeIrregular) == 0 && !typ.IsDir()) {
						continue
					}
					linfo, lerr := os.Lstat(childPath)
					if errors.Is(lerr, os.ErrNotExist) {
						continue
					}
					if lerr != nil {
						return false
					}
					if linfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(childPath, linfo) {
						symEntry, isDir, symOK := inspectConfinedGitSymlinkDirEntry(topLevel, childPath)
						if !symOK {
							return false
						}
						if isDir {
							if len(dirSymlinks) >= maxGitWalkSymlinkDirs {
								return false
							}
							symEntry.relPath = childRel
							dirSymlinks = append(dirSymlinks, symEntry)
						}
						continue
					}
					if !linfo.IsDir() {
						continue
					}
					if isProtectedPrecheckPath(childRel) {
						protectedDirs = append(protectedDirs, childRel)
					}
					if cur.depth+1 > maxGitControlWalkDepth {
						return false
					}
					stack = append(stack, walkNode{dir: childPath, relSlash: childRel, depth: cur.depth + 1})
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
			return nil, false
		}
	}
	return collectRiskyConfinedGitSymlinkDirs(dirSymlinks, protectedDirs)
}

// splitGitRevPathSpec detects a top-level Git `<rev>:<path>` or index-stage
// (`:<path>`, `:0:<path>`..`:3:<path>`) syntax while ignoring colons inside
// reflog/search brace blocks (`HEAD@{2099-01-01 00:00:00}`, `HEAD^{/fix:}`)
// and commit-message search syntax (`:/fix`).
func splitGitRevPathSpec(arg string) (rev, pathPart string, isIndexStage, isRevPath bool) {
	if arg == "" || strings.HasPrefix(arg, ":/") || hasGitPathspecMagic(arg) {
		return "", "", false, false
	}
	if arg[0] == ':' {
		if len(arg) >= 4 && arg[1] >= '0' && arg[1] <= '3' && arg[2] == ':' {
			return "", arg[3:], true, true
		}
		if len(arg) > 1 {
			return "", arg[1:], true, true
		}
		return "", "", false, false
	}
	braceDepth := 0
	for i := 0; i < len(arg); i++ {
		switch arg[i] {
		case '{':
			if braceDepth > 0 || (i > 0 && (arg[i-1] == '@' || arg[i-1] == '^')) {
				braceDepth++
			}
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		case ':':
			if braceDepth == 0 {
				if i == 0 || i+1 >= len(arg) {
					return "", "", false, false
				}
				return arg[:i], arg[i+1:], false, true
			}
		}
	}
	return "", "", false, false
}

func hasUnbracketedGitColon(s string) bool {
	braceDepth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '{':
			if braceDepth > 0 || (i > 0 && (s[i-1] == '@' || s[i-1] == '^')) {
				braceDepth++
			}
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		case ':':
			if braceDepth == 0 {
				return true
			}
		}
	}
	return braceDepth != 0
}

func splitGitDotRange(s string) (left, right string, isRange bool) {
	braceDepth := 0
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '{':
			if braceDepth > 0 || (i > 0 && (s[i-1] == '@' || s[i-1] == '^')) {
				braceDepth++
			}
		case '}':
			if braceDepth > 0 {
				braceDepth--
			}
		case '.':
			if braceDepth == 0 && i+1 < len(s) && s[i+1] == '.' {
				if i+2 < len(s) && s[i+2] == '.' {
					return s[:i], s[i+3:], true
				}
				return s[:i], s[i+2:], true
			}
		}
	}
	return "", "", false
}

func stripGitCaretRangeSuffix(s string) (base string, hadSuffix bool) {
	if strings.HasSuffix(s, "^!") || strings.HasSuffix(s, "^@") || strings.HasSuffix(s, "^-") {
		return s[:len(s)-2], true
	}
	idx := strings.LastIndex(s, "^-")
	if idx >= 0 && idx+2 < len(s) && isAllASCIIDigits(s[idx+2:]) {
		return s[:idx], true
	}
	return s, false
}

func hasGitUnsafeOutsideSymlinkRevSyntax(arg string) bool {
	return strings.Contains(arg, "@{") ||
		strings.Contains(arg, "^{") ||
		strings.Contains(arg, "^!") ||
		strings.Contains(arg, "^@") ||
		strings.Contains(arg, "^-")
}

func isGitRevLikeOperand(arg string) bool {
	return arg == "@" ||
		strings.ContainsAny(arg, "^~:{}") ||
		strings.Contains(arg, "@{") ||
		strings.Contains(arg, "..")
}

// gitSubcommandTakesRevisionOperands reports whether a read-only Git
// subcommand accepts revision/object operands before `--`, excluding pure
// pathspec or ref-pattern commands (`status`, `ls-files`, `branch`, `show-ref`).
func gitSubcommandTakesRevisionOperands(subcommand string) bool {
	switch subcommand {
	case "status", "ls-files", "branch", "show-ref":
		return false
	default:
		return true
	}
}

// gitGrepPrePathspecOperands extracts the `<rev>...` operands from `git grep`
// arguments before the pathspec `--` separator. In Git's `grep` grammar, a
// `--` appearing before any pattern only ends options rather than starting
// pathspecs; operands after that pattern remain revision/object candidates
// until a subsequent `--`.
func gitGrepPrePathspecOperands(subArgs []string) (operands []string, hasPathspecSep bool) {
	afterOptions := false
	expectPathVal := false
	expectNonPathVal := false
	hasPattern := false

	for _, arg := range subArgs {
		if expectPathVal {
			expectPathVal = false
			continue
		}
		if expectNonPathVal {
			expectNonPathVal = false
			continue
		}
		if !afterOptions {
			if arg == "--" {
				if hasPattern {
					return operands, true
				}
				afterOptions = true
				continue
			}
			if arg == "--end-of-options" {
				afterOptions = true
				continue
			}
			if strings.HasPrefix(arg, "-") {
				if name, _, hasEq := strings.Cut(arg, "="); hasEq {
					if isGitLongFlagPrefix("--regexp", name, 5) {
						hasPattern = true
					}
					continue
				}
				if isGitSeparatePathValueFlag(arg) {
					expectPathVal = true
					continue
				}
				setsPattern, needsNext := parseGitGrepOption(arg)
				if setsPattern {
					hasPattern = true
				}
				if needsNext {
					expectNonPathVal = true
				}
				continue
			}
		} else if hasPattern && arg == "--" {
			return operands, true
		}

		if !hasPattern {
			hasPattern = true
			continue
		}
		operands = append(operands, arg)
	}
	return operands, false
}

func collectGitOutsideSymlinkOperandSpecs(inv parsedReadOnlyGitInvocation) (operands []string, requireRev bool) {
	if !gitSubcommandTakesRevisionOperands(inv.subcommand) {
		return nil, false
	}
	switch inv.subcommand {
	case "grep":
		return gitGrepPrePathspecOperands(inv.subArgs)
	case "ls-tree":
		if len(inv.preDoubleDashArgs) == 0 {
			return nil, false
		}
		return inv.preDoubleDashArgs[:1], true
	case "cat-file":
		if operand, ok := gitCatFileObjectOperand(inv); ok {
			return []string{operand}, true
		}
		return inv.preDoubleDashArgs, inv.hasDoubleDash
	default:
		return inv.preDoubleDashArgs, inv.hasDoubleDash
	}
}

func collectGitHistoryRevCandidates(inv parsedReadOnlyGitInvocation) []string {
	operands, _ := collectGitOutsideSymlinkOperandSpecs(inv)
	seen := make(map[string]struct{}, len(operands)+1)
	var out []string
	add := func(cand string) {
		trimmed := strings.TrimSpace(strings.TrimPrefix(cand, "^"))
		trimmed, _ = stripGitCaretRangeSuffix(trimmed)
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" || strings.HasPrefix(trimmed, "-") || strings.ContainsRune(trimmed, '\x00') || hasUnbracketedGitColon(trimmed) {
			return
		}
		if _, dup := seen[trimmed]; dup {
			return
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	addOperand := func(raw string) {
		if rev, _, isIndexStage, isRevPath := splitGitRevPathSpec(raw); isRevPath {
			if !isIndexStage {
				add(rev)
			}
			return
		}
		add(raw)
	}
	add("HEAD")
	for _, arg := range operands {
		if rev, _, isIndexStage, isRevPath := splitGitRevPathSpec(arg); isRevPath {
			if !isIndexStage {
				add(rev)
			}
			continue
		}
		if left, right, isRange := splitGitDotRange(arg); isRange {
			addOperand(left)
			addOperand(right)
			continue
		}
		addOperand(arg)
	}
	return out
}

func runGitRevsOnlyProbe(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env []string,
	arg string,
) (oids []string, ok, timedOut, canceled bool) {
	// Force core.warnAmbiguousRefs=true and merge stderr so any refname
	// ambiguity warning (regardless of repo config or locale) fails the strict
	// lower-hex OID check and rejects fail-closed.
	probeArgs := []string{"-c", "core.warnAmbiguousRefs=true", "rev-parse", "--revs-only", "--no-flags", "--end-of-options", arg}
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env
	out := &limitedPrecheckBuffer{limit: 4096}
	code, to, canc, err := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrToStdout, out)
	if to || canc {
		return nil, false, to, canc
	}
	if err != nil || code != 0 || out.Truncated() {
		return nil, false, false, false
	}
	trimmed := bytes.TrimSpace(out.Bytes())
	if len(trimmed) == 0 {
		return nil, true, false, false
	}
	for _, line := range bytes.Split(trimmed, []byte{'\n'}) {
		tok := strings.TrimSpace(strings.TrimSuffix(string(line), "\r"))
		if tok == "" {
			continue
		}
		tok = strings.TrimPrefix(tok, "^")
		if len(tok) < 40 || !isLowerHexString(tok) {
			return nil, false, false, false
		}
		oids = append(oids, tok)
	}
	return oids, true, false, false
}

func resolveConfinedGitOutsideSymlinkOperandSHAs(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env []string,
	arg string,
	requireRev bool,
	checkedCands map[string]struct{},
) (shas []string, ok, timedOut, canceled bool) {
	trimmed := strings.TrimSpace(arg)
	if trimmed == "" || strings.HasPrefix(trimmed, "-") || strings.ContainsRune(trimmed, '\x00') || hasGitUnsafeOutsideSymlinkRevSyntax(trimmed) {
		return nil, false, false, false
	}
	checkedCands[trimmed] = struct{}{}
	if rev, _, isIndexStage, isRevPath := splitGitRevPathSpec(trimmed); isRevPath {
		if isIndexStage {
			return nil, true, false, false
		}
		sha, valid, _, to, canc := resolveGitSingleCommitSHA(runCtx, parentCtx, execPath, topLevel, env, rev)
		if to || canc {
			return nil, false, to, canc
		}
		if !valid {
			return nil, false, false, false
		}
		checkedCands[strings.TrimSpace(rev)] = struct{}{}
		return []string{sha}, true, false, false
	}
	if left, right, isRange := splitGitDotRange(trimmed); isRange {
		if left == "" && right == "" {
			return nil, false, false, false
		}
		for _, side := range []string{left, right} {
			side = strings.TrimSpace(side)
			if side == "" {
				continue
			}
			if strings.HasPrefix(side, "-") || strings.HasPrefix(side, "^") || strings.HasPrefix(side, ".") || strings.Contains(side, "..") || hasUnbracketedGitColon(side) {
				return nil, false, false, false
			}
			sha, valid, _, to, canc := resolveGitSingleCommitSHA(runCtx, parentCtx, execPath, topLevel, env, side)
			if to || canc {
				return nil, false, to, canc
			}
			if !valid {
				return nil, false, false, false
			}
			checkedCands[side] = struct{}{}
			shas = append(shas, sha)
		}
		return shas, true, false, false
	}
	if strings.HasPrefix(trimmed, "^") {
		inner := trimmed[1:]
		if inner == "" || strings.HasPrefix(inner, "^") || strings.HasPrefix(inner, "-") {
			return nil, false, false, false
		}
		sha, valid, _, to, canc := resolveGitSingleCommitSHA(runCtx, parentCtx, execPath, topLevel, env, inner)
		if to || canc {
			return nil, false, to, canc
		}
		if !valid {
			return nil, false, false, false
		}
		checkedCands[inner] = struct{}{}
		return []string{sha}, true, false, false
	}

	oids, probeOK, to, canc := runGitRevsOnlyProbe(runCtx, parentCtx, execPath, topLevel, env, trimmed)
	if to || canc {
		return nil, false, to, canc
	}
	if !probeOK {
		return nil, false, false, false
	}
	if len(oids) == 0 {
		if requireRev || isGitRevLikeOperand(trimmed) {
			return nil, false, false, false
		}
		return nil, true, false, false
	}
	for _, oid := range oids {
		sha, valid, _, to, canc := resolveGitSingleCommitSHA(runCtx, parentCtx, execPath, topLevel, env, oid)
		if to || canc {
			return nil, false, to, canc
		}
		if !valid {
			return nil, false, false, false
		}
		shas = append(shas, sha)
	}
	return shas, true, false, false
}

func verifyConfinedGitOutsideSymlinkDirsUnusedInHistory(
	runCtx, parentCtx context.Context,
	execPath string,
	inv parsedReadOnlyGitInvocation,
	env []string,
	topLevel string,
	outsideSymlinkDirs []string,
) (allowed, timedOut, canceled bool) {
	if len(outsideSymlinkDirs) == 0 {
		return true, false, false
	}

	operands, requireRev := collectGitOutsideSymlinkOperandSpecs(inv)
	validRevs := make([]string, 0, len(operands)+1)
	seenRev := make(map[string]struct{}, len(operands)+1)
	checkedCands := make(map[string]struct{}, len(operands)+2)
	addRev := func(sha string) {
		if sha == "" {
			return
		}
		if _, dup := seenRev[sha]; dup {
			return
		}
		seenRev[sha] = struct{}{}
		validRevs = append(validRevs, sha)
	}

	// Resolve every pre-`--` revision operand fail-closed whenever outside
	// symlink directories exist, never silently dropping unverified rev specs.
	for _, arg := range operands {
		operandSHAs, ok, to, canc := resolveConfinedGitOutsideSymlinkOperandSHAs(
			runCtx, parentCtx, execPath, topLevel, env, arg, requireRev, checkedCands,
		)
		if to || canc {
			return false, to, canc
		}
		if !ok {
			return false, false, false
		}
		for _, sha := range operandSHAs {
			addRev(sha)
			checkedCands[sha] = struct{}{}
		}
	}

	// Include HEAD (when present) and any extracted revision candidates from
	// inv; unborn repos have no HEAD commit yet and stay allowed when rev-list
	// --all --reflog is empty, while any ambiguous ref fails closed.
	for _, cand := range collectGitHistoryRevCandidates(inv) {
		if _, already := checkedCands[cand]; already {
			continue
		}
		checkedCands[cand] = struct{}{}
		sha, valid, ambiguous, to, canc := resolveGitSingleCommitSHA(runCtx, parentCtx, execPath, topLevel, env, cand)
		if to || canc {
			return false, to, canc
		}
		if ambiguous {
			return false, false, false
		}
		if valid {
			addRev(sha)
		}
	}

	probeArgs := make([]string, 0, 7+len(validRevs)+len(outsideSymlinkDirs))
	probeArgs = append(probeArgs, "--literal-pathspecs", "rev-list", "--all", "--reflog", "--full-history", "--max-count=1")
	probeArgs = append(probeArgs, validRevs...)
	probeArgs = append(probeArgs, "--")
	probeArgs = append(probeArgs, outsideSymlinkDirs...)

	unused, to, canc := runGitHistoryUnusedProbe(runCtx, parentCtx, execPath, topLevel, env, probeArgs)
	if !unused || to || canc {
		return false, to, canc
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		// On case-insensitive filesystems, a deleted directory with different
		// casing in Git history can still traverse a symlink on disk.
		icaseArgs := make([]string, 0, 6+len(validRevs)+len(outsideSymlinkDirs))
		icaseArgs = append(icaseArgs, "rev-list", "--all", "--reflog", "--full-history", "--max-count=1")
		icaseArgs = append(icaseArgs, validRevs...)
		icaseArgs = append(icaseArgs, "--")
		for _, dir := range outsideSymlinkDirs {
			icaseArgs = append(icaseArgs, ":(literal,icase)"+dir)
		}
		return runGitHistoryUnusedProbe(runCtx, parentCtx, execPath, topLevel, env, icaseArgs)
	}
	return true, false, false
}

func runGitHistoryUnusedProbe(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env, probeArgs []string,
) (unused, timedOut, canceled bool) {
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env
	out := &limitedPrecheckBuffer{limit: 128}
	code, to, canc, err := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrDiscard, out)
	if to || canc {
		return false, to, canc
	}
	if err != nil || code != 0 || out.Truncated() {
		return false, false, false
	}
	return len(bytes.TrimSpace(out.Bytes())) == 0, false, false
}
