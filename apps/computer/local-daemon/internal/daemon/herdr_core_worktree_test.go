package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worktree"
)

type stubWorktreeHerdrClient struct {
	HerdrCoreClient
	terminals map[string]herdrcore.Terminal
	lastRun   herdrcore.TerminalRunParams
	runErr    error
	nextAddr  string
}

func (s *stubWorktreeHerdrClient) TerminalRun(_ context.Context, params herdrcore.TerminalRunParams) (herdrcore.RunResult, error) {
	s.lastRun = params
	if s.runErr != nil {
		return herdrcore.RunResult{}, s.runErr
	}
	addr := s.nextAddr
	if addr == "" {
		addr = "t42"
	}
	cwd := ""
	if params.Cwd != nil {
		cwd = *params.Cwd
	}
	term := herdrcore.Terminal{
		Address: addr,
		State:   herdrcore.TerminalStateLive,
		Cwd:     cwd,
		Labels:  params.Labels,
	}
	if s.terminals == nil {
		s.terminals = map[string]herdrcore.Terminal{}
	}
	s.terminals[addr] = term
	return herdrcore.RunResult{Terminal: term}, nil
}

func (s *stubWorktreeHerdrClient) TerminalGet(_ context.Context, params herdrcore.TerminalGetParams) (herdrcore.Terminal, error) {
	if term, ok := s.terminals[params.Terminal]; ok {
		return term, nil
	}
	return herdrcore.Terminal{}, &herdrcore.Error{Code: -32000, Kind: herdrcore.ErrKindNotFound, Message: "terminal not found"}
}

func initDaemonWorktreeTestRepo(t *testing.T) string {
	t.Helper()
	repo := filepath.Join(t.TempDir(), "demo-repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitCmd := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, string(out))
		}
	}
	runGitCmd("init")
	runGitCmd("config", "user.email", "daemon@example.com")
	runGitCmd("config", "user.name", "Daemon Test")
	runGitCmd("config", "commit.gpgsign", "false")
	if err := os.WriteFile(filepath.Join(repo, "app.go"), []byte("package app\n\nfunc Hello() string { return \"old\" }\n"), 0o600); err != nil {
		t.Fatalf("write app.go: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, ".env"), []byte("API_KEY=secret\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	runGitCmd("add", "app.go", ".env")
	runGitCmd("commit", "-m", "initial")
	if resolved, err := filepath.EvalSymlinks(repo); err == nil {
		return resolved
	}
	return repo
}

func TestHerdrCoreWorktreeRunAndInspectionFlow(t *testing.T) {
	ctx := context.Background()
	repo := initDaemonWorktreeTestRepo(t)
	stateDir := filepath.Join(t.TempDir(), "wt-state")

	stubHC := &stubWorktreeHerdrClient{nextAddr: "t9"}
	mgr := worktree.NewManager(stateDir, worktree.WithPRDetector(func(_ time.Duration, _ string) *worktree.PRInfo {
		return &worktree.PRInfo{
			Number: 108,
			Title:  "Worktree Diff Step-In",
			URL:    "https://github.com/oldwinter/linger/pull/108",
			State:  "OPEN",
		}
	}))
	d := &Daemon{
		herdrCore: stubHC,
		worktrees: mgr,
	}
	d.herdrCoreV1.Store(true)

	// 1. Launch terminal via `run` with isolated worktree spec.
	runArgs, _ := json.Marshal(map[string]any{
		"template": "codex",
		"task":     "implement diff panel",
		"labels":   map[string]string{"linger.room": "room_1", "linger.work_item": "workitem_abcd1234"},
		"worktree": map[string]any{
			"repo_path": repo,
			"slug":      "diff-panel",
		},
	})
	runOut, err := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "run", runArgs)
	if err != nil {
		t.Fatalf("callHerdrCore run error: %v", err)
	}
	wtInfo, ok := runOut["worktree"].(worktree.Info)
	if !ok {
		t.Fatalf("expected worktree.Info in run response, got %#v", runOut["worktree"])
	}
	if wtInfo.TerminalAddress != "t9" {
		t.Fatalf("expected terminal_address=t9, got %q", wtInfo.TerminalAddress)
	}
	if stubHC.lastRun.Cwd == nil || *stubHC.lastRun.Cwd != wtInfo.Path {
		t.Fatalf("expected terminal cwd=%q, got %v", wtInfo.Path, stubHC.lastRun.Cwd)
	}
	if stubHC.lastRun.Labels[herdrCoreLabelWorktreeBranch] != wtInfo.Branch {
		t.Fatalf("expected worktree branch label %q, got %q", wtInfo.Branch, stubHC.lastRun.Labels[herdrCoreLabelWorktreeBranch])
	}

	// Modify file inside created worktree and inspect via terminal address!
	if err := os.WriteFile(filepath.Join(wtInfo.Path, "app.go"), []byte("package app\n\nfunc Hello() string { return \"new\" }\n"), 0o600); err != nil {
		t.Fatalf("edit app.go: %v", err)
	}

	statusArgs, _ := json.Marshal(map[string]any{"address": "t9", "include_pr": true})
	statusOut, err := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "worktree_status", statusArgs)
	if err != nil {
		t.Fatalf("worktree_status error: %v", err)
	}
	if statusOut["is_git"] != true {
		t.Fatalf("expected is_git=true, got %#v", statusOut)
	}
	diffStr, _ := statusOut["diff"].(string)
	if !strings.Contains(diffStr, `return "new"`) {
		t.Fatalf("expected diff to contain new code, got:\n%s", diffStr)
	}
	prMap, _ := statusOut["pr"].(map[string]any)
	if prMap == nil || prMap["number"] != float64(108) {
		t.Fatalf("expected PR #108 in status response, got %#v", statusOut["pr"])
	}

	// Read-only file preview and sensitive file block.
	fileArgs, _ := json.Marshal(map[string]any{"address": "t9", "rel_path": "app.go"})
	fileOut, err := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "worktree_file", fileArgs)
	if err != nil {
		t.Fatalf("worktree_file error: %v", err)
	}
	if content, _ := fileOut["content"].(string); !strings.Contains(content, `return "new"`) {
		t.Fatalf("unexpected worktree_file content: %#v", fileOut)
	}

	secretArgs, _ := json.Marshal(map[string]any{"address": "t9", "rel_path": ".env"})
	secretOut, _ := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "worktree_file", secretArgs)
	if secretOut["status"] != "forbidden" {
		t.Fatalf("expected forbidden for .env, got %#v", secretOut)
	}

	// Remote address rejected for local worktree inspection.
	remoteArgs, _ := json.Marshal(map[string]any{"address": "vps/t1"})
	remoteOut, _ := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "worktree_status", remoteArgs)
	if remoteOut["status"] != "invalid_arguments" {
		t.Fatalf("expected invalid_arguments for remote address, got %#v", remoteOut)
	}

	// Dirty removal refused without force, succeeds with force.
	rmArgs, _ := json.Marshal(map[string]any{"path": wtInfo.Path, "force": false})
	rmOut, _ := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "worktree_remove", rmArgs)
	if rmOut["status"] != "conflict" || rmOut["code"] != worktree.CodeWorktreeDirty {
		t.Fatalf("expected dirty conflict on non-force remove, got %#v", rmOut)
	}

	forceRmArgs, _ := json.Marshal(map[string]any{"path": wtInfo.Path, "force": true, "delete_branch": true})
	forceRmOut, _ := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "worktree_remove", forceRmArgs)
	if forceRmOut["removed"] != true {
		t.Fatalf("expected removed=true on force remove, got %#v", forceRmOut)
	}
}

func TestHerdrCoreWorktreeRunRollbackOnLaunchFailure(t *testing.T) {
	ctx := context.Background()
	repo := initDaemonWorktreeTestRepo(t)
	stateDir := filepath.Join(t.TempDir(), "wt-state")

	stubHC := &stubWorktreeHerdrClient{
		runErr: errors.New("spawn failed"),
	}
	mgr := worktree.NewManager(stateDir)
	d := &Daemon{
		herdrCore: stubHC,
		worktrees: mgr,
	}
	d.herdrCoreV1.Store(true)

	runArgs, _ := json.Marshal(map[string]any{
		"line": "echo hi",
		"worktree": map[string]any{
			"repo_path": repo,
			"slug":      "should-rollback",
		},
	})
	out, err := d.callHerdrCore(ctx, ctx, 1, ownerHerdrCoreAgentID, "run", runArgs)
	if err != nil {
		t.Fatalf("callHerdrCore returned transport error: %v", err)
	}
	if out["status"] == nil {
		t.Fatalf("expected error status on TerminalRun failure, got %#v", out)
	}

	// Worktree and managed ledger entry must have been rolled back.
	listed, err := mgr.List(ctx, repo)
	if err != nil {
		t.Fatalf("List failed: %v", err)
	}
	if len(listed) != 1 {
		t.Fatalf("expected rollback to leave only main worktree, got %d: %+v", len(listed), listed)
	}
}
