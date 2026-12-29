package lookaroundprobe

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func setupMultiRepoWorkspace(tb testing.TB, count int) string {
	tb.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		tb.Skip("git binary unavailable")
	}
	root := tb.TempDir()
	for i := 0; i < count; i++ {
		repoDir := filepath.Join(root, fmt.Sprintf("repo-%02d", i))
		if err := os.MkdirAll(repoDir, 0o755); err != nil {
			tb.Fatal(err)
		}
		runGit := func(args ...string) {
			cmd := exec.Command("git", args...)
			cmd.Dir = repoDir
			cmd.Env = append(os.Environ(),
				"GIT_AUTHOR_NAME=Test",
				"GIT_AUTHOR_EMAIL=test@example.com",
				"GIT_COMMITTER_NAME=Test",
				"GIT_COMMITTER_EMAIL=test@example.com",
			)
			if out, err := cmd.CombinedOutput(); err != nil {
				tb.Fatalf("git %v failed: %v\n%s", args, err, out)
			}
		}
		runGit("init")
		if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte(fmt.Sprintf("repo %d\n", i)), 0o644); err != nil {
			tb.Fatal(err)
		}
		runGit("add", "README.md")
		runGit("commit", "-m", "initial")
	}
	return root
}

func BenchmarkLookAroundProbe(b *testing.B) {
	root := setupMultiRepoWorkspace(b, 8)
	req := Request{
		GrantRoot: root,
		CheckWake: true,
		CheckWakeFn: func(context.Context) WakeStatus {
			return WakeStatus{Awake: true}
		},
	}
	// Warm once and verify repo count.
	res, err := Run(context.Background(), req)
	if err != nil || res.RepoCount != 8 {
		b.Fatalf("warm Run err=%v res=%+v", err, res)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := Run(context.Background(), req)
		if err != nil || out.WorkspaceFingerprint != res.WorkspaceFingerprint {
			b.Fatalf("Run err=%v fp mismatch", err)
		}
	}
}

func TestLookAroundProbeParallelDeterminism(t *testing.T) {
	root := setupMultiRepoWorkspace(t, 6)
	req := Request{
		GrantRoot: root,
		CheckWake: true,
		CheckWakeFn: func(context.Context) WakeStatus {
			return WakeStatus{Awake: true}
		},
	}
	first, err := Run(context.Background(), req)
	if err != nil {
		t.Fatalf("Run #0 error: %v", err)
	}
	if first.RepoCount != 6 || first.WorkspaceFingerprint == "" {
		t.Fatalf("unexpected first result: %+v", first)
	}
	minMs, maxMs := first.DurationMs, first.DurationMs
	for i := 1; i < 5; i++ {
		got, err := Run(context.Background(), req)
		if err != nil {
			t.Fatalf("Run #%d error: %v", i, err)
		}
		if got.RepoCount != first.RepoCount || got.WorkspaceFingerprint != first.WorkspaceFingerprint {
			t.Fatalf("non-deterministic probe #%d: got=%+v want=%+v", i, got, first)
		}
		minMs = min(minMs, got.DurationMs)
		maxMs = max(maxMs, got.DurationMs)
	}
	t.Logf("repos=%d fingerprint=%s duration_ms_min=%d duration_ms_max=%d", first.RepoCount, first.WorkspaceFingerprint, minMs, maxMs)
}
