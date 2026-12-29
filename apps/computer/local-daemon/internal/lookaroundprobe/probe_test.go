package lookaroundprobe

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit"
)

func TestParseMacOSSystemState(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		output    string
		wantAwake bool
		wantPref  string
	}{
		{
			name: "full wake with graphics and state 4",
			output: "Current System Capabilities are: CPU Graphics Audio Network\n" +
				"Current Power State: 4\n",
			wantAwake: true,
		},
		{
			name: "dark wake power state 2 without graphics",
			output: "Current System Capabilities are: CPU Network\n" +
				"Current Power State: 2\n",
			wantAwake: false,
			wantPref:  "macos_dark_wake_state_2",
		},
		{
			name: "sleep power state 0",
			output: "Current System Capabilities are: None\n" +
				"Current Power State: 0\n",
			wantAwake: false,
			wantPref:  "macos_dark_wake_state_0",
		},
		{
			name: "display asleep without graphics capability",
			output: "Current System Capabilities are: CPU Audio Network\n" +
				"Current Power State: 4\n",
			wantAwake: false,
			wantPref:  "macos_display_asleep",
		},
		{
			name:      "empty or unexpected output fails open as awake",
			output:    "unexpected format\n",
			wantAwake: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := ParseMacOSSystemState(tc.output)
			if got.Awake != tc.wantAwake {
				t.Fatalf("ParseMacOSSystemState() awake=%v (reason=%q), want %v", got.Awake, got.Reason, tc.wantAwake)
			}
			if tc.wantPref != "" && got.Reason != tc.wantPref {
				t.Fatalf("ParseMacOSSystemState() reason=%q, want %q", got.Reason, tc.wantPref)
			}
		})
	}
}

func TestRunShortCircuitsWhenHostAsleep(t *testing.T) {
	t.Parallel()

	res, err := Run(context.Background(), Request{
		GrantRoot: t.TempDir(),
		CheckWake: true,
		CheckWakeFn: func(context.Context) WakeStatus {
			return WakeStatus{Awake: false, Reason: "macos_dark_wake_state_2"}
		},
	})
	if err != nil {
		t.Fatalf("Run() unexpected error: %v", err)
	}
	if res.Awake {
		t.Fatalf("expected Awake=false when wake check reports dark wake, got %+v", res)
	}
	if res.WakeReason != "macos_dark_wake_state_2" {
		t.Fatalf("WakeReason=%q, want macos_dark_wake_state_2", res.WakeReason)
	}
	if res.WorkspaceFingerprint != "" {
		t.Fatalf("expected empty fingerprint when asleep, got %q", res.WorkspaceFingerprint)
	}
}

func TestRunGitRepoFingerprintDetectsChangesDeterministically(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	root := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}

	runGit("init")
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGit("add", "README.md")
	runGit("commit", "-m", "initial")

	probe := func() Result {
		t.Helper()
		res, err := Run(context.Background(), Request{
			GrantRoot: root,
			CheckWake: true,
			CheckWakeFn: func(context.Context) WakeStatus {
				return WakeStatus{Awake: true}
			},
		})
		if err != nil {
			t.Fatalf("Run() error: %v", err)
		}
		if !res.Awake || res.WorkspaceFingerprint == "" || res.RepoCount != 1 {
			t.Fatalf("unexpected probe result: %+v", res)
		}
		return res
	}

	fp1 := probe().WorkspaceFingerprint
	fp2 := probe().WorkspaceFingerprint
	if fp1 != fp2 {
		t.Fatalf("fingerprint not deterministic on unchanged repo: %q != %q", fp1, fp2)
	}

	// Uncommitted file change must alter the fingerprint.
	if err := os.WriteFile(filepath.Join(root, "README.md"), []byte("hello world\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fpDirty := probe().WorkspaceFingerprint
	if fpDirty == fp1 {
		t.Fatalf("fingerprint did not change after dirtying tracked file")
	}

	// Committing the change changes HEAD and status -> distinct fingerprint.
	runGit("add", "README.md")
	runGit("commit", "-m", "update readme")
	fpCommitted := probe().WorkspaceFingerprint
	if fpCommitted == fp1 || fpCommitted == fpDirty {
		t.Fatalf("fingerprint did not change after commit: %q", fpCommitted)
	}

	// Creating a new local branch changes refs digest -> distinct fingerprint.
	runGit("branch", "feature-probe")
	fpBranch := probe().WorkspaceFingerprint
	if fpBranch == fpCommitted {
		t.Fatalf("fingerprint did not change after creating local branch")
	}
}

func TestRunNonGitWorkspaceDirectoryDigestDetectsChanges(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "notes.txt"), []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}

	r1, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run() 1 error: %v", err)
	}
	if !r1.Awake || r1.WorkspaceFingerprint == "" || r1.RepoCount != 0 {
		t.Fatalf("unexpected non-git probe result: %+v", r1)
	}

	r2, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run() 2 error: %v", err)
	}
	if r1.WorkspaceFingerprint != r2.WorkspaceFingerprint {
		t.Fatalf("non-git fingerprint drifted: %q != %q", r1.WorkspaceFingerprint, r2.WorkspaceFingerprint)
	}

	// Add a file and advance mtime to guarantee digest change.
	nextFile := filepath.Join(root, "todo.md")
	if err := os.WriteFile(nextFile, []byte("check ci"), 0o644); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(nextFile, future, future)

	r3, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run() 3 error: %v", err)
	}
	if r3.WorkspaceFingerprint == r1.WorkspaceFingerprint {
		t.Fatalf("non-git fingerprint did not change after adding file")
	}
}

func TestNormalizeGitHubSlug(t *testing.T) {
	t.Parallel()

	cases := map[string]string{
		"oldwinter/linger":                      "oldwinter/linger",
		"https://github.com/OldWinter/Linger":   "oldwinter/linger",
		"https://github.com/org/repo.git":       "org/repo",
		"https://gitlab.com/org/repo":           "",
		"https://user:pass@github.com/org/repo": "",
		"../etc/passwd":                         "",
		"single":                                "",
	}
	for raw, want := range cases {
		if got := normalizeGitHubSlug(raw); got != want {
			t.Fatalf("normalizeGitHubSlug(%q) = %q, want %q", raw, got, want)
		}
	}
}

func TestRunUnbornRepoVsDirtyAndCommitted(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	root := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Test",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Test",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, out)
		}
	}

	runGit("init", "-q")

	// Genuine unborn repo must succeed deterministically with head="unborn".
	entry, err := probeGitRepoBounded(context.Background(), nil, sanitizedReadOnlyCommandEnv(), root, ".", defaultProbeDeps())
	if err != nil {
		t.Fatalf("probeGitRepoBounded(unborn) error: %v", err)
	}
	if entry.Head != "unborn" {
		t.Fatalf("unborn repo head=%q, want unborn", entry.Head)
	}

	r1, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run(unborn 1) error: %v", err)
	}
	r2, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run(unborn 2) error: %v", err)
	}
	if r1.RepoCount != 1 || r1.WorkspaceFingerprint == "" || r1.WorkspaceFingerprint != r2.WorkspaceFingerprint {
		t.Fatalf("unborn repo probe not deterministic: r1=%+v r2=%+v", r1, r2)
	}

	// Dirtying the unborn repo changes the fingerprint while HEAD stays unborn.
	if err := os.WriteFile(filepath.Join(root, "draft.txt"), []byte("wip\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	rDirtyUnborn, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run(unborn dirty) error: %v", err)
	}
	if rDirtyUnborn.WorkspaceFingerprint == r1.WorkspaceFingerprint {
		t.Fatal("dirtying unborn repo did not change fingerprint")
	}

	// First commit transitions HEAD from unborn to a real commit OID.
	runGit("add", "draft.txt")
	runGit("commit", "-q", "-m", "initial")
	rCommitted, err := Run(context.Background(), Request{GrantRoot: root})
	if err != nil {
		t.Fatalf("Run(committed) error: %v", err)
	}
	if rCommitted.WorkspaceFingerprint == r1.WorkspaceFingerprint || rCommitted.WorkspaceFingerprint == rDirtyUnborn.WorkspaceFingerprint {
		t.Fatal("committing unborn repo did not produce a distinct fingerprint")
	}
}

func TestRunGitTimeoutDoesNotMasqueradeAsUnbornOrCorruptFingerprint(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name      string
		failStage string
		failErr   error
	}{
		{name: "prepare_timeout", failStage: "prepare", failErr: context.DeadlineExceeded},
		{name: "head_timeout", failStage: "rev-parse", failErr: context.DeadlineExceeded},
		{name: "status_timeout", failStage: "status", failErr: context.DeadlineExceeded},
		{name: "refs_timeout", failStage: "for-each-ref", failErr: context.DeadlineExceeded},
		{name: "head_canceled", failStage: "rev-parse", failErr: context.Canceled},
		{name: "head_generic_error", failStage: "rev-parse", failErr: errors.New("corrupt repository")},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			deps := probeDeps{
				maxGitConcurrency: 2,
				perGitTimeout:     time.Second,
				prepareGit: func(_ context.Context, _ time.Duration, _ string, _ []string) (*readonlygit.Prepared, error) {
					if tc.failStage == "prepare" {
						return nil, tc.failErr
					}
					return &readonlygit.Prepared{}, nil
				},
				runGit: func(_ context.Context, _ time.Duration, _ string, _ []string, _ *readonlygit.Prepared, args ...string) ([]byte, error) {
					if len(args) > 0 && args[0] == tc.failStage {
						return nil, tc.failErr
					}
					switch args[0] {
					case "rev-parse":
						return []byte("0123456789abcdef0123456789abcdef01234567\n"), nil
					case "status":
						return []byte(""), nil
					case "for-each-ref":
						return []byte("refs/heads/main 0123456789abcdef0123456789abcdef01234567\n"), nil
					default:
						return nil, fmt.Errorf("unexpected git args: %v", args)
					}
				},
			}

			res, err := runWithDeps(context.Background(), Request{GrantRoot: root}, deps)
			if !errors.Is(err, tc.failErr) {
				t.Fatalf("runWithDeps() err=%v, want %v (res=%+v)", err, tc.failErr, res)
			}
			if res.WorkspaceFingerprint != "" {
				t.Fatalf("expected empty WorkspaceFingerprint on %s, got %q", tc.name, res.WorkspaceFingerprint)
			}
		})
	}
}

func TestRunEnforcesGitProbeConcurrencyCap(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	for i := 0; i < 6; i++ {
		if err := os.MkdirAll(filepath.Join(root, fmt.Sprintf("repo-%02d", i), ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	for _, limit := range []int{2, platformMaxGitProbeConcurrency()} {
		t.Run(fmt.Sprintf("cap_%d", limit), func(t *testing.T) {
			var active atomic.Int32
			var peak atomic.Int32
			track := func() func() {
				cur := active.Add(1)
				for {
					prev := peak.Load()
					if cur <= prev || peak.CompareAndSwap(prev, cur) {
						break
					}
				}
				return func() {
					active.Add(-1)
				}
			}

			deps := probeDeps{
				maxGitConcurrency: limit,
				perGitTimeout:     time.Second,
				prepareGit: func(_ context.Context, _ time.Duration, _ string, _ []string) (*readonlygit.Prepared, error) {
					done := track()
					defer done()
					time.Sleep(10 * time.Millisecond)
					return &readonlygit.Prepared{}, nil
				},
				runGit: func(_ context.Context, _ time.Duration, _ string, _ []string, _ *readonlygit.Prepared, args ...string) ([]byte, error) {
					done := track()
					defer done()
					time.Sleep(10 * time.Millisecond)
					if len(args) > 0 && args[0] == "rev-parse" {
						return []byte("0123456789abcdef0123456789abcdef01234567\n"), nil
					}
					return nil, nil
				},
			}

			res, err := runWithDeps(context.Background(), Request{GrantRoot: root}, deps)
			if err != nil {
				t.Fatalf("runWithDeps() error: %v", err)
			}
			if res.RepoCount != 6 || res.WorkspaceFingerprint == "" {
				t.Fatalf("unexpected probe result: %+v", res)
			}
			if gotPeak := int(peak.Load()); gotPeak > limit {
				t.Fatalf("concurrent git invocations peaked at %d, exceeding cap %d", gotPeak, limit)
			} else if gotPeak < 2 {
				t.Fatalf("expected bounded concurrency to exercise >=2 parallel slots, got peak=%d", gotPeak)
			}
		})
	}
}

func TestRunFailsClosedOnCorruptAndInvalidHead(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	initRepo := func(t *testing.T) string {
		t.Helper()
		dir := t.TempDir()
		cmd := exec.Command("git", "init", "-q", "-b", "main")
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git init failed: %v\n%s", err, out)
		}
		return dir
	}

	// Baseline: genuine unborn repo succeeds with Head="unborn".
	unbornDir := initRepo(t)
	unbornRes, err := Run(context.Background(), Request{GrantRoot: unbornDir})
	if err != nil {
		t.Fatalf("Run(genuine unborn) unexpected error: %v", err)
	}
	if unbornRes.WorkspaceFingerprint == "" || unbornRes.RepoCount != 1 {
		t.Fatalf("unexpected genuine unborn result: %+v", unbornRes)
	}

	cases := []struct {
		name   string
		mutate func(t *testing.T, repoDir string)
	}{
		{
			name: "empty_branch_ref_file",
			mutate: func(t *testing.T, repoDir string) {
				t.Helper()
				refPath := filepath.Join(repoDir, ".git", "refs", "heads", "main")
				if err := os.WriteFile(refPath, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "malformed_branch_ref_file",
			mutate: func(t *testing.T, repoDir string) {
				t.Helper()
				refPath := filepath.Join(repoDir, ".git", "refs", "heads", "main")
				if err := os.WriteFile(refPath, []byte("not-a-sha\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "invalid_symbolic_head",
			mutate: func(t *testing.T, repoDir string) {
				t.Helper()
				headPath := filepath.Join(repoDir, ".git", "HEAD")
				if err := os.WriteFile(headPath, []byte("ref: refs/heads/..bad\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "garbage_head",
			mutate: func(t *testing.T, repoDir string) {
				t.Helper()
				headPath := filepath.Join(repoDir, ".git", "HEAD")
				if err := os.WriteFile(headPath, []byte("garbage\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "detached_missing_commit_oid",
			mutate: func(t *testing.T, repoDir string) {
				t.Helper()
				headPath := filepath.Join(repoDir, ".git", "HEAD")
				if err := os.WriteFile(headPath, []byte("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n"), 0o600); err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			repoDir := initRepo(t)
			tc.mutate(t, repoDir)
			res, err := Run(context.Background(), Request{GrantRoot: repoDir})
			if err == nil {
				t.Fatalf("expected Run(%s) to fail closed, but got result=%+v (unborn fp=%q)", tc.name, res, unbornRes.WorkspaceFingerprint)
			}
			if res.WorkspaceFingerprint != "" {
				t.Fatalf("expected empty WorkspaceFingerprint on %s, got %q", tc.name, res.WorkspaceFingerprint)
			}
		})
	}
}

func TestRunGHProbePropagatesTimeoutAndCancel(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "notes.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	req := Request{
		GrantRoot:  root,
		ScopeRepos: []string{"oldwinter/linger"},
		IncludeGH:  true,
		Timeout:    5 * time.Second,
	}

	t.Run("deadline_exceeded_propagates", func(t *testing.T) {
		t.Parallel()
		deps := probeDeps{
			lookPathGH: func() (string, error) { return "/usr/bin/gh", nil },
			runGH: func(_ context.Context, _ time.Duration, args ...string) ([]byte, error) {
				if len(args) > 0 && args[0] == "pr" {
					return nil, context.DeadlineExceeded
				}
				return []byte("[]"), nil
			},
		}
		res, err := runWithDeps(context.Background(), req, deps)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded, got err=%v res=%+v", err, res)
		}
		if res.WorkspaceFingerprint != "" {
			t.Fatalf("expected empty fingerprint on gh timeout, got %q", res.WorkspaceFingerprint)
		}
	})

	t.Run("canceled_propagates", func(t *testing.T) {
		t.Parallel()
		deps := probeDeps{
			lookPathGH: func() (string, error) { return "/usr/bin/gh", nil },
			runGH: func(_ context.Context, _ time.Duration, _ ...string) ([]byte, error) {
				return nil, context.Canceled
			},
		}
		res, err := runWithDeps(context.Background(), req, deps)
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got err=%v res=%+v", err, res)
		}
		if res.WorkspaceFingerprint != "" {
			t.Fatalf("expected empty fingerprint on gh cancel, got %q", res.WorkspaceFingerprint)
		}
	})

	t.Run("non_timeout_gh_error_skips_gracefully", func(t *testing.T) {
		t.Parallel()
		deps := probeDeps{
			lookPathGH: func() (string, error) { return "/usr/bin/gh", nil },
			runGH: func(_ context.Context, _ time.Duration, _ ...string) ([]byte, error) {
				return nil, errors.New("gh not logged in")
			},
		}
		res, err := runWithDeps(context.Background(), req, deps)
		if err != nil {
			t.Fatalf("expected graceful skip on non-timeout gh error, got err=%v", err)
		}
		if res.WorkspaceFingerprint == "" || res.GHDigestIncluded {
			t.Fatalf("unexpected result on graceful gh skip: %+v", res)
		}
	})
}

func TestSanitizedReadOnlyCommandEnvStripsAllGitVarsCaseInsensitively(t *testing.T) {
	injectedGit := map[string]string{
		"Git_Config_Parameters": "'core.fsmonitor=evil'",
		"GiT_DiR":               "/tmp/evil-git-dir",
		"git_index_file":        "/tmp/evil-index",
		"Git_Config_Key_0":      "core.fsmonitor",
		"Git_Config_Value_0":    "evil",
		"gIt_ObJeCt_DiReCtOrY":  "/tmp/evil-objects",
		"GIT_SSH":               "/tmp/evil-ssh",
	}
	for k, v := range injectedGit {
		t.Setenv(k, v)
	}
	const keepKey = "LINGER_PROBE_NON_GIT_KEEP"
	const keepVal = "keep-me-123"
	t.Setenv(keepKey, keepVal)

	_, hasOrigPath := os.LookupEnv("PATH")
	env := sanitizedReadOnlyCommandEnv()

	allowedGit := map[string]string{
		"GIT_TERMINAL_PROMPT": "0",
		"GIT_OPTIONAL_LOCKS":  "0",
		"GIT_PAGER":           "cat",
		"GIT_ASKPASS":         "",
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_CONFIG_GLOBAL":   os.DevNull,
	}
	seenGit := make(map[string]int, len(allowedGit))
	foundKeep := false
	foundPath := false

	for _, entry := range env {
		key, val, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if key == keepKey && val == keepVal {
			foundKeep = true
		}
		if strings.EqualFold(key, "PATH") {
			foundPath = true
		}
		if strings.HasPrefix(strings.ToUpper(key), "GIT_") {
			wantVal, allowed := allowedGit[key]
			if !allowed {
				t.Fatalf("unexpected GIT_* env var survived sanitization: %q", entry)
			}
			if val != wantVal {
				t.Fatalf("hardened env var %s=%q, want %q", key, val, wantVal)
			}
			seenGit[key]++
		}
	}

	for key := range allowedGit {
		if seenGit[key] != 1 {
			t.Fatalf("expected hardened env var %s exactly once, got %d", key, seenGit[key])
		}
	}
	if !foundKeep {
		t.Fatalf("expected non-git env var %s=%s to be preserved", keepKey, keepVal)
	}
	if hasOrigPath && !foundPath {
		t.Fatal("expected PATH to be preserved")
	}
}
