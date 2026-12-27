// Package gittest sets up local repositories for read-only Git command tests.
package gittest

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// InstallDrivers adds a syntactically signed commit, an unstaged change and
// local drivers that record any invocation in a marker outside the worktree.
func InstallDrivers(t *testing.T, repo, file, script, marker string) {
	t.Helper()
	git := func(input string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		process.Prepare(cmd)
		cmd.Dir = repo
		cmd.Stdin = strings.NewReader(input)
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return strings.TrimSpace(string(out))
	}
	commit := git("", "cat-file", "commit", "HEAD")
	headers, message, _ := strings.Cut(commit, "\n\n")
	signed := headers + "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n dGVzdA==\n -----END PGP SIGNATURE-----\n\n" + message + "\n"
	git("", "update-ref", "HEAD", git(signed, "hash-object", "-t", "commit", "-w", "--stdin"))
	dir := t.TempDir()
	for name, body := range map[string]string{
		filepath.Join(repo, ".gitattributes"): file + " filter=evil diff=local\n",
		filepath.Join(repo, file):             "changed content for the working tree\n",
	} {
		if err := os.WriteFile(name, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Include a driver from a separate config to exercise --includes.
	git("", "config", "--file", filepath.Join(dir, "drivers"), "filter.evil.clean", script)
	git("", "config", "include.path", filepath.Join(dir, "drivers"))
	git("", "config", "log.showSignature", "true")
	for _, key := range []string{"diff.local.command", "diff.local.textconv", "gpg.program", "gpg.ssh.program", "gpg.x509.program"} {
		git("", "config", key, script)
	}
	t.Cleanup(func() {
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("unexpected Git driver marker %q (stat error %v)", marker, err)
		}
	})
}
