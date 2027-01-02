package reminder

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

var protectedPrecheckSegments = map[string]bool{
	".git":          true,
	".github":       true,
	".agents":       true,
	".claude":       true,
	".codex":        true,
	".gemini":       true,
	".cursor":       true,
	".pi":           true,
	".teamhub":      true,
	".lingerx":      true,
	".ssh":          true,
	".gnupg":        true,
	".aws":          true,
	".kube":         true,
	".docker":       true,
	".azure":        true,
	".config":       true,
	".netrc":        true,
	".husky":        true,
	".vscode":       true,
	".env":          true,
	".envrc":        true,
	".mcp.json":     true,
	".npmrc":        true,
	".gitconfig":    true,
	".gitmodules":   true,
	".bashrc":       true,
	".bash_profile": true,
	".bash_login":   true,
	".bash_logout":  true,
	".profile":      true,
	".zshrc":        true,
	".zshenv":       true,
	".zprofile":     true,
	".zlogin":       true,
	".zlogout":      true,
	".cshrc":        true,
	".tcshrc":       true,
	".kshrc":        true,
}

var protectedPrecheckRootDirs = map[string]bool{
	"agent": true,
}

func isProtectedPrecheckSegment(segment string) bool {
	lower := strings.ToLower(strings.TrimSpace(segment))
	if lower == "" || lower == "." || lower == ".." {
		return false
	}
	if idx := strings.IndexByte(lower, ':'); idx >= 0 {
		lower = lower[:idx]
		if lower == "" || lower == "." || lower == ".." {
			return false
		}
	}
	if protectedPrecheckSegments[lower] || strings.HasPrefix(lower, ".env") {
		return true
	}
	trimmed := strings.TrimRight(lower, " .")
	if trimmed != "" && trimmed != lower {
		if protectedPrecheckSegments[trimmed] || strings.HasPrefix(trimmed, ".env") {
			return true
		}
	}
	return false
}

func isProtectedPrecheckPath(relPath string) bool {
	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" {
		return false
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return true
	}
	slashed := strings.ReplaceAll(trimmed, `\`, "/")
	if hasProtectedPrecheckSegment(slashed, false) {
		return true
	}
	cleaned := strings.TrimLeft(path.Clean(slashed), "/")
	if cleaned == "" || cleaned == "." {
		return false
	}
	return hasProtectedPrecheckSegment(cleaned, true)
}

func hasProtectedPrecheckSegment(slashed string, checkRootDir bool) bool {
	firstMeaningful := true
	for _, segment := range strings.Split(slashed, "/") {
		if segment == "" || segment == "." {
			continue
		}
		if isProtectedPrecheckSegment(segment) {
			return true
		}
		if checkRootDir && firstMeaningful {
			lower := strings.TrimRight(strings.ToLower(strings.TrimSpace(segment)), " .")
			if protectedPrecheckRootDirs[lower] {
				return true
			}
		}
		firstMeaningful = false
	}
	return false
}

func isSafeRelativePrecheckPath(raw string) bool {
	if raw == "" || raw != strings.TrimSpace(raw) || raw == "-" || isUnsafeGitPathOperand(raw) {
		return false
	}
	return !isProtectedPrecheckPath(raw)
}

func validateReadOnlyLSArgs(args []string) bool {
	paths, ok := parseReadOnlyLSArgs(args)
	if !ok {
		return false
	}
	for _, p := range paths {
		if !isSafeRelativePrecheckPath(p) {
			return false
		}
	}
	return true
}

func parseReadOnlyLSArgs(args []string) ([]string, bool) {
	afterDoubleDash := false
	var paths []string
	for _, arg := range args {
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			switch arg {
			case "--all", "--almost-all", "--directory", "--reverse", "--human-readable", "--classify", "--color=never":
				continue
			default:
				return nil, false
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			for _, ch := range arg[1:] {
				switch ch {
				case 'a', 'A', 'l', '1', 'h', 't', 'r', 'S', 'd', 'F':
				default:
					return nil, false
				}
			}
			continue
		}
		paths = append(paths, arg)
	}
	return paths, true
}

func validateReadOnlyStatArgs(args []string) bool {
	paths, ok := parseReadOnlyStatArgs(args)
	if !ok || len(paths) == 0 {
		return false
	}
	for _, p := range paths {
		if !isSafeRelativePrecheckPath(p) {
			return false
		}
	}
	return true
}

func parseReadOnlyStatArgs(args []string) ([]string, bool) {
	afterDoubleDash := false
	var paths []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "--") {
			if arg == "--terse" || arg == "--dereference" {
				continue
			}
			name, _, hasEq := strings.Cut(arg, "=")
			switch name {
			case "--format", "--printf":
				if !hasEq {
					if i+1 >= len(args) {
						return nil, false
					}
					i++
				}
				continue
			default:
				return nil, false
			}
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") && len(arg) > 1 {
			// Reject -f and -t outright because GNU coreutils treats them as
			// 0-argument flags (--file-system / --terse) while BSD stat treats
			// them as 1-argument format flags, creating a path-confinement gap.
			switch arg {
			case "-L", "-x", "-s":
				continue
			case "-c":
				if i+1 >= len(args) {
					return nil, false
				}
				i++
				continue
			default:
				return nil, false
			}
		}
		paths = append(paths, arg)
	}
	return paths, true
}

func validateReadOnlyTestArgs(args []string) bool {
	paths, ok := parseReadOnlyTestArgs(args)
	if !ok {
		return false
	}
	for _, p := range paths {
		if !isSafeRelativePrecheckPath(p) {
			return false
		}
	}
	return true
}

func parseReadOnlyTestArgs(args []string) ([]string, bool) {
	if len(args) == 0 {
		return nil, false
	}
	if args[0] == "!" {
		args = args[1:]
		if len(args) == 0 {
			return nil, false
		}
	}
	switch len(args) {
	case 1:
		if strings.HasPrefix(args[0], "-") {
			return nil, false
		}
		return nil, true
	case 2:
		op, operand := args[0], args[1]
		switch op {
		case "-e", "-f", "-d", "-s", "-r", "-w", "-x", "-L", "-h":
			return []string{operand}, true
		case "-n", "-z":
			return nil, true
		default:
			return nil, false
		}
	case 3:
		left, op, right := args[0], args[1], args[2]
		switch op {
		case "=", "==", "!=":
			return nil, true
		case "-eq", "-ne", "-lt", "-le", "-gt", "-ge":
			if _, err := strconv.ParseInt(left, 10, 64); err != nil {
				return nil, false
			}
			if _, err := strconv.ParseInt(right, 10, 64); err != nil {
				return nil, false
			}
			return nil, true
		case "-nt", "-ot":
			return []string{left, right}, true
		default:
			return nil, false
		}
	default:
		return nil, false
	}
}

// validateServerFallbackClauses enforces filesystem confinement before running
// validated precheck clauses on the TeamHub server. When confinedWorkDir is
// empty, git, jq file operands, ls, stat, and file-probing test/[ expressions
// fail closed so ServerFallback cannot read or probe host server files.
func validateServerFallbackClauses(clauses []precheckClause, confinedWorkDir string) (string, error) {
	var resolvedRoot string
	if confinedWorkDir != "" {
		if strings.TrimSpace(confinedWorkDir) == "" {
			return "", errors.New("confined precheck root directory is unavailable")
		}
		var err error
		resolvedRoot, err = resolveConfinedPrecheckRoot(confinedWorkDir)
		if err != nil {
			return "", err
		}
	}

	confineAll := func(program string, paths []string) error {
		if resolvedRoot == "" {
			return fmt.Errorf("%s filesystem access is forbidden without a confined workspace directory", program)
		}
		for _, p := range paths {
			if _, err := confineServerPrecheckPath(resolvedRoot, p); err != nil {
				return fmt.Errorf("%s path %q rejected: %w", program, p, err)
			}
		}
		return nil
	}

	for _, clause := range clauses {
		switch clause.program {
		case "true", "false":
			continue
		case "gh", "teamhub":
			return "", fmt.Errorf("%s is forbidden in server fallback precheck", clause.program)
		case "git":
			if resolvedRoot == "" {
				return "", errors.New("git is forbidden without a confined workspace directory")
			}
			if err := validateServerFallbackGitClause(clause.args, resolvedRoot); err != nil {
				return "", err
			}
		case "jq":
			_, files, nullInput, ok := parseReadOnlyJQArgs(clause.args)
			if !ok {
				return "", errors.New("jq arguments rejected by read-only policy")
			}
			if len(files) > 0 {
				if err := confineAll("jq", files); err != nil {
					return "", err
				}
			} else if !nullInput {
				return "", errors.New("jq requires -n when no confined file operand is provided")
			}
		case "ls":
			paths, ok := parseReadOnlyLSArgs(clause.args)
			if !ok {
				return "", errors.New("ls arguments rejected by read-only policy")
			}
			if resolvedRoot == "" {
				return "", errors.New("ls is forbidden without a confined workspace directory")
			}
			if err := confineAll("ls", paths); err != nil {
				return "", err
			}
		case "stat":
			paths, ok := parseReadOnlyStatArgs(clause.args)
			if !ok || len(paths) == 0 {
				return "", errors.New("stat arguments rejected by read-only policy")
			}
			if err := confineAll("stat", paths); err != nil {
				return "", err
			}
		case "test":
			paths, ok := parseReadOnlyTestArgs(clause.args)
			if !ok {
				return "", errors.New("test arguments rejected by read-only policy")
			}
			if len(paths) > 0 {
				if err := confineAll("test", paths); err != nil {
					return "", err
				}
			}
		case "[":
			if len(clause.args) == 0 || clause.args[len(clause.args)-1] != "]" {
				return "", errors.New("unclosed [ expression")
			}
			paths, ok := parseReadOnlyTestArgs(clause.args[:len(clause.args)-1])
			if !ok {
				return "", errors.New("[ arguments rejected by read-only policy")
			}
			if len(paths) > 0 {
				if err := confineAll("[", paths); err != nil {
					return "", err
				}
			}
		default:
			return "", fmt.Errorf("%s is forbidden in server fallback precheck", clause.program)
		}
	}
	return resolvedRoot, nil
}

func resolveConfinedPrecheckRoot(root string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("resolve confined precheck root: %w", err)
	}
	info, err := os.Stat(absRoot)
	if err != nil || !info.IsDir() {
		return "", errors.New("confined precheck root directory is unavailable")
	}
	resolved, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("resolve confined precheck root symlinks: %w", err)
	}
	return filepath.Clean(resolved), nil
}

func confineServerPrecheckPath(resolvedRoot, rawPath string) (string, error) {
	if rawPath == "" || rawPath != strings.TrimSpace(rawPath) || rawPath == "-" {
		return "", errors.New("invalid path")
	}
	if strings.ContainsRune(rawPath, '\x00') {
		return "", errors.New("null byte in path")
	}
	if strings.HasPrefix(rawPath, "~") || isUnsafeGitPathOperand(rawPath) {
		return "", errors.New("path escapes confined workspace")
	}
	if isProtectedPrecheckPath(rawPath) {
		return "", errors.New("access to protected workspace path is forbidden")
	}

	candidate := filepath.Clean(filepath.Join(resolvedRoot, rawPath))
	rel, err := filepath.Rel(resolvedRoot, candidate)
	if err != nil || !isWithinPrecheckRel(rel) {
		return "", errors.New("path escapes confined workspace")
	}
	if rel != "." && isProtectedPrecheckPath(rel) {
		return "", errors.New("access to protected workspace path is forbidden")
	}

	realPath, err := evalPrecheckSymlinksWithMissingTail(candidate)
	if err != nil {
		return "", errConfinedWorkspacePathUnsafe
	}
	realRel, err := filepath.Rel(resolvedRoot, realPath)
	if err != nil || !isWithinPrecheckRel(realRel) {
		return "", errConfinedWorkspacePathUnsafe
	}
	if realRel != "." && isProtectedPrecheckPath(realRel) {
		return "", errConfinedWorkspacePathUnsafe
	}
	if err := rejectHardLinkPrecheckFile(realPath); err != nil {
		return "", err
	}
	return realPath, nil
}

func rejectHardLinkPrecheckFile(target string) error {
	info, err := os.Lstat(target)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.New("path metadata cannot be inspected safely")
	}
	if info.IsDir() {
		if isPrecheckReparsePoint(target, info) {
			return errors.New("directory reparse point is forbidden in confined workspace")
		}
		return nil
	}
	if info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(target, info) {
		return errors.New("symlink target cannot be verified safely")
	}
	if !info.Mode().IsRegular() {
		return errors.New("special file access is forbidden in confined workspace")
	}
	links, err := precheckFileLinkCount(target, info)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return errors.New("file link count cannot be verified safely")
	}
	if links != 1 {
		return errors.New("hard-link file access is forbidden in confined workspace")
	}
	return nil
}

func isWithinPrecheckRel(rel string) bool {
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return !slices.Contains(strings.Split(filepath.ToSlash(rel), "/"), "..")
}

func evalPrecheckSymlinksWithMissingTail(target string) (string, error) {
	if slices.Contains(strings.Split(strings.ReplaceAll(target, `\`, "/"), "/"), "..") {
		return "", errConfinedWorkspacePathUnsafe
	}
	cleaned := filepath.Clean(target)
	var missing []string
	cur := cleaned
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			parts := make([]string, 0, len(missing)+1)
			parts = append(parts, resolved)
			for i := len(missing) - 1; i >= 0; i-- {
				parts = append(parts, missing[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		if info, lerr := os.Lstat(cur); lerr == nil && info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("dangling symlink cannot be resolved safely")
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", err
		}
		missing = append(missing, filepath.Base(cur))
		cur = parent
	}
}
