package storagemanager

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const gitInspectTimeout = 5 * time.Second

type worktreeCleanVerdict struct {
	Clean  bool
	Reason string
}

// verifyCleanGitWorktree inspects a verified real (non-symlink) wt* directory
// using bounded non-interactive git checks. It fails CLOSED on any error,
// dirty tracked/untracked file, stashed work, unpushed commit, or detached
// unique commit.
func verifyCleanGitWorktree(ctx context.Context, wtPath string) worktreeCleanVerdict {
	cleaned := filepath.Clean(strings.TrimSpace(wtPath))
	if cleaned == "" || !filepath.IsAbs(cleaned) {
		return worktreeCleanVerdict{Clean: false, Reason: "invalid_path"}
	}
	info, err := os.Lstat(cleaned)
	if err != nil || isSymlinkOrReparse(info) || !info.IsDir() {
		return worktreeCleanVerdict{Clean: false, Reason: "not_real_directory"}
	}
	// Verify .git entry exists and is not a symlink (a real .git file for
	// linked worktrees or a real .git directory for standalone clones).
	dotGitPath := filepath.Join(cleaned, ".git")
	dotGitInfo, dotGitErr := os.Lstat(dotGitPath)
	if dotGitErr != nil || isSymlinkOrReparse(dotGitInfo) {
		return worktreeCleanVerdict{Clean: false, Reason: "missing_or_unsafe_git_metadata"}
	}

	// 1. Confirm git recognizes this exact directory as a work tree.
	insideOut, err := runBoundedGit(ctx, cleaned, "rev-parse", "--is-inside-work-tree")
	if err != nil || strings.TrimSpace(insideOut) != "true" {
		return worktreeCleanVerdict{Clean: false, Reason: "not_git_worktree"}
	}

	// 2. Working tree and index MUST be completely clean (zero staged, unstaged, or untracked files).
	statusOut, err := runBoundedGit(ctx, cleaned, "status", "--porcelain=v1", "--untracked-files=all")
	if err != nil {
		return worktreeCleanVerdict{Clean: false, Reason: "git_status_failed"}
	}
	if strings.TrimSpace(statusOut) != "" {
		return worktreeCleanVerdict{Clean: false, Reason: "dirty_working_tree"}
	}

	// 3. Stashes count as unsaved local work and must block cleanup.
	stashOut, err := runBoundedGit(ctx, cleaned, "stash", "list")
	if err != nil || strings.TrimSpace(stashOut) != "" {
		return worktreeCleanVerdict{Clean: false, Reason: "has_stash"}
	}

	// 4. HEAD must resolve to a valid commit.
	headSHA, err := runBoundedGit(ctx, cleaned, "rev-parse", "--verify", "HEAD")
	if err != nil || strings.TrimSpace(headSHA) == "" {
		return worktreeCleanVerdict{Clean: false, Reason: "unresolvable_head"}
	}

	// 5. Verify zero unpushed / unique commits.
	// Preferred check: upstream tracking branch exists and rev-list @{u}..HEAD == 0.
	upstreamRef, upstreamErr := runBoundedGit(ctx, cleaned, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
	if upstreamErr == nil && strings.TrimSpace(upstreamRef) != "" {
		aheadOut, aheadErr := runBoundedGit(ctx, cleaned, "rev-list", "--count", "@{u}..HEAD")
		if aheadErr != nil {
			return worktreeCleanVerdict{Clean: false, Reason: "upstream_rev_list_failed"}
		}
		ahead, parseErr := strconv.Atoi(strings.TrimSpace(aheadOut))
		if parseErr != nil || ahead != 0 {
			return worktreeCleanVerdict{Clean: false, Reason: "unpushed_commits"}
		}
		return worktreeCleanVerdict{Clean: true}
	}

	// Fallback check when no upstream is configured (e.g. detached HEAD or
	// branch merged into a remote/default ref): HEAD must be an ancestor of a
	// DIFFERENT remote or default/main ref (never comparing a local branch to itself).
	currentSymRef, _ := runBoundedGit(ctx, cleaned, "symbolic-ref", "--quiet", "HEAD")
	currentSymRef = strings.TrimSpace(currentSymRef)

	refsOut, refsErr := runBoundedGit(ctx, cleaned, "for-each-ref", "--format=%(refname)", "refs/remotes", "refs/heads/main", "refs/heads/master")
	if refsErr != nil {
		return worktreeCleanVerdict{Clean: false, Reason: "no_verifiable_base_ref"}
	}
	for _, rawLine := range strings.Split(refsOut, "\n") {
		ref := strings.TrimSpace(rawLine)
		if ref == "" || ref == currentSymRef {
			continue
		}
		if _, ancErr := runBoundedGit(ctx, cleaned, "merge-base", "--is-ancestor", "HEAD", ref); ancErr == nil {
			return worktreeCleanVerdict{Clean: true}
		}
	}

	return worktreeCleanVerdict{Clean: false, Reason: "unique_or_unpushed_commit"}
}

func runBoundedGit(ctx context.Context, dir string, args ...string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(ctx, gitInspectTimeout)
	defer cancel()

	// Pass --no-optional-locks so read-only inspection never acquires
	// .git/index.lock or refreshes .git/index mtime during preview/cleanup.
	fullArgs := append([]string{"--no-optional-locks", "-C", dir}, args...)
	cmd := exec.CommandContext(cmdCtx, "git", fullArgs...)
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_ASKPASS=",
		"GCM_INTERACTIVE=never",
		"LC_ALL=C",
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if errors.Is(cmdCtx.Err(), context.DeadlineExceeded) {
			return "", cmdCtx.Err()
		}
		return "", err
	}
	return stdout.String(), nil
}
