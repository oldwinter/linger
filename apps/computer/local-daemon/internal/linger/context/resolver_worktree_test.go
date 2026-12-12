package lingercontext

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worktree"
)

type staticContextViewStore struct {
	workspacePath string
}

func (s staticContextViewStore) ValidatedView(context.Context, string, json.RawMessage) (ViewRecord, error) {
	return ViewRecord{WorkspacePath: s.workspacePath}, nil
}

func initResolverGitRepo(t *testing.T) string {
	t.Helper()
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repo, 0o750); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	for _, args := range [][]string{
		{"init", "-b", "main"},
		{"config", "user.email", "test@linger.local"},
		{"config", "user.name", "Linger Test"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, string(out))
		}
	}
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v1\n"), 0o600); err != nil {
		t.Fatalf("write app.txt: %v", err)
	}
	for _, args := range [][]string{
		{"add", "app.txt"},
		{"commit", "-m", "init"},
	} {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v (%s)", args, err, string(out))
		}
	}
	return repo
}

func TestExecutionResolverWorktreeIsolationFallbackAndSecurity(t *testing.T) {
	ctx := context.Background()
	repo := initResolverGitRepo(t)
	nonGit := filepath.Join(t.TempDir(), "plain")
	if err := os.MkdirAll(nonGit, 0o750); err != nil {
		t.Fatalf("mkdir plain: %v", err)
	}
	viewRoot := t.TempDir()
	worktrees := worktree.NewManager(filepath.Join(t.TempDir(), "worktrees"))

	resolver := ExecutionResolver{
		TeamHubCLIBin: "/trusted/cli",
		Providers: map[string]ProviderInstallation{
			"claude": {Type: "claude", ExecutablePath: "/trusted/claude", Environment: map[string]string{"PATH": "/bin"}},
		},
		WorkspaceGrants: map[string]WorkspaceGrant{
			"grant_git":    {GrantID: "grant_git", TenantID: "tenant_1", Path: repo},
			"grant_nongit": {GrantID: "grant_nongit", TenantID: "tenant_1", Path: nonGit},
		},
		Registrations: map[string]RegistrationBinding{
			"reg_1": {RegistrationID: "reg_1", TenantID: "tenant_1", OwnerActorID: "owner_1", ProviderType: "claude", Status: registration.StatusOnline},
		},
		Views:     staticContextViewStore{workspacePath: viewRoot},
		Worktrees: worktrees,
	}

	makeCommand := func(grantID string) protocol.Command {
		return protocol.Command{
			RegistrationID:      "reg_1",
			AssignmentRevision:  1,
			TenantID:            "tenant_1",
			AgentID:             "agent_1",
			RuntimeType:         "claude",
			WorkspaceGrantID:    grantID,
			ExecutionContextKey: "alter_ego:agent_1:task_1",
		}
	}
	makePayload := func(taskID, baseBranch string) json.RawMessage {
		raw, err := json.Marshal(map[string]any{
			"kind":    "run.start",
			"runtime": map[string]any{"type": "claude", "model": "claude-sonnet"},
			"session": map[string]any{"session_id": "sess_1"},
			"input":   map[string]any{"text": "Do isolated work"},
			"run_context": map[string]any{
				"execution_run_ref": "run_1",
				"worktree_isolation": map[string]any{
					"enabled":     true,
					"task_id":     taskID,
					"base_branch": baseBranch,
				},
			},
		})
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		return raw
	}

	spec1, err := resolver.Resolve(ctx, makeCommand("grant_git"), makePayload("task_iso_1", "main"))
	if err != nil {
		t.Fatalf("resolve task_iso_1: %v", err)
	}
	spec2, err := resolver.Resolve(ctx, makeCommand("grant_git"), makePayload("task_iso_2", "main"))
	if err != nil {
		t.Fatalf("resolve task_iso_2: %v", err)
	}

	if spec1.WorktreeIsolation == nil || spec2.WorktreeIsolation == nil {
		t.Fatalf("expected both specs to have WorktreeIsolation populated")
	}
	if spec1.WorkingDirectory == spec2.WorkingDirectory {
		t.Fatalf("tasks collided on working directory %s", spec1.WorkingDirectory)
	}
	if spec1.WorkingDirectory == viewRoot {
		t.Fatalf("expected WorkingDirectory to point to isolated worktree, not viewRoot")
	}
	if spec1.CLIWorkspaceDirectory != viewRoot || spec1.ContextWorkspaceDir() != viewRoot {
		t.Fatalf("CLIWorkspaceDirectory = %q, want %q", spec1.CLIWorkspaceDirectory, viewRoot)
	}
	if spec1.Environment["LINGER_WORKTREE_PATH"] != spec1.WorkingDirectory {
		t.Fatalf("LINGER_WORKTREE_PATH = %q, want %q", spec1.Environment["LINGER_WORKTREE_PATH"], spec1.WorkingDirectory)
	}
	if spec1.Environment["LINGER_CONTEXT_WORKSPACE"] != viewRoot {
		t.Fatalf("LINGER_CONTEXT_WORKSPACE = %q, want %q", spec1.Environment["LINGER_CONTEXT_WORKSPACE"], viewRoot)
	}

	// Non-git WorkspaceGrant falls back gracefully to viewRoot without error.
	specPlain, err := resolver.Resolve(ctx, makeCommand("grant_nongit"), makePayload("task_nongit", ""))
	if err != nil {
		t.Fatalf("non-git grant should fall back gracefully, got err: %v", err)
	}
	if specPlain.WorkingDirectory != viewRoot || specPlain.WorktreeIsolation != nil {
		t.Fatalf("expected graceful fallback to viewRoot, got wd=%q wt=%#v", specPlain.WorkingDirectory, specPlain.WorktreeIsolation)
	}

	// Path-escape task_id fails closed.
	if _, err := resolver.Resolve(ctx, makeCommand("grant_git"), makePayload("../escape", "main")); err == nil || !strings.Contains(err.Error(), "provision agent task worktree") {
		t.Fatalf("expected path escape task_id to fail closed, got %v", err)
	}
}
