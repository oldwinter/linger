package ux

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// MaxCheckpointFileBytes skips files larger than 8 MiB when capturing shadow snapshots.
	MaxCheckpointFileBytes = 8 << 20
	// MaxCheckpointUntrackedFiles skips untracked file capture when untracked count > 20,000.
	MaxCheckpointUntrackedFiles = 20000
	// MaxCheckpointsPerRepo caps stored checkpoint metadata records per repository.
	MaxCheckpointsPerRepo = 256

	// Highest-precedence shadow attributes neutralize repo .gitattributes filters
	// and EOL rules so checkpoints capture and restore exact raw bytes.
	shadowGitAttributes = "* -text -eol -ident -filter -diff -working-tree-encoding\n"
)

var (
	// ErrCheckpointNotFound indicates no shadow checkpoint exists for the target ID/message.
	ErrCheckpointNotFound = errors.New("checkpoint not found")
	// ErrNotGitRepo indicates the target directory is not a valid Git working tree.
	ErrNotGitRepo = errors.New("directory is not a git repository")
	// ErrUnsafeCheckpointPath indicates a rewind path would traverse a symlink or escape the repository root.
	ErrUnsafeCheckpointPath = errors.New("refusing to touch path outside repository root")
)

// CheckpointPoint records one shadow Git snapshot bound to a terminal message.
type CheckpointPoint struct {
	ID                  string   `json:"id"`
	Address             string   `json:"address"`
	MessageID           string   `json:"message_id"`
	Label               string   `json:"label,omitempty"`
	CommitOID           string   `json:"commit_oid"`
	TreeOID             string   `json:"tree_oid"`
	RepoRoot            string   `json:"repo_root"`
	CreatedAt           string   `json:"created_at"`
	SkippedLargeFiles   int      `json:"skipped_large_files,omitempty"`
	SkippedUntracked    bool     `json:"skipped_untracked,omitempty"`
	CapturedFileCount   int      `json:"captured_file_count"`
	IsUndoBeforeRewind  bool     `json:"is_undo_before_rewind,omitempty"`
	CapturedSamplePaths []string `json:"-"`
}

// CheckpointDiffSummary summarizes files and line deltas between the current
// working tree and a target checkpoint.
type CheckpointDiffSummary struct {
	CheckpointID  string   `json:"checkpoint_id"`
	MessageID     string   `json:"message_id"`
	AffectedFiles int      `json:"affected_files"`
	LinesAdded    int      `json:"lines_added"`
	LinesRemoved  int      `json:"lines_removed"`
	Files         []string `json:"files"`
}

// ShadowCheckpointStore maintains zero-intrusion shadow Git repositories under
// $XDG_STATE_HOME/linger/herdr-core/checkpoints/<repo-hash>/ using
// objects/info/alternates pointing at the main repository's .git/objects.
// It NEVER writes to the main repository's .git/index, .git/HEAD, or refs.
type ShadowCheckpointStore struct {
	mu                sync.Mutex
	stateDir          string
	now               func() time.Time
	maxUntrackedFiles int
}

// NewShadowCheckpointStore creates a zero-intrusion ShadowCheckpointStore.
func NewShadowCheckpointStore(stateDir string, now func() time.Time) *ShadowCheckpointStore {
	if now == nil {
		now = time.Now
	}
	return &ShadowCheckpointStore{
		stateDir: stateDir,
		now:      now,
	}
}

func (s *ShadowCheckpointStore) maxUntrackedLimit() int {
	if s != nil && s.maxUntrackedFiles > 0 {
		return s.maxUntrackedFiles
	}
	return MaxCheckpointUntrackedFiles
}

func (s *ShadowCheckpointStore) shadowDirForRepo(repoRoot string) (string, string, error) {
	if strings.TrimSpace(repoRoot) == "" {
		return "", "", ErrNotGitRepo
	}
	absRepo, err := filepath.Abs(strings.TrimSpace(repoRoot))
	if err != nil {
		return "", "", ErrNotGitRepo
	}
	absRepo = filepath.Clean(absRepo)
	gitObjectsDir, err := resolveMainGitObjectsDir(absRepo)
	if err != nil {
		return "", "", err
	}
	sum := sha256.Sum256([]byte(absRepo))
	repoHash := hex.EncodeToString(sum[:16])
	shadowDir := filepath.Join(s.stateDir, "checkpoints", repoHash)
	if err := ensureShadowRepo(shadowDir, gitObjectsDir); err != nil {
		return "", "", err
	}
	return shadowDir, absRepo, nil
}

func resolveMainGitObjectsDir(repoRoot string) (string, error) {
	dotGit := filepath.Join(repoRoot, ".git")
	info, err := os.Lstat(dotGit)
	if err != nil {
		return "", ErrNotGitRepo
	}
	gitDir := dotGit
	if info.Mode().IsRegular() {
		raw, err := os.ReadFile(dotGit)
		if err != nil {
			return "", ErrNotGitRepo
		}
		line := strings.TrimSpace(string(raw))
		if !strings.HasPrefix(line, "gitdir:") {
			return "", ErrNotGitRepo
		}
		target := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
		if !filepath.IsAbs(target) {
			target = filepath.Join(repoRoot, target)
		}
		gitDir = filepath.Clean(target)
	}
	// Worktree gitdirs have commondir pointing to the shared .git/objects.
	if commonRaw, err := os.ReadFile(filepath.Join(gitDir, "commondir")); err == nil {
		common := strings.TrimSpace(string(commonRaw))
		if common != "" {
			if !filepath.IsAbs(common) {
				common = filepath.Join(gitDir, common)
			}
			objDir := filepath.Join(filepath.Clean(common), "objects")
			if st, statErr := os.Stat(objDir); statErr == nil && st.IsDir() {
				return objDir, nil
			}
		}
	}
	objDir := filepath.Join(gitDir, "objects")
	st, err := os.Stat(objDir)
	if err != nil || !st.IsDir() {
		return "", ErrNotGitRepo
	}
	return objDir, nil
}

func stripAllGitEnv(base []string) []string {
	filtered := make([]string, 0, len(base))
	for _, kv := range base {
		key, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(strings.ToUpper(key), "GIT_") {
			continue
		}
		filtered = append(filtered, kv)
	}
	return filtered
}

func shadowGitBaseArgs() []string {
	return []string{
		"--no-pager",
		"--no-optional-locks",
		"-c", "core.autocrlf=false",
		"-c", "core.eol=lf",
		"-c", "core.safecrlf=false",
		"-c", "core.symlinks=false",
		"-c", "core.attributesfile=",
		"-c", "core.fsmonitor=false",
		"-c", "core.hooksPath=" + os.DevNull,
		"-c", "protocol.ext.allow=never",
		"-c", "init.templateDir=",
	}
}

func ensureShadowRepo(shadowDir, mainObjectsDir string) error {
	headPath := filepath.Join(shadowDir, "HEAD")
	if _, err := os.Stat(headPath); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(shadowDir, 0700); err != nil {
			return err
		}
		gitArgs := append(shadowGitBaseArgs(), "init", "--bare", shadowDir)
		cmd := exec.Command("git", gitArgs...)
		process.Prepare(cmd)
		cmd.Env = append(stripAllGitEnv(os.Environ()),
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_CONFIG_GLOBAL="+os.DevNull,
			"GIT_ATTR_NOSYSTEM=1",
			"GIT_TERMINAL_PROMPT=0",
			"GIT_ASKPASS=",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("init shadow repo: %w: %s", err, strings.TrimSpace(string(out)))
		}
	}
	altPath := filepath.Join(shadowDir, "objects", "info", "alternates")
	want := mainObjectsDir + "\n"
	existing, err := os.ReadFile(altPath)
	if err != nil || string(existing) != want {
		if err := transcript.WriteFileAtomic(altPath, []byte(want)); err != nil {
			return err
		}
	}
	attrPath := filepath.Join(shadowDir, "info", "attributes")
	existingAttr, err := os.ReadFile(attrPath)
	if err != nil || string(existingAttr) != shadowGitAttributes {
		if err := transcript.WriteFileAtomic(attrPath, []byte(shadowGitAttributes)); err != nil {
			return err
		}
	}
	return nil
}

func (s *ShadowCheckpointStore) shadowGitEnv(shadowDir, repoRoot string) []string {
	indexPath := filepath.Join(shadowDir, "shadow.index")
	filtered := stripAllGitEnv(os.Environ())
	return append(filtered,
		"GIT_DIR="+shadowDir,
		"GIT_WORK_TREE="+repoRoot,
		"GIT_INDEX_FILE="+indexPath,
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_ATTR_NOSYSTEM=1",
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"GIT_AUTHOR_NAME=Linger Shadow Checkpoint",
		"GIT_AUTHOR_EMAIL=shadow@linger.local",
		"GIT_COMMITTER_NAME=Linger Shadow Checkpoint",
		"GIT_COMMITTER_EMAIL=shadow@linger.local",
	)
}

func (s *ShadowCheckpointStore) runShadowGit(ctx context.Context, shadowDir, repoRoot string, args ...string) ([]byte, error) {
	// Disable line-ending conversion, external attributes, symlink
	// materialization, and hooks/fsmonitor/ext-protocol so capture and rewind
	// preserve exact raw file bytes safely.
	base := shadowGitBaseArgs()
	gitArgs := make([]string, 0, len(base)+len(args))
	gitArgs = append(gitArgs, base...)
	gitArgs = append(gitArgs, args...)
	cmd := exec.CommandContext(ctx, "git", gitArgs...)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	cmd.Env = s.shadowGitEnv(shadowDir, repoRoot)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("shadow git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

// CreateCheckpoint captures the working tree into the isolated shadow Git repo
// without writing anything to the main repo's .git/index, .git/HEAD, or refs.
func (s *ShadowCheckpointStore) CreateCheckpoint(
	ctx context.Context,
	repoRoot, address, messageID, label string,
	isUndoBefore bool,
) (CheckpointPoint, error) {
	if s == nil {
		return CheckpointPoint{}, errors.New("checkpoint store is nil")
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	shadowDir, absRepo, err := s.shadowDirForRepo(repoRoot)
	if err != nil {
		return CheckpointPoint{}, err
	}

	return s.createLocked(ctx, shadowDir, absRepo, address, messageID, label, isUndoBefore)
}
func (s *ShadowCheckpointStore) createLocked(ctx context.Context, shadowDir, absRepo, address, messageID, label string, isUndoBefore bool) (CheckpointPoint, error) {
	// Reset shadow index cleanly so each checkpoint is an exact snapshot.
	shadowIndex := filepath.Join(shadowDir, "shadow.index")
	_ = os.Remove(shadowIndex)

	paths, skippedLarge, skippedUntracked, err := collectCheckpointPaths(ctx, absRepo, s.maxUntrackedLimit())
	if err != nil {
		return CheckpointPoint{}, err
	}

	// Stage files in bounded batches into the shadow index ONLY.
	const batchSize = 200
	for i := 0; i < len(paths); i += batchSize {
		end := min(i+batchSize, len(paths))
		args := append([]string{"add", "-f", "--"}, paths[i:end]...)
		if _, err := s.runShadowGit(ctx, shadowDir, absRepo, args...); err != nil {
			return CheckpointPoint{}, err
		}
	}

	treeOut, err := s.runShadowGit(ctx, shadowDir, absRepo, "write-tree")
	if err != nil {
		return CheckpointPoint{}, err
	}
	treeOID := strings.TrimSpace(string(treeOut))

	msg := strings.TrimSpace(label)
	if msg == "" {
		msg = "checkpoint " + messageID
	}
	commitOut, err := s.runShadowGit(ctx, shadowDir, absRepo, "commit-tree", treeOID, "-m", msg)
	if err != nil {
		return CheckpointPoint{}, err
	}
	commitOID := strings.TrimSpace(string(commitOut))

	now := s.now().UTC()
	idSum := sha256.Sum256([]byte(fmt.Sprintf("%s|%s|%s|%d", address, messageID, commitOID, now.UnixNano())))
	point := CheckpointPoint{
		ID:                 "cp-" + hex.EncodeToString(idSum[:8]),
		Address:            strings.TrimSpace(address),
		MessageID:          strings.TrimSpace(messageID),
		Label:              msg,
		CommitOID:          commitOID,
		TreeOID:            treeOID,
		RepoRoot:           absRepo,
		CreatedAt:          now.Format(time.RFC3339),
		SkippedLargeFiles:  skippedLarge,
		SkippedUntracked:   skippedUntracked,
		CapturedFileCount:  len(paths),
		IsUndoBeforeRewind: isUndoBefore,
	}

	points := s.loadPointsLocked(shadowDir)
	points = append(points, point)
	if len(points) > MaxCheckpointsPerRepo {
		points = points[len(points)-MaxCheckpointsPerRepo:]
	}
	if err := s.savePointsLocked(shadowDir, points); err != nil {
		return CheckpointPoint{}, err
	}
	return point, nil
}

// ListPoints returns recorded checkpoints for address within repoRoot.
func (s *ShadowCheckpointStore) ListPoints(repoRoot, address string) ([]CheckpointPoint, error) {
	if s == nil {
		return []CheckpointPoint{}, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	shadowDir, _, err := s.shadowDirForRepo(repoRoot)
	if err != nil {
		return []CheckpointPoint{}, nil
	}
	all := s.loadPointsLocked(shadowDir)
	addr := strings.TrimSpace(address)
	out := make([]CheckpointPoint, 0, len(all))
	for _, p := range all {
		if addr == "" || p.Address == addr {
			out = append(out, p)
		}
	}
	return out, nil
}

// PreviewDiff computes affected file count and +/- line stats between the
// current working tree and the checkpoint matching messageID (or checkpoint ID).
func (s *ShadowCheckpointStore) PreviewDiff(ctx context.Context, repoRoot, address, messageID string) (CheckpointDiffSummary, error) {
	if s == nil {
		return CheckpointDiffSummary{}, ErrCheckpointNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	shadowDir, absRepo, err := s.shadowDirForRepo(repoRoot)
	if err != nil {
		return CheckpointDiffSummary{}, err
	}
	target, ok := findPoint(s.loadPointsLocked(shadowDir), address, messageID)
	if !ok {
		return CheckpointDiffSummary{}, ErrCheckpointNotFound
	}

	// Build a temporary snapshot tree of the current working tree inside the shadow repo.
	currentTree, err := s.snapshotCurrentTreeLocked(ctx, shadowDir, absRepo)
	if err != nil {
		return CheckpointDiffSummary{}, err
	}
	out, err := s.runShadowGit(ctx, shadowDir, absRepo, "diff-tree", "-r", "--numstat", "-z", currentTree, target.TreeOID)
	if err != nil {
		return CheckpointDiffSummary{}, err
	}
	summary := parseNumstatDiff(string(out), target.ID, target.MessageID)
	return summary, nil
}

// RestoreToMessage ALWAYS creates a mandatory "before" undo checkpoint prior to
// restoring code files from the target shadow checkpoint.
func (s *ShadowCheckpointStore) RestoreToMessage(
	ctx context.Context,
	repoRoot, address, messageID string,
) (target CheckpointPoint, undoPoint CheckpointPoint, diff CheckpointDiffSummary, err error) {
	if s == nil {
		return CheckpointPoint{}, CheckpointPoint{}, CheckpointDiffSummary{}, ErrCheckpointNotFound
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	shadowDir, absRepo, err := s.shadowDirForRepo(repoRoot)
	if err != nil {
		return CheckpointPoint{}, undoPoint, CheckpointDiffSummary{}, err
	}
	target, ok := findPoint(s.loadPointsLocked(shadowDir), address, messageID)
	if !ok {
		return CheckpointPoint{}, undoPoint, CheckpointDiffSummary{}, ErrCheckpointNotFound
	}

	canonicalRepo, err := filepath.EvalSymlinks(absRepo)
	if err != nil {
		return CheckpointPoint{}, undoPoint, CheckpointDiffSummary{}, fmt.Errorf("resolve repository root: %w", err)
	}
	canonicalRepo = filepath.Clean(canonicalRepo)

	targetListOut, err := s.runShadowGit(ctx, shadowDir, absRepo, "ls-tree", "-r", "--name-only", "-z", target.TreeOID)
	if err != nil {
		return CheckpointPoint{}, undoPoint, CheckpointDiffSummary{}, err
	}
	targetPaths := splitNullPaths(string(targetListOut))
	for _, rel := range targetPaths {
		if _, err := resolveContainedRepoPath(canonicalRepo, rel); err != nil {
			return CheckpointPoint{}, undoPoint, CheckpointDiffSummary{}, err
		}
	}

	// Resolve the target before appending the undo point, which can evict it at capacity.
	undoPoint, err = s.createLocked(ctx, shadowDir, absRepo, address, "before-"+messageID, "before-rewind", true)
	if err != nil {
		return CheckpointPoint{}, CheckpointPoint{}, CheckpointDiffSummary{}, err
	}
	diffOut, err := s.runShadowGit(ctx, shadowDir, absRepo, "diff-tree", "-r", "--numstat", "-z", undoPoint.TreeOID, target.TreeOID)
	if err != nil {
		return CheckpointPoint{}, undoPoint, CheckpointDiffSummary{}, err
	}
	diff = parseNumstatDiff(string(diffOut), target.ID, target.MessageID)

	// Find files present in undoPoint.TreeOID that were NOT in target.TreeOID so we remove newly added files cleanly.
	delOut, err := s.runShadowGit(ctx, shadowDir, absRepo, "diff-tree", "-r", "--name-only", "-z", "--diff-filter=D", undoPoint.TreeOID, target.TreeOID)
	if err != nil {
		return CheckpointPoint{}, undoPoint, diff, err
	}
	deletePaths := splitNullPaths(string(delOut))
	safeDeleteFull := make([]string, 0, len(deletePaths))
	for _, rel := range deletePaths {
		safeFull, err := resolveContainedRepoPath(canonicalRepo, rel)
		if err != nil {
			return CheckpointPoint{}, undoPoint, diff, err
		}
		safeDeleteFull = append(safeDeleteFull, safeFull)
	}
	// Re-validate every target tree path right before mutating the working tree.
	for _, rel := range targetPaths {
		if _, err := resolveContainedRepoPath(canonicalRepo, rel); err != nil {
			return CheckpointPoint{}, undoPoint, diff, err
		}
	}

	for _, safeFull := range safeDeleteFull {
		if err := os.Remove(safeFull); err != nil && !errors.Is(err, os.ErrNotExist) {
			return CheckpointPoint{}, undoPoint, diff, err
		}
	}

	// Restore target tree files using the SHADOW index only — zero writes to main .git/index!
	if _, err := s.runShadowGit(ctx, shadowDir, absRepo, "read-tree", target.TreeOID); err != nil {
		return CheckpointPoint{}, undoPoint, diff, err
	}
	if _, err := s.runShadowGit(ctx, shadowDir, absRepo, "checkout-index", "-a", "-f"); err != nil {
		return CheckpointPoint{}, undoPoint, diff, err
	}
	return target, undoPoint, diff, nil
}

func splitNullPaths(raw string) []string {
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, "\x00")
	out := make([]string, 0, len(parts))
	for _, rel := range parts {
		if rel != "" {
			out = append(out, rel)
		}
	}
	return out
}

func resolveContainedRepoPath(canonicalRepo, relSlash string) (string, error) {
	if relSlash == "" || strings.HasPrefix(relSlash, "/") {
		return "", fmt.Errorf("%w: %s", ErrUnsafeCheckpointPath, relSlash)
	}
	normalized := path.Clean(relSlash)
	if normalized == "" ||
		normalized == "." ||
		normalized == ".." ||
		strings.HasPrefix(normalized, "../") ||
		strings.HasPrefix(normalized, "/") ||
		!filepath.IsLocal(filepath.FromSlash(relSlash)) ||
		!filepath.IsLocal(filepath.FromSlash(normalized)) {
		return "", fmt.Errorf("%w: %s", ErrUnsafeCheckpointPath, relSlash)
	}

	parts := strings.Split(relSlash, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." || strings.EqualFold(part, ".git") {
			return "", fmt.Errorf("%w: %s", ErrUnsafeCheckpointPath, relSlash)
		}
	}

	cur := canonicalRepo
	deepestExisting := canonicalRepo
	for i, part := range parts {
		cur = filepath.Join(cur, part)
		info, err := os.Lstat(cur)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				break
			}
			return "", fmt.Errorf("inspect checkpoint path %s: %w", relSlash, err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("%w: symlink component %q in %s", ErrUnsafeCheckpointPath, part, relSlash)
		}
		deepestExisting = cur
		if i < len(parts)-1 && !info.IsDir() {
			break
		}
	}

	fullPath := filepath.Join(canonicalRepo, filepath.FromSlash(relSlash))
	finalRel, err := filepath.Rel(canonicalRepo, fullPath)
	if err != nil ||
		finalRel == "." ||
		finalRel == ".." ||
		strings.HasPrefix(finalRel, ".."+string(filepath.Separator)) ||
		filepath.IsAbs(finalRel) {
		return "", fmt.Errorf("%w: %s", ErrUnsafeCheckpointPath, relSlash)
	}

	resolvedAncestor, err := filepath.EvalSymlinks(deepestExisting)
	if err != nil {
		return "", fmt.Errorf("resolve checkpoint ancestor %s: %w", relSlash, err)
	}
	resolvedAncestor = filepath.Clean(resolvedAncestor)
	if resolvedAncestor != canonicalRepo {
		ancRel, err := filepath.Rel(canonicalRepo, resolvedAncestor)
		if err != nil ||
			ancRel == ".." ||
			strings.HasPrefix(ancRel, ".."+string(filepath.Separator)) ||
			filepath.IsAbs(ancRel) {
			return "", fmt.Errorf("%w: %s", ErrUnsafeCheckpointPath, relSlash)
		}
	}
	return fullPath, nil
}

func (s *ShadowCheckpointStore) snapshotCurrentTreeLocked(ctx context.Context, shadowDir, absRepo string) (string, error) {
	shadowIndex := filepath.Join(shadowDir, "shadow.index")
	_ = os.Remove(shadowIndex)
	paths, _, _, err := collectCheckpointPaths(ctx, absRepo, s.maxUntrackedLimit())
	if err != nil {
		return "", err
	}
	const batchSize = 200
	for i := 0; i < len(paths); i += batchSize {
		end := min(i+batchSize, len(paths))
		args := append([]string{"add", "-f", "--"}, paths[i:end]...)
		if _, err := s.runShadowGit(ctx, shadowDir, absRepo, args...); err != nil {
			return "", err
		}
	}
	out, err := s.runShadowGit(ctx, shadowDir, absRepo, "write-tree")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil
}

func collectCheckpointPaths(ctx context.Context, absRepo string, maxUntracked int) (paths []string, skippedLarge int, skippedUntracked bool, err error) {
	trackedSet, err := readTrackedFilesReadOnly(ctx, absRepo)
	if err != nil {
		return nil, 0, false, err
	}
	untrackedCount := 0
	type fileEntry struct {
		relPath string
		tracked bool
	}
	var toStage []fileEntry

	var walkDir func(dirPath, relPrefix string)
	walkDir = func(dirPath, relPrefix string) {
		entries, err := os.ReadDir(dirPath)
		if err != nil {
			return
		}
		for _, d := range entries {
			name := d.Name()
			if name == ".git" {
				continue
			}
			if d.Type()&os.ModeSymlink != 0 {
				continue
			}
			relSlash := name
			if relPrefix != "" {
				relSlash = relPrefix + "/" + name
			}
			fullPath := filepath.Join(dirPath, name)
			if d.IsDir() {
				walkDir(fullPath, relSlash)
				continue
			}
			_, isTracked := trackedSet[relSlash]
			if !isTracked {
				untrackedCount++
				if untrackedCount > maxUntracked {
					skippedUntracked = true
					continue
				}
			}
			info, infoErr := d.Info()
			if infoErr != nil || !info.Mode().IsRegular() {
				continue
			}
			if info.Size() > MaxCheckpointFileBytes {
				skippedLarge++
				continue
			}
			toStage = append(toStage, fileEntry{relPath: relSlash, tracked: isTracked})
		}
	}
	walkDir(absRepo, "")

	paths = make([]string, 0, len(toStage))
	for _, f := range toStage {
		if skippedUntracked && !f.tracked {
			continue
		}
		paths = append(paths, f.relPath)
	}
	sort.Strings(paths)
	return paths, skippedLarge, skippedUntracked, nil
}

func (s *ShadowCheckpointStore) loadPointsLocked(shadowDir string) []CheckpointPoint {
	raw, err := os.ReadFile(filepath.Join(shadowDir, "points.json"))
	if err != nil {
		return nil
	}
	var points []CheckpointPoint
	if json.Unmarshal(raw, &points) != nil {
		return nil
	}
	return points
}

func (s *ShadowCheckpointStore) savePointsLocked(shadowDir string, points []CheckpointPoint) error {
	encoded, err := json.MarshalIndent(points, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(filepath.Join(shadowDir, "points.json"), append(encoded, '\n'))
}

func findPoint(points []CheckpointPoint, address, messageOrID string) (CheckpointPoint, bool) {
	addr := strings.TrimSpace(address)
	key := strings.TrimSpace(messageOrID)
	for i := len(points) - 1; i >= 0; i-- {
		p := points[i]
		if addr != "" && p.Address != addr {
			continue
		}
		if p.MessageID == key || p.ID == key {
			return p, true
		}
	}
	return CheckpointPoint{}, false
}

func readTrackedFilesReadOnly(ctx context.Context, repoRoot string) (map[string]struct{}, error) {
	env := append(stripAllGitEnv(os.Environ()),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
	)
	gitArgs, err := readonlygit.IndexOnlyArgs(nil, "ls-files", "-z")
	if err != nil {
		return nil, fmt.Errorf("build tracked files git args: %w", err)
	}
	cmd := exec.CommandContext(ctx, "git", gitArgs...)
	process.Prepare(cmd)
	cmd.Dir = repoRoot
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("read tracked files: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	out := make(map[string]struct{})
	for _, entry := range bytes.Split(stdout.Bytes(), []byte{0}) {
		if len(entry) > 0 {
			out[string(entry)] = struct{}{}
		}
	}
	return out, nil
}

func parseNumstatDiff(raw, checkpointID, messageID string) CheckpointDiffSummary {
	summary := CheckpointDiffSummary{
		CheckpointID: checkpointID,
		MessageID:    messageID,
		Files:        []string{},
	}
	for _, line := range strings.Split(raw, "\x00") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		parts := strings.SplitN(line, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		if add, err := strconv.Atoi(parts[0]); err == nil {
			summary.LinesAdded += add
		}
		if del, err := strconv.Atoi(parts[1]); err == nil {
			summary.LinesRemoved += del
		}
		summary.Files = append(summary.Files, parts[2])
	}
	summary.AffectedFiles = len(summary.Files)
	return summary
}
