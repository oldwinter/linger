package worktree

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	defaultGitTimeout = 10 * time.Second
	defaultPRTimeout  = 3 * time.Second
	defaultWaitDelay  = 2 * time.Second
	maxGitStdoutBytes = 1024 * 1024
)

var hardenedGitPrefixArgs = []string{
	"--no-pager",
	"--literal-pathspecs",
	"-c", "core.quotepath=false",
	"-c", "core.fsmonitor=false",
	"-c", "core.hooksPath=" + os.DevNull,
	"-c", "protocol.ext.allow=never",
	"-c", "status.relativePaths=true",
	"-c", "diff.external=",
	"-c", "diff.mnemonicPrefix=false",
	"-c", "diff.noprefix=false",
}

var branchAheadBehindPattern = regexp.MustCompile(`\+(\d+)\s+-(\d+)`)

var strippedGitEnvKeys = map[string]struct{}{
	"GIT_DIR":         {},
	"GIT_WORK_TREE":   {},
	"GIT_COMMON_DIR":  {},
	"GIT_INDEX_FILE":  {},
	"GIT_SSH_COMMAND": {},
}

func hardenedGitEnv() []string {
	raw := os.Environ()
	env := make([]string, 0, len(raw)+2)
	for _, entry := range raw {
		key, _, _ := strings.Cut(entry, "=")
		if _, strip := strippedGitEnvKeys[strings.ToUpper(key)]; strip {
			continue
		}
		env = append(env, entry)
	}
	env = append(env, "GIT_TERMINAL_PROMPT=0", "GIT_LITERAL_PATHSPECS=1")
	return env
}

func runGit(ctx context.Context, cwd string, args ...string) (string, string, error) {
	runCtx, cancel := withDefaultTimeout(ctx, defaultGitTimeout)
	defer cancel()

	fullArgs := make([]string, 0, len(hardenedGitPrefixArgs)+len(args))
	fullArgs = append(fullArgs, hardenedGitPrefixArgs...)
	fullArgs = append(fullArgs, args...)

	cmd := exec.CommandContext(runCtx, "git", fullArgs...)
	process.HideWindow(cmd)
	hideSubprocessWindow(cmd)
	cmd.Dir = cwd
	cmd.Env = hardenedGitEnv()
	cmd.WaitDelay = defaultWaitDelay

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &limitedBuffer{buf: &stdout, limit: maxGitStdoutBytes}
	cmd.Stderr = &limitedBuffer{buf: &stderr, limit: 64 * 1024}

	err := cmd.Run()
	return stdout.String(), strings.TrimSpace(stderr.String()), err
}

func runGitDiffBounded(ctx context.Context, cwd string, maxCaptureBytes int, args ...string) (string, bool, error) {
	runCtx, cancel := withDefaultTimeout(ctx, defaultGitTimeout)
	defer cancel()

	fullArgs := make([]string, 0, len(hardenedGitPrefixArgs)+len(args))
	fullArgs = append(fullArgs, hardenedGitPrefixArgs...)
	fullArgs = append(fullArgs, args...)

	cmd := exec.CommandContext(runCtx, "git", fullArgs...)
	process.HideWindow(cmd)
	hideSubprocessWindow(cmd)
	cmd.Dir = cwd
	cmd.Env = hardenedGitEnv()
	cmd.WaitDelay = defaultWaitDelay

	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return "", false, err
	}
	if err := cmd.Start(); err != nil {
		return "", false, err
	}

	var buf bytes.Buffer
	capped := false
	chunk := make([]byte, 16*1024)
	for {
		n, readErr := stdoutPipe.Read(chunk)
		if n > 0 {
			remaining := maxCaptureBytes - buf.Len()
			if n <= remaining {
				buf.Write(chunk[:n])
			} else {
				if remaining > 0 {
					buf.Write(chunk[:remaining])
				}
				capped = true
				_ = stdoutPipe.Close()
				if cmd.Process != nil {
					_ = cmd.Process.Kill()
				}
				break
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			_ = stdoutPipe.Close()
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			_ = cmd.Wait()
			return "", false, readErr
		}
	}

	waitErr := cmd.Wait()
	if capped {
		return buf.String(), true, nil
	}
	if waitErr != nil {
		return "", false, waitErr
	}
	return buf.String(), false, nil
}

type limitedBuffer struct {
	buf   *bytes.Buffer
	limit int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	remaining := l.limit - l.buf.Len()
	if remaining > 0 {
		if len(p) <= remaining {
			l.buf.Write(p)
		} else {
			l.buf.Write(p[:remaining])
		}
	}
	return len(p), nil
}

func withDefaultTimeout(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	if _, hasDeadline := ctx.Deadline(); hasDeadline {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, d)
}

func resolveGitTopLevel(ctx context.Context, dirReal string) (string, error) {
	stdout, stderr, err := runGit(ctx, dirReal, "rev-parse", "--show-toplevel")
	if err != nil {
		return "", newError(CodeNotGitRepo, ErrNotGitRepo, "directory is not inside a git repository: %s", stderr)
	}
	top := strings.TrimSpace(stdout)
	if top == "" {
		return "", newError(CodeNotGitRepo, ErrNotGitRepo, "unable to resolve git repository root")
	}
	if resolved, evalErr := filepath.EvalSymlinks(filepath.FromSlash(top)); evalErr == nil {
		return filepath.Clean(resolved), nil
	}
	return filepath.Clean(filepath.FromSlash(top)), nil
}

func tryGitStatus(ctx context.Context, rootReal string) (string, bool) {
	stdout, _, err := runGit(ctx, rootReal, "status", "--porcelain=v2", "--branch", "--", ".")
	if err != nil {
		return "", false
	}
	return stdout, true
}

type porcelainWorktree struct {
	Path       string
	HeadSHA    string
	Branch     string
	Bare       bool
	Detached   bool
	IsMain     bool
	Prunable   bool
	LockedText string
}

func listGitWorktrees(ctx context.Context, repoReal string) ([]porcelainWorktree, error) {
	stdout, stderr, err := runGit(ctx, repoReal, "worktree", "list", "--porcelain")
	if err != nil {
		return nil, newError(CodeGitFailed, ErrGitFailed, "git worktree list failed: %s", stderr)
	}
	return parseWorktreeListPorcelain(stdout), nil
}

func parseWorktreeListPorcelain(stdout string) []porcelainWorktree {
	var entries []porcelainWorktree
	var current *porcelainWorktree

	flush := func() {
		if current == nil || current.Path == "" {
			return
		}
		if len(entries) == 0 {
			current.IsMain = true
		}
		entries = append(entries, *current)
		current = nil
	}

	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimSuffix(rawLine, "\r")
		if strings.TrimSpace(line) == "" {
			flush()
			continue
		}
		switch {
		case strings.HasPrefix(line, "worktree "):
			flush()
			wtPath := strings.TrimSpace(line[len("worktree "):])
			wtPath = tryEvalPath(filepath.FromSlash(wtPath))
			current = &porcelainWorktree{Path: wtPath}
		case current == nil:
			continue
		case strings.HasPrefix(line, "HEAD "):
			current.HeadSHA = strings.TrimSpace(line[len("HEAD "):])
		case strings.HasPrefix(line, "branch "):
			ref := strings.TrimSpace(line[len("branch "):])
			current.Branch = strings.TrimPrefix(ref, "refs/heads/")
		case line == "bare":
			current.Bare = true
		case line == "detached":
			current.Detached = true
		case strings.HasPrefix(line, "prunable"):
			current.Prunable = true
		case strings.HasPrefix(line, "locked"):
			current.LockedText = strings.TrimSpace(strings.TrimPrefix(line, "locked"))
		}
	}
	flush()
	return entries
}

type parsedGitStatus struct {
	Branch  string
	HeadSHA string
	Ahead   int
	Behind  int
	Files   []FileChange
}

func normalizeScopedGitStatusPath(rawPath string) string {
	decoded := rawPath
	if strings.HasPrefix(decoded, `"`) && strings.HasSuffix(decoded, `"`) {
		val, nextIdx, ok := parseCQuotedToken(decoded, 0)
		if !ok || nextIdx != len(decoded) {
			return ""
		}
		decoded = val
	}
	clean := strings.TrimLeft(decoded, "/")
	if clean == "" ||
		clean == "." ||
		clean == ".." ||
		strings.HasPrefix(clean, "../") ||
		strings.Contains(clean, "/../") ||
		strings.HasSuffix(clean, "/..") {
		return ""
	}
	if HasGitInternalSegment(clean) {
		return ""
	}
	return clean
}

func parsePorcelainV2Status(stdout string) parsedGitStatus {
	res := parsedGitStatus{Files: []FileChange{}}
	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimSuffix(rawLine, "\r")
		if line == "" {
			continue
		}
		switch {
		case strings.HasPrefix(line, "# branch.oid "):
			oid := strings.TrimSpace(line[len("# branch.oid "):])
			if oid != "(initial)" {
				res.HeadSHA = oid
			}
		case strings.HasPrefix(line, "# branch.head "):
			res.Branch = strings.TrimSpace(line[len("# branch.head "):])
		case strings.HasPrefix(line, "# branch.ab "):
			m := branchAheadBehindPattern.FindStringSubmatch(line)
			if len(m) == 3 {
				res.Ahead, _ = strconv.Atoi(m[1])
				res.Behind, _ = strconv.Atoi(m[2])
			}
		case strings.HasPrefix(line, "1 "):
			parts := strings.Split(line, " ")
			if len(parts) >= 9 {
				xy := parts[1]
				idx, wt := splitXY(xy)
				filePath := normalizeScopedGitStatusPath(strings.Join(parts[8:], " "))
				if filePath == "" {
					continue
				}
				res.Files = append(res.Files, FileChange{
					Path:           filePath,
					IndexStatus:    idx,
					WorktreeStatus: wt,
					Staged:         idx != ".",
					Untracked:      false,
				})
			}
		case strings.HasPrefix(line, "2 "):
			left, rawOrig, hasTab := strings.Cut(line, "\t")
			parts := strings.Split(left, " ")
			if len(parts) >= 10 {
				xy := parts[1]
				idx, wt := splitXY(xy)
				filePath := normalizeScopedGitStatusPath(strings.Join(parts[9:], " "))
				if filePath == "" {
					continue
				}
				origPath := ""
				if hasTab {
					origPath = normalizeScopedGitStatusPath(rawOrig)
				}
				res.Files = append(res.Files, FileChange{
					Path:           filePath,
					OrigPath:       origPath,
					IndexStatus:    idx,
					WorktreeStatus: wt,
					Staged:         idx != ".",
					Untracked:      false,
				})
			}
		case strings.HasPrefix(line, "u "):
			parts := strings.Split(line, " ")
			if len(parts) >= 11 {
				xy := parts[1]
				idx, wt := splitXY(xy)
				filePath := normalizeScopedGitStatusPath(strings.Join(parts[10:], " "))
				if filePath == "" {
					continue
				}
				res.Files = append(res.Files, FileChange{
					Path:           filePath,
					IndexStatus:    idx,
					WorktreeStatus: wt,
					Staged:         true,
					Untracked:      false,
				})
			}
		case strings.HasPrefix(line, "? "):
			filePath := normalizeScopedGitStatusPath(line[2:])
			if filePath != "" {
				res.Files = append(res.Files, FileChange{
					Path:           filePath,
					IndexStatus:    "?",
					WorktreeStatus: "?",
					Staged:         false,
					Untracked:      true,
				})
			}
		}
	}
	return res
}

func splitXY(xy string) (string, string) {
	idx := "."
	wt := "."
	if len(xy) >= 1 {
		idx = xy[0:1]
	}
	if len(xy) >= 2 {
		wt = xy[1:2]
	}
	return idx, wt
}

type numstat struct {
	additions int
	deletions int
}

func parseNumstatMap(stdout string) map[string]numstat {
	stats := make(map[string]numstat)
	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimSuffix(rawLine, "\r")
		if line == "" {
			continue
		}
		parts := strings.Split(line, "\t")
		if len(parts) < 3 {
			continue
		}
		add, errA := strconv.Atoi(parts[0])
		del, errD := strconv.Atoi(parts[1])
		filePath := parts[len(parts)-1]
		if errA != nil || errD != nil || filePath == "" {
			continue
		}
		prev := stats[filePath]
		stats[filePath] = numstat{
			additions: prev.additions + add,
			deletions: prev.deletions + del,
		}
	}
	return stats
}

func defaultDetectPR(timeout time.Duration, dirReal string) *PRInfo {
	return defaultDetectPRCtx(context.Background(), timeout, dirReal)
}

func defaultDetectPRCtx(parent context.Context, timeout time.Duration, dirReal string) *PRInfo {
	if _, err := exec.LookPath("gh"); err != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "gh", "pr", "view", "--json", "number,title,url,state,headRefName,baseRefName,isDraft")
	process.HideWindow(cmd)
	hideSubprocessWindow(cmd)
	cmd.Dir = dirReal
	cmd.WaitDelay = defaultWaitDelay
	cmd.Env = append(hardenedGitEnv(),
		"GH_PROMPT_DISABLED=1",
		"NO_COLOR=1",
		"GIT_CONFIG_COUNT=2",
		"GIT_CONFIG_KEY_0=core.fsmonitor",
		"GIT_CONFIG_VALUE_0=false",
		"GIT_CONFIG_KEY_1=core.hooksPath",
		"GIT_CONFIG_VALUE_1="+os.DevNull,
	)

	var stdout bytes.Buffer
	cmd.Stdout = &limitedBuffer{buf: &stdout, limit: 32 * 1024}
	if err := cmd.Run(); err != nil {
		return nil
	}
	var raw struct {
		Number      int    `json:"number"`
		Title       string `json:"title"`
		URL         string `json:"url"`
		State       string `json:"state"`
		HeadRefName string `json:"headRefName"`
		BaseRefName string `json:"baseRefName"`
		IsDraft     bool   `json:"isDraft"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &raw); err != nil || raw.Number <= 0 || raw.URL == "" {
		return nil
	}
	return &PRInfo{
		Number:      raw.Number,
		Title:       raw.Title,
		URL:         raw.URL,
		State:       raw.State,
		HeadRefName: raw.HeadRefName,
		BaseRefName: raw.BaseRefName,
		IsDraft:     raw.IsDraft,
	}
}
