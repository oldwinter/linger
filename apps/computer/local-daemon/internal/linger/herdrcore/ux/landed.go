package ux

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// MaxLandedCacheEntries bounds the persisted conflict/landed cache.
	MaxLandedCacheEntries = 256
	// MaxLandedFilesInspected caps per-branch diff-tree file inspections.
	MaxLandedFilesInspected = 200
)

// LandedResult reports whether a branch's changes have landed on base (merged
// or squashed/rebased) using strictly zero-write Git inspection (Invariant I5).
type LandedResult struct {
	RepoRoot      string   `json:"repo_root"`
	Branch        string   `json:"branch"`
	Base          string   `json:"base"`
	BranchOID     string   `json:"branch_oid"`
	BaseOID       string   `json:"base_oid"`
	Landed        bool     `json:"landed"`
	Status        string   `json:"status"` // "merged" | "squashed" | "diverged" | "not_landed" | "unknown"
	ConflictFiles []string `json:"conflict_files,omitempty"`
	Cached        bool     `json:"cached"`
	CheckedAt     string   `json:"checked_at"`
}

type landedCacheEntry struct {
	Key    string       `json:"key"`
	Result LandedResult `json:"result"`
}

// LandedDetector detects merged, squashed, rebased, or conflicting branches
// with ZERO writes to .git/objects (Invariant I5), combining direct .git/HEAD
// + packed-refs parsing with read-only git diff-tree + git merge-file -p --object-id
// and an atomic 0600 bounded cache under $XDG_STATE_HOME/linger/herdr-core/landed-commits.json.
type LandedDetector struct {
	mu        sync.Mutex
	cachePath string
	now       func() time.Time
	cache     map[string]LandedResult
	order     []string
}

// NewLandedDetector creates a zero-write LandedDetector and loads its cache.
func NewLandedDetector(stateDir string, now func() time.Time) *LandedDetector {
	if now == nil {
		now = time.Now
	}
	cachePath := ""
	if strings.TrimSpace(stateDir) != "" {
		cachePath = filepath.Join(stateDir, "landed-commits.json")
	}
	d := &LandedDetector{
		cachePath: cachePath,
		now:       now,
		cache:     make(map[string]LandedResult),
	}
	d.loadLocked()
	return d
}

func (d *LandedDetector) loadLocked() {
	if d.cachePath == "" {
		return
	}
	raw, err := os.ReadFile(d.cachePath)
	if err != nil {
		return
	}
	var entries []landedCacheEntry
	if json.Unmarshal(raw, &entries) != nil {
		return
	}
	for _, entry := range entries {
		if entry.Key == "" {
			continue
		}
		d.cache[entry.Key] = entry.Result
		d.order = append(d.order, entry.Key)
	}
}

func (d *LandedDetector) saveLocked() error {
	if d.cachePath == "" {
		return nil
	}
	entries := make([]landedCacheEntry, 0, len(d.order))
	for _, k := range d.order {
		if res, ok := d.cache[k]; ok {
			entries = append(entries, landedCacheEntry{Key: k, Result: res})
		}
	}
	encoded, err := json.MarshalIndent(entries, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(d.cachePath, append(encoded, '\n'))
}

// Check evaluates whether branch has landed on base in repoRoot without writing
// a single object into .git/objects.
func (d *LandedDetector) Check(ctx context.Context, repoRoot, branch, base string) (LandedResult, error) {
	if d == nil {
		return LandedResult{}, errors.New("landed detector is nil")
	}
	absRepo, err := filepath.Abs(strings.TrimSpace(repoRoot))
	if err != nil {
		return LandedResult{}, ErrNotGitRepo
	}
	absRepo = filepath.Clean(absRepo)
	gitDir, commonDir, err := resolveGitDirsReadOnly(absRepo)
	if err != nil {
		return LandedResult{}, err
	}

	branchName := strings.TrimSpace(branch)
	if branchName == "" {
		branchName, err = readHeadBranchDirect(gitDir)
		if err != nil {
			return LandedResult{}, err
		}
	}
	baseName := strings.TrimSpace(base)
	if baseName == "" {
		baseName = detectDefaultBaseRefDirect(gitDir, commonDir)
	}

	branchOID, err := resolveRefDirect(gitDir, commonDir, branchName)
	if err != nil {
		return LandedResult{}, fmt.Errorf("resolve branch %q: %w", branchName, err)
	}
	baseOID, err := resolveRefDirect(gitDir, commonDir, baseName)
	if err != nil {
		return LandedResult{}, fmt.Errorf("resolve base %q: %w", baseName, err)
	}

	cacheKey := fmt.Sprintf("%s|%s|%s", absRepo, baseOID, branchOID)
	d.mu.Lock()
	if cached, ok := d.cache[cacheKey]; ok {
		d.mu.Unlock()
		cached.Branch = branchName
		cached.Base = baseName
		cached.Cached = true
		return cached, nil
	}
	d.mu.Unlock()

	nowStr := d.now().UTC().Format(time.RFC3339)
	res := LandedResult{
		RepoRoot:  absRepo,
		Branch:    branchName,
		Base:      baseName,
		BranchOID: branchOID,
		BaseOID:   baseOID,
		CheckedAt: nowStr,
	}

	if branchOID == baseOID || isGitAncestorReadOnly(ctx, absRepo, branchOID, baseOID) {
		res.Landed = true
		res.Status = "merged"
		d.putCache(cacheKey, res)
		return res, nil
	}

	mergeBase, hasMergeBase := gitMergeBaseReadOnly(ctx, absRepo, baseOID, branchOID)
	if !hasMergeBase || mergeBase == "" {
		res.Landed = false
		res.Status = "unknown"
		d.putCache(cacheKey, res)
		return res, nil
	}

	status, conflicts := checkSquashLandedZeroWrite(ctx, absRepo, mergeBase, baseOID, branchOID)
	res.Status = status
	res.Landed = status == "squashed" || status == "merged"
	if len(conflicts) > 0 {
		sort.Strings(conflicts)
		res.ConflictFiles = conflicts
	}
	d.putCache(cacheKey, res)
	return res, nil
}

func (d *LandedDetector) putCache(key string, res LandedResult) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if _, exists := d.cache[key]; !exists {
		d.order = append(d.order, key)
	}
	d.cache[key] = res
	for len(d.order) > MaxLandedCacheEntries {
		evictKey := d.order[0]
		d.order = d.order[1:]
		delete(d.cache, evictKey)
	}
	_ = d.saveLocked()
}

// resolveGitDirsReadOnly parses .git (directory or worktree gitfile) and
// commondir purely by reading files on disk.
func resolveGitDirsReadOnly(repoRoot string) (gitDir, commonDir string, err error) {
	dotGit := filepath.Join(repoRoot, ".git")
	info, err := os.Lstat(dotGit)
	if err != nil {
		return "", "", ErrNotGitRepo
	}
	gitDir = dotGit
	if info.Mode().IsRegular() {
		raw, err := os.ReadFile(dotGit)
		if err != nil {
			return "", "", ErrNotGitRepo
		}
		line := strings.TrimSpace(string(raw))
		if !strings.HasPrefix(line, "gitdir:") {
			return "", "", ErrNotGitRepo
		}
		target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
		if !filepath.IsAbs(target) {
			target = filepath.Join(repoRoot, target)
		}
		gitDir = filepath.Clean(target)
	}
	commonDir = gitDir
	if rawCommon, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		c := strings.TrimSpace(string(rawCommon))
		if c != "" {
			if !filepath.IsAbs(c) {
				c = filepath.Join(gitDir, c)
			}
			commonDir = filepath.Clean(c)
		}
	}
	return gitDir, commonDir, nil
}

// readHeadBranchDirect reads .git/HEAD directly without spawning a subprocess.
func readHeadBranchDirect(gitDir string) (string, error) {
	raw, err := os.ReadFile(filepath.Join(gitDir, "HEAD"))
	if err != nil {
		return "", err
	}
	line := strings.TrimSpace(string(raw))
	if strings.HasPrefix(line, "ref:") {
		ref := strings.TrimSpace(strings.TrimPrefix(line, "ref:"))
		return strings.TrimPrefix(ref, "refs/heads/"), nil
	}
	if isHexOID(line) {
		return line, nil
	}
	return "", errors.New("unrecognized HEAD format")
}

func detectDefaultBaseRefDirect(gitDir, commonDir string) string {
	for _, candidate := range []string{"main", "master"} {
		if _, err := resolveRefDirect(gitDir, commonDir, candidate); err == nil {
			return candidate
		}
	}
	return "main"
}

// resolveRefDirect resolves a branch name, full ref, or commit OID directly
// via .git/HEAD, loose refs under refs/, and packed-refs with zero subprocesses.
func resolveRefDirect(gitDir, commonDir, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", errors.New("empty ref")
	}
	if isHexOID(ref) {
		return strings.ToLower(ref), nil
	}
	if ref == "HEAD" {
		raw, err := os.ReadFile(filepath.Join(gitDir, "HEAD"))
		if err != nil {
			return "", err
		}
		line := strings.TrimSpace(string(raw))
		if strings.HasPrefix(line, "ref:") {
			return resolveRefDirect(gitDir, commonDir, strings.TrimSpace(strings.TrimPrefix(line, "ref:")))
		}
		if isHexOID(line) {
			return strings.ToLower(line), nil
		}
		return "", errors.New("invalid HEAD")
	}

	candidates := []string{ref}
	if !strings.HasPrefix(ref, "refs/") {
		candidates = append(candidates, "refs/heads/"+ref, "refs/remotes/"+ref, "refs/tags/"+ref)
	}

	for _, cand := range candidates {
		for _, baseDir := range []string{gitDir, commonDir} {
			rel := filepath.FromSlash(cand)
			if !filepath.IsLocal(rel) {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(baseDir, rel))
			if err != nil {
				continue
			}
			val := strings.TrimSpace(string(raw))
			if strings.HasPrefix(val, "ref:") {
				return resolveRefDirect(gitDir, commonDir, strings.TrimSpace(strings.TrimPrefix(val, "ref:")))
			}
			if isHexOID(val) {
				return strings.ToLower(val), nil
			}
		}
	}

	// Fallback: parse packed-refs directly.
	packed := readPackedRefsDirect(commonDir)
	for _, cand := range candidates {
		if oid, ok := packed[cand]; ok && isHexOID(oid) {
			return strings.ToLower(oid), nil
		}
	}
	return "", fmt.Errorf("ref not found: %s", ref)
}

func readPackedRefsDirect(commonDir string) map[string]string {
	out := make(map[string]string)
	f, err := os.Open(filepath.Join(commonDir, "packed-refs"))
	if err != nil {
		return out
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "^") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 && isHexOID(fields[0]) {
			out[fields[1]] = fields[0]
		}
	}
	return out
}

func isHexOID(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

func isGitAncestorReadOnly(ctx context.Context, repoRoot, ancestorOID, descendantOID string) bool {
	cmd := exec.CommandContext(ctx, "git", "merge-base", "--is-ancestor", ancestorOID, descendantOID)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	return cmd.Run() == nil
}

func gitMergeBaseReadOnly(ctx context.Context, repoRoot, a, b string) (string, bool) {
	cmd := exec.CommandContext(ctx, "git", "merge-base", a, b)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	out, err := cmd.Output()
	if err != nil {
		return "", false
	}
	return strings.TrimSpace(string(out)), true
}

type diffTreeEntry struct {
	status string
	path   string
}

// checkSquashLandedZeroWrite inspects changed files between mergeBase and
// branchOID via git diff-tree + git merge-file -p --object-id, guaranteeing
// ZERO Git object writes into .git/objects.
func checkSquashLandedZeroWrite(
	ctx context.Context,
	repoRoot, mergeBase, baseOID, branchOID string,
) (status string, conflictFiles []string) {
	cmd := exec.CommandContext(ctx, "git", "diff-tree", "--no-commit-id", "-r", "--name-status", mergeBase, branchOID)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	out, err := cmd.Output()
	if err != nil {
		return "unknown", nil
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	var entries []diffTreeEntry
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 2 {
			continue
		}
		entries = append(entries, diffTreeEntry{status: parts[0], path: parts[len(parts)-1]})
		if len(entries) >= MaxLandedFilesInspected {
			break
		}
	}
	if len(entries) == 0 {
		return "squashed", nil
	}

	allLanded := true
	for _, entry := range entries {
		ancBlob := gitBlobOIDReadOnly(ctx, repoRoot, mergeBase, entry.path)
		branchBlob := gitBlobOIDReadOnly(ctx, repoRoot, branchOID, entry.path)
		baseBlob := gitBlobOIDReadOnly(ctx, repoRoot, baseOID, entry.path)

		// Deletion on branch: landed if also absent on base.
		if branchBlob == "" {
			if baseBlob != "" {
				allLanded = false
				if baseBlob != ancBlob {
					conflictFiles = append(conflictFiles, entry.path)
				}
			}
			continue
		}

		// Exact blob match between branch and base means the change landed.
		if branchBlob == baseBlob {
			continue
		}

		// Addition on branch not present on base.
		if baseBlob == "" {
			allLanded = false
			continue
		}

		// Added on both sides with different content.
		if ancBlob == "" {
			allLanded = false
			conflictFiles = append(conflictFiles, entry.path)
			continue
		}

		// 3-way read-only merge check via git merge-file -p --object-id (writes ZERO objects!).
		mergeCmd := exec.CommandContext(ctx, "git", "merge-file", "-p", "--object-id", baseBlob, ancBlob, branchBlob)
		process.Prepare(mergeCmd)
		mergeCmd.Dir = repoRoot
		mergedBytes, mergeErr := mergeCmd.Output()
		if mergeErr != nil {
			var exitErr *exec.ExitError
			if errors.As(mergeErr, &exitErr) && exitErr.ExitCode() > 0 {
				allLanded = false
				conflictFiles = append(conflictFiles, entry.path)
				continue
			}
			return "unknown", conflictFiles
		}

		// If merging branch onto base produces the exact same content as base already has,
		// then branch's change for this file has already landed in base.
		baseBytes, catErr := gitCatBlobReadOnly(ctx, repoRoot, baseBlob)
		if catErr != nil || !bytes.Equal(mergedBytes, baseBytes) {
			allLanded = false
		}
	}

	if len(conflictFiles) > 0 {
		return "diverged", conflictFiles
	}
	if allLanded {
		return "squashed", nil
	}
	return "not_landed", nil
}

func gitBlobOIDReadOnly(ctx context.Context, repoRoot, commitOID, path string) string {
	cmd := exec.CommandContext(ctx, "git", "rev-parse", "--verify", "--quiet", commitOID+":"+path)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func gitCatBlobReadOnly(ctx context.Context, repoRoot, blobOID string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", "cat-file", "blob", blobOID)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	return cmd.Output()
}
