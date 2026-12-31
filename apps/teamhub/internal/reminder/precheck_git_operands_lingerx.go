package reminder

import (
	"bufio"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

func hasGitPathspecMagic(arg string) bool {
	return strings.HasPrefix(arg, ":(") || strings.HasPrefix(arg, ":!") || strings.HasPrefix(arg, ":^")
}

func validateGitPathOperandLexical(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || hasGitPathspecMagic(trimmed) || isUnsafeGitPathOperand(trimmed) {
		return false
	}
	return !isProtectedPrecheckPath(trimmed)
}

func validateGitLineRangeSpecLexical(spec string) bool {
	filePath, ok := extractGitLineRangeFilePath(spec)
	if !ok {
		return false
	}
	trimmed := strings.TrimSpace(filePath)
	if trimmed == "." || trimmed == "./" ||
		strings.HasSuffix(trimmed, "/") || strings.HasSuffix(trimmed, `\`) {
		return false
	}
	return validateGitPathOperandLexical(trimmed)
}

func validateGitPositionalArgLexical(arg string) bool {
	trimmed := strings.TrimSpace(arg)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return false
	}
	if hasGitPathspecMagic(trimmed) || isUnsafeGitPathOperand(trimmed) || isProtectedPrecheckPath(trimmed) {
		return false
	}
	for rest := trimmed; ; {
		_, pathPart, ok := strings.Cut(rest, ":")
		if !ok {
			break
		}
		if pathPart == "" {
			return false
		}
		if hasGitPathspecMagic(pathPart) || isUnsafeGitPathOperand(pathPart) || isProtectedPrecheckPath(pathPart) {
			return false
		}
		rest = pathPart
	}
	return true
}

// hasPreDoubleDashBannedReadOnlyGitFlag scans all option tokens before `--`
// without skipping option values so multi-pass parsers (such as log/show
// Pass-1 parse_options and diff's --no-index pre-scan) cannot activate a banned
// flag hidden behind a separate value-taking option. For `grep`, single-dash
// pattern tokens after `-e` are validated by the single-pass grep parser while
// double-dash banned flags remain unconditionally rejected here.
func hasPreDoubleDashBannedReadOnlyGitFlag(subcommand string, subArgs []string) bool {
	for _, arg := range subArgs {
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if subcommand == "grep" && !strings.HasPrefix(arg, "--") {
			continue
		}
		if flagName, _, _ := strings.Cut(arg, "="); flagName == "--end-of-options" {
			return true
		}
		if isBannedReadOnlyGitFlag(subcommand, arg) {
			return true
		}
	}
	return false
}

// gitOperandHasWorkspaceDiskCollision reports whether a candidate `rev:path`
// operand also matches an on-disk entry (file, directory, symlink, or special
// file) or triggers a non-ENOENT Lstat error inside the effective working
// directory, repository top-level, or confined workspace root. Callers force
// confirmedBlobOperandsOnly to false on collision so protected exclude
// pathspecs are never stripped when a same-named workspace entry exists.
func gitOperandHasWorkspaceDiskCollision(resolvedRoot, topLevel, workDir string, globalCDirs []string, arg string) bool {
	if resolvedRoot == "" {
		return true
	}
	trimmed := strings.TrimSpace(arg)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return true
	}
	effectiveDir := workDir
	for _, cDir := range globalCDirs {
		effectiveDir = filepath.Join(effectiveDir, cDir)
	}
	resolvedEff, err := resolveDirectoryInsideRoot(resolvedRoot, effectiveDir)
	if err != nil {
		return true
	}
	dirs := make([]string, 0, 3)
	addDir := func(d string) {
		if d == "" {
			return
		}
		clean := filepath.Clean(d)
		if !slices.Contains(dirs, clean) {
			dirs = append(dirs, clean)
		}
	}
	addDir(resolvedEff)
	addDir(topLevel)
	addDir(resolvedRoot)

	relArg := filepath.FromSlash(trimmed)
	for _, base := range dirs {
		candidate := filepath.Join(base, relArg)
		if _, lerr := os.Lstat(candidate); lerr == nil || !errors.Is(lerr, os.ErrNotExist) {
			return true
		}
	}
	return false
}

func readBoundedNulRecord(reader *bufio.Reader, scratch []byte, maxBytes int) (rec, nextScratch []byte, eof, ok bool) {
	chunk, err := reader.ReadSlice(0)
	if err == nil {
		if len(chunk) == 0 || len(chunk)-1 > maxBytes {
			return nil, scratch[:0], false, false
		}
		return chunk[:len(chunk)-1], scratch[:0], false, true
	}
	if errors.Is(err, io.EOF) {
		if len(chunk) == 0 {
			return nil, scratch[:0], true, true
		}
		return nil, scratch[:0], false, false
	}
	if !errors.Is(err, bufio.ErrBufferFull) {
		return nil, scratch[:0], false, false
	}

	scratch = append(scratch[:0], chunk...)
	for {
		if len(scratch) > maxBytes {
			return nil, scratch[:0], false, false
		}
		part, partErr := reader.ReadSlice(0)
		if partErr == nil {
			if len(part) == 0 || len(scratch)+len(part)-1 > maxBytes {
				return nil, scratch[:0], false, false
			}
			scratch = append(scratch, part[:len(part)-1]...)
			return scratch, scratch, false, true
		}
		if errors.Is(partErr, bufio.ErrBufferFull) {
			if len(scratch)+len(part) > maxBytes {
				return nil, scratch[:0], false, false
			}
			scratch = append(scratch, part...)
			continue
		}
		return nil, scratch[:0], false, false
	}
}
