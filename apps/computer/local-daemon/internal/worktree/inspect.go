package worktree

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

var skippedSearchDirs = map[string]struct{}{
	".git":         {},
	"node_modules": {},
	"dist":         {},
	"build":        {},
	"target":       {},
	".next":        {},
	".turbo":       {},
	".cache":       {},
	"__pycache__":  {},
}

func validateInspectableRoot(targetPath string) (string, error) {
	trimmed := strings.TrimSpace(targetPath)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", newError(CodeInvalidPath, ErrInvalidPath, "worktree path must be an absolute path")
	}
	if IsDisallowedWorkspaceRoot(trimmed) {
		return "", newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "target directory is not permitted for workspace inspection")
	}
	realPath, err := filepath.EvalSymlinks(filepath.Clean(trimmed))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", newError(CodeNotFound, ErrNotFound, "worktree directory was not found")
		}
		return "", newError(CodeInvalidPath, ErrInvalidPath, "unable to resolve worktree path")
	}
	realPath = filepath.Clean(realPath)
	if IsDisallowedWorkspaceRoot(realPath) {
		return "", newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "resolved worktree directory is not permitted")
	}
	info, err := os.Stat(realPath)
	if err != nil {
		return "", newError(CodeNotFound, ErrNotFound, "worktree directory was not found")
	}
	if !info.IsDir() {
		return "", newError(CodeNotDirectory, ErrNotDirectory, "worktree path is not a directory")
	}
	return realPath, nil
}

// Tree returns a confined, read-only listing or bounded filename search inside targetPath.
func (m *Manager) Tree(_ context.Context, targetPath, relPath, queryFilter string) (TreeResult, error) {
	rootReal, err := validateInspectableRoot(targetPath)
	if err != nil {
		return TreeResult{}, err
	}
	normRel, _, dirReal, err := ResolveConfinedTarget(rootReal, relPath)
	if err != nil {
		return TreeResult{}, err
	}
	st, err := os.Stat(dirReal)
	if err != nil {
		return TreeResult{}, newError(CodeNotFound, ErrNotFound, "directory not found")
	}
	if !st.IsDir() {
		return TreeResult{}, newError(CodeNotDirectory, ErrNotDirectory, "target path is not a directory")
	}

	needle := strings.ToLower(strings.TrimSpace(queryFilter))
	needle, _ = TruncateUTF8(needle, 120)

	entries := make([]TreeEntry, 0, 32)
	truncated := false

	if needle != "" {
		type searchNode struct {
			absDir string
			relDir string
		}
		visited := map[string]struct{}{dirReal: {}}
		queue := []searchNode{{absDir: dirReal, relDir: normRel}}
		visitedDirs := 0

		for len(queue) > 0 && visitedDirs < maxSearchVisitedDirs {
			cur := queue[0]
			queue = queue[1:]
			visitedDirs++

			dirents, readErr := os.ReadDir(cur.absDir)
			if readErr != nil {
				continue
			}
			for _, d := range dirents {
				name := d.Name()
				if strings.EqualFold(name, ".git") {
					continue
				}
				entryRel := name
				if cur.relDir != "" {
					entryRel = cur.relDir + "/" + name
				}
				entryAbs := filepath.Join(cur.absDir, name)
				entry, childDirReal, ok := inspectTreeDirent(rootReal, entryAbs, entryRel, name)
				if !ok {
					continue
				}
				if entry.Kind == "dir" && childDirReal != "" {
					if _, skip := skippedSearchDirs[strings.ToLower(name)]; !skip && !HasSensitiveDirectorySegment(entryRel) {
						if _, seen := visited[childDirReal]; !seen {
							visited[childDirReal] = struct{}{}
							queue = append(queue, searchNode{absDir: entryAbs, relDir: entryRel})
						}
					}
				}
				if strings.Contains(strings.ToLower(name), needle) || strings.Contains(strings.ToLower(entryRel), needle) {
					entries = append(entries, entry)
					if len(entries) > MaxTreeEntries {
						truncated = true
						break
					}
				}
			}
			if truncated {
				break
			}
		}
		if len(queue) > 0 && visitedDirs >= maxSearchVisitedDirs {
			truncated = true
		}
	} else {
		dirents, readErr := os.ReadDir(dirReal)
		if readErr != nil {
			return TreeResult{}, newError(CodeForbiddenPath, ErrForbiddenPath, "unable to list worktree directory")
		}
		for _, d := range dirents {
			name := d.Name()
			if strings.EqualFold(name, ".git") {
				continue
			}
			entryRel := name
			if normRel != "" {
				entryRel = normRel + "/" + name
			}
			entryAbs := filepath.Join(dirReal, name)
			entry, _, ok := inspectTreeDirent(rootReal, entryAbs, entryRel, name)
			if !ok {
				continue
			}
			entries = append(entries, entry)
		}
	}

	slices.SortFunc(entries, func(a, b TreeEntry) int {
		if a.Kind != b.Kind {
			if a.Kind == "dir" {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Path, b.Path)
	})

	totalEntries := len(entries)
	if totalEntries > MaxTreeEntries {
		truncated = true
		entries = entries[:MaxTreeEntries]
	}

	parentPath := ""
	if idx := strings.LastIndex(normRel, "/"); idx > 0 {
		parentPath = normRel[:idx]
	}

	return TreeResult{
		WorktreePath: rootReal,
		Path:         normRel,
		ParentPath:   parentPath,
		Entries:      entries,
		TotalEntries: totalEntries,
		Truncated:    truncated,
	}, nil
}

func inspectTreeDirent(rootReal, entryAbs, entryRel, name string) (TreeEntry, string, bool) {
	lst, err := os.Lstat(entryAbs)
	if err != nil {
		return TreeEntry{}, "", false
	}
	var (
		kind         string
		sizeBytes    int64
		modifiedAt   time.Time
		targetRel    = entryRel
		childDirReal string
	)
	switch {
	case lst.Mode()&os.ModeSymlink != 0:
		targetReal, err := filepath.EvalSymlinks(entryAbs)
		if err != nil {
			return TreeEntry{}, "", false
		}
		targetReal = filepath.Clean(targetReal)
		if !isInsideRoot(rootReal, targetReal) {
			return TreeEntry{}, "", false
		}
		rel, err := filepath.Rel(rootReal, targetReal)
		if err != nil {
			return TreeEntry{}, "", false
		}
		targetRel = filepath.ToSlash(rel)
		if HasGitInternalSegment(targetRel) {
			return TreeEntry{}, "", false
		}
		tst, err := os.Stat(targetReal)
		if err != nil {
			return TreeEntry{}, "", false
		}
		if tst.IsDir() {
			kind = "dir"
			childDirReal = targetReal
		} else if tst.Mode().IsRegular() {
			kind = "file"
			sizeBytes = tst.Size()
		} else {
			return TreeEntry{}, "", false
		}
		modifiedAt = tst.ModTime()
	case lst.IsDir():
		kind = "dir"
		if resolved, err := filepath.EvalSymlinks(entryAbs); err == nil {
			childDirReal = filepath.Clean(resolved)
		}
		modifiedAt = lst.ModTime()
	case lst.Mode().IsRegular():
		kind = "file"
		sizeBytes = lst.Size()
		modifiedAt = lst.ModTime()
	default:
		return TreeEntry{}, "", false
	}

	restricted := kind == "file" && (IsSensitiveFilePath(entryRel) || IsSensitiveFilePath(targetRel))
	return TreeEntry{
		Name:       name,
		Path:       entryRel,
		Kind:       kind,
		SizeBytes:  sizeBytes,
		ModifiedAt: modifiedAt.UTC().Format(time.RFC3339),
		Restricted: restricted,
	}, childDirReal, true
}

// ReadFile returns a bounded, confined read-only preview of one file inside targetPath.
func (m *Manager) ReadFile(_ context.Context, targetPath, relPath string, requestedMaxBytes int) (FileResult, error) {
	rootReal, err := validateInspectableRoot(targetPath)
	if err != nil {
		return FileResult{}, err
	}
	norm, err := NormalizeRelPath(relPath)
	if err != nil {
		return FileResult{}, err
	}
	if norm == "" {
		return FileResult{}, newError(CodeInvalidPath, ErrInvalidPath, "file path is required")
	}
	if IsSensitiveFilePath(norm) {
		return FileResult{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "sensitive credential files cannot be read")
	}
	_, _, realPath, err := ResolveConfinedTarget(rootReal, norm)
	if err != nil {
		return FileResult{}, err
	}
	relFromRoot, err := filepath.Rel(rootReal, realPath)
	if err != nil {
		return FileResult{}, newError(CodeOutsideWorktree, ErrOutsideWorktree, "unable to verify file confinement")
	}
	if IsSensitiveFilePath(filepath.ToSlash(relFromRoot)) {
		return FileResult{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "sensitive credential files cannot be read")
	}

	maxBytes := MaxFileReadBytes
	if requestedMaxBytes > 0 {
		if requestedMaxBytes < MinFileReadBytes {
			maxBytes = MinFileReadBytes
		} else if requestedMaxBytes < MaxFileReadBytes {
			maxBytes = requestedMaxBytes
		}
	}

	root, err := os.OpenRoot(rootReal)
	if err != nil {
		return FileResult{}, newError(CodeForbiddenPath, ErrForbiddenPath, "unable to open worktree root")
	}
	defer root.Close()

	file, err := root.Open(filepath.ToSlash(relFromRoot))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return FileResult{}, newError(CodeNotFound, ErrNotFound, "file not found")
		}
		return FileResult{}, newError(CodeForbiddenPath, ErrForbiddenPath, "unable to open worktree file")
	}
	defer file.Close()

	st, err := file.Stat()
	if err != nil {
		return FileResult{}, newError(CodeNotFound, ErrNotFound, "file not found")
	}
	if !st.Mode().IsRegular() {
		return FileResult{}, newError(CodeNotFile, ErrNotFile, "target path is not a regular file")
	}

	data, err := io.ReadAll(io.LimitReader(file, int64(maxBytes)+1))
	if err != nil {
		return FileResult{}, newError(CodeForbiddenPath, ErrForbiddenPath, "unable to read worktree file")
	}
	truncated := len(data) > maxBytes
	if truncated {
		data = data[:maxBytes]
	}

	sniffLen := min(len(data), binarySniffBytes)
	isBinary := false
	for i := range sniffLen {
		if data[i] == 0 {
			isBinary = true
			break
		}
	}

	name := path.Base(norm)
	if isBinary {
		return FileResult{
			WorktreePath: rootReal,
			Path:         norm,
			Name:         name,
			SizeBytes:    st.Size(),
			LineCount:    0,
			Language:     "binary",
			IsBinary:     true,
			Truncated:    false,
			Content:      "",
		}, nil
	}

	content := string(data)
	if truncated {
		content, _ = TruncateUTF8(content, maxBytes)
	}
	lineCount := 0
	if content != "" {
		lineCount = strings.Count(strings.TrimSuffix(content, "\n"), "\n") + 1
	}

	return FileResult{
		WorktreePath: rootReal,
		Path:         norm,
		Name:         name,
		SizeBytes:    st.Size(),
		LineCount:    lineCount,
		Language:     InferLanguage(name),
		IsBinary:     false,
		Truncated:    truncated,
		Content:      content,
	}, nil
}

// Status inspects a worktree (or any valid Git working tree), returning branch
// state, changed files with line counts, bounded sanitized unified diff, and
// optional GitHub PR details.
func (m *Manager) Status(ctx context.Context, targetPath string, opts StatusOptions) (StatusResult, error) {
	rootReal, err := validateInspectableRoot(targetPath)
	if err != nil {
		return StatusResult{}, err
	}

	diffRelPath := ""
	if strings.TrimSpace(opts.DiffPath) != "" {
		norm, normErr := NormalizeRelPath(opts.DiffPath)
		if normErr != nil {
			return StatusResult{}, normErr
		}
		if strings.HasPrefix(norm, "-") || strings.HasPrefix(norm, ":") {
			return StatusResult{}, newError(CodeInvalidPath, ErrInvalidPath, "diff path cannot begin with '-' or ':'")
		}
		if IsSensitiveFilePath(norm) {
			return StatusResult{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "sensitive credential files cannot be diffed")
		}
		candidateAbs := filepath.Join(rootReal, filepath.FromSlash(norm))
		if _, lstatErr := os.Lstat(candidateAbs); lstatErr == nil {
			_, _, confinedReal, confErr := ResolveConfinedTarget(rootReal, norm)
			if confErr != nil {
				return StatusResult{}, confErr
			}
			relFromRoot, relErr := filepath.Rel(rootReal, confinedReal)
			if relErr != nil || IsSensitiveFilePath(filepath.ToSlash(relFromRoot)) {
				return StatusResult{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "sensitive credential files cannot be diffed")
			}
		}
		diffRelPath = norm
	}

	statusStdout, isGitRepo := tryGitStatus(ctx, rootReal)
	if !isGitRepo {
		return StatusResult{
			Worktree: Info{
				ID:   WorktreeIDForPath(rootReal),
				Path: rootReal,
			},
			IsGit:    false,
			Files:    []FileChange{},
			DiffPath: diffRelPath,
			Staged:   opts.Staged,
		}, nil
	}

	parsed := parsePorcelainV2Status(statusStdout)
	headSubject := ""
	if parsed.HeadSHA != "" {
		if logOut, _, logErr := runGit(ctx, rootReal, "log", "-1", "--format=%s", "--", "."); logErr == nil {
			headSubject = strings.TrimSpace(logOut)
		}
	}

	numstats := make(map[string]numstat)
	if wtOut, _, wtErr := runGit(ctx, rootReal, "diff", "--no-ext-diff", "--no-textconv", "--relative", "--numstat", "--", "."); wtErr == nil {
		for k, v := range parseNumstatMap(wtOut) {
			prev := numstats[k]
			numstats[k] = numstat{additions: prev.additions + v.additions, deletions: prev.deletions + v.deletions}
		}
	}
	if cachedOut, _, cachedErr := runGit(ctx, rootReal, "diff", "--no-ext-diff", "--no-textconv", "--relative", "--cached", "--numstat", "--", "."); cachedErr == nil {
		for k, v := range parseNumstatMap(cachedOut) {
			prev := numstats[k]
			numstats[k] = numstat{additions: prev.additions + v.additions, deletions: prev.deletions + v.deletions}
		}
	}

	files := make([]FileChange, 0, len(parsed.Files))
	var targetChange *FileChange
	for _, f := range parsed.Files {
		if st, ok := numstats[f.Path]; ok {
			add := st.additions
			del := st.deletions
			f.Additions = &add
			f.Deletions = &del
		}
		files = append(files, f)
		if diffRelPath != "" && f.Path == diffRelPath {
			copied := f
			targetChange = &copied
		}
	}

	diffText := ""
	diffTruncated := false
	if diffRelPath != "" && targetChange != nil && targetChange.Untracked {
		fileRes, fileErr := m.ReadFile(ctx, rootReal, diffRelPath, MaxDiffBytes)
		if fileErr != nil {
			return StatusResult{}, fileErr
		}
		if fileRes.IsBinary {
			diffText = fmt.Sprintf("Binary untracked file: %s (%d bytes)", diffRelPath, fileRes.SizeBytes)
		} else {
			rawLines := strings.Split(fileRes.Content, "\n")
			renderedLines := make([]string, 0, len(rawLines)+5)
			renderedLines = append(renderedLines,
				fmt.Sprintf("diff --git a/%s b/%s", diffRelPath, diffRelPath),
				"new file",
				"--- /dev/null",
				fmt.Sprintf("+++ b/%s", diffRelPath),
				fmt.Sprintf("@@ -0,0 +1,%d @@", len(rawLines)),
			)
			for _, l := range rawLines {
				renderedLines = append(renderedLines, "+"+l)
			}
			bounded, wasTruncated := TruncateUTF8(strings.Join(renderedLines, "\n"), MaxDiffBytes)
			diffText = bounded
			diffTruncated = fileRes.Truncated || wasTruncated
		}
	} else {
		diffArgs := []string{
			"diff",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--src-prefix=a/",
			"--dst-prefix=b/",
			"--relative",
		}
		if opts.Staged {
			diffArgs = append(diffArgs, "--cached")
		}
		diffTarget := "."
		if diffRelPath != "" {
			diffTarget = diffRelPath
		}
		diffArgs = append(diffArgs, "--", diffTarget)
		rawDiff, capped, diffErr := runGitDiffBounded(ctx, rootReal, maxDiffCaptureBytes, diffArgs...)
		if diffErr == nil {
			sanitized := FilterSensitiveDiffSections(rawDiff)
			bounded, wasTruncated := TruncateUTF8(sanitized, MaxDiffBytes)
			diffText = bounded
			diffTruncated = capped || wasTruncated
		}
	}

	wtInfo := m.describeWorktree(ctx, rootReal, parsed.Branch, parsed.HeadSHA, len(files))
	var pr *PRInfo
	if opts.IncludePR {
		pr = m.detectPR(ctx, rootReal)
		if pr != nil {
			wtInfo.PR = pr
		}
	}

	shortSHA := parsed.HeadSHA
	if len(shortSHA) > 8 {
		shortSHA = shortSHA[:8]
	}

	return StatusResult{
		Worktree:      wtInfo,
		IsGit:         true,
		Branch:        parsed.Branch,
		HeadSHA:       shortSHA,
		HeadSubject:   headSubject,
		Ahead:         parsed.Ahead,
		Behind:        parsed.Behind,
		DirtyCount:    len(files),
		Files:         files,
		DiffPath:      diffRelPath,
		Staged:        opts.Staged,
		Diff:          diffText,
		DiffTruncated: diffTruncated,
		PR:            pr,
	}, nil
}
