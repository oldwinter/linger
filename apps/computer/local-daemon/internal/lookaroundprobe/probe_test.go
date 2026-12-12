package lookaroundprobe

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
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
