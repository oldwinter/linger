//go:build darwin

package sandbox

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func sweepFixture(t *testing.T) (Policy, string, string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	home, temp := filepath.Join(root, "codex", ".evicting-codex-sweep-1"), filepath.Join(root, "linger-operation-1")
	for _, dir := range []string{home, temp, filepath.Join(root, "workspace")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return ReadOnlySweepPolicy(root, filepath.Join(root, "workspace"), temp, home), home, temp
}

func TestSweepInstallationIDRejectsMissingDeniedAliasBeforeCreation(t *testing.T) {
	base, home, temp := sweepFixture(t)
	alias := filepath.Join(filepath.Dir(temp), "denied")
	if err := os.Symlink(home, alias); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", "/"} {
		policy := base
		policy.DeniedPaths = append(base.DeniedPaths, filepath.Join(alias, "installation_id")+suffix)
		if _, err := policy.WithCodexSweepInstallationID(home, temp); err == nil {
			t.Fatal("accepted an alias of a denied path")
		}
		if _, err := os.Lstat(filepath.Join(home, "installation_id")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("created a file at the denied path: %v", err)
		}
	}
}

func TestSweepInstallationIDFailsClosed(t *testing.T) {
	for _, tc := range []string{
		"world-writable", "executable", "setuid", "public-temp", "public-root",
		"existing", "missing", "mode", "contents", "directory", "link", "hardlink", "replacement",
		"linked-parent", "linked-temp", "shared-parent", "shared-temp", "unprotected", "writable",
		"denied", "socket", "standard", "no-temp", "workspace", "other-home", "moved-temp",
	} {
		t.Run(tc, func(t *testing.T) {
			base, home, temp := sweepFixture(t)
			p, err := base.WithCodexSweepInstallationID(home, temp)
			if err != nil {
				t.Fatal(err)
			}
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			id := filepath.Join(home, "installation_id")
			switch tc {
			case "existing":
				if _, err := base.WithCodexSweepInstallationID(home, temp); err == nil {
					t.Fatal("reused another sweep's file")
				}
				return
			case "missing":
				must(os.Remove(id))
			case "mode":
				must(os.Chmod(id, 0o600))
			case "world-writable":
				must(os.Chmod(id, 0o666))
			case "executable":
				must(os.Chmod(id, 0o744))
			case "setuid":
				must(os.Chmod(id, os.ModeSetuid|0o644))
			case "public-temp":
				must(os.Chmod(temp, 0o755))
			case "public-root":
				must(os.Chmod(filepath.Dir(home), 0o755))
			case "contents":
				must(os.WriteFile(id, []byte("invalid"), 0o644))
			case "directory":
				must(os.Remove(id))
				must(os.Mkdir(id, 0o700))
			case "link":
				must(os.Rename(id, id+".old"))
				must(os.Symlink(id+".old", id))
			case "hardlink":
				must(os.Link(id, filepath.Join(temp, "alias")))
			case "replacement":
				data, err := os.ReadFile(id)
				must(err)
				must(os.Rename(id, id+".old"))
				must(os.WriteFile(id, data, 0o600))
				must(os.Chmod(id, 0o644))
			case "linked-parent", "linked-temp":
				dir := home
				if tc == "linked-temp" {
					dir = temp
				}
				must(os.Rename(dir, dir+".old"))
				must(os.Symlink(dir+".old", dir))
			case "shared-parent":
				must(os.Chmod(home, 0o755))
			case "workspace":
				p.ReadOnlyPaths = append(p.ReadOnlyPaths, filepath.Dir(home))
			case "other-home":
				must(os.Rename(home, home+".old"))
				must(os.Mkdir(home, 0o700))
				must(os.Rename(filepath.Join(home+".old", "installation_id"), id))
			case "moved-temp":
				must(os.Rename(temp, temp+".old"))
				must(os.Mkdir(temp, 0o700))
			case "shared-temp":
				p.WritablePaths = []string{filepath.Dir(temp)}
			case "unprotected":
				p.ReadOnlyPaths = []string{id}
			case "writable":
				p.WritablePaths = append(p.WritablePaths, home)
			case "denied":
				p.DeniedPaths = append(p.DeniedPaths, home)
			case "socket":
				p.DeniedUnixSockets = []string{id}
			case "standard":
				p.ReadOnlySweep = false
			case "no-temp":
				p.WritablePaths = nil
			}
			if _, err := BuildSeatbeltProfile(p); err == nil {
				t.Fatal("invalid grant accepted")
			}
		})
	}
}

func TestSweepInstallationIDSeatbelt(t *testing.T) {
	base, home, temp := sweepFixture(t)
	root := filepath.Dir(temp)
	p, err := base.WithCodexSweepInstallationID(home, temp)
	if err != nil {
		t.Fatal(err)
	}
	id := filepath.Join(home, "installation_id")
	profile, err := BuildSeatbeltProfile(p)
	if err != nil {
		t.Fatal(err)
	}
	deny := strings.Index(profile, fmt.Sprintf("(deny file-write* (subpath %q)", home))
	allow := strings.Index(profile, fmt.Sprintf("(allow file-write-data (literal %q))", id))
	if deny < 0 || allow <= deny || strings.Count(profile, "file-write-data") != 1 || strings.Index(profile, "(deny file-read* file-write*") <= allow {
		t.Fatal("expected only the data grant between the home and credential denies")
	}
	for _, name := range []string{"auth.json", "config.toml", "rules/default.rules", "skills/test/SKILL.md", "../../workspace/sentinel", "../.codex-sweep-2/installation_id"} {
		path := filepath.Join(home, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("sealed"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd, err := WrapCommand(ctx, p, exe, "-test.run=^TestSweepInstallationIDSeatbeltChild$")
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = []string{"HOME=" + root, "TMPDIR=" + temp, "PATH=/usr/bin:/bin", "CODEX_HOME=" + home, "LINGER_SWEEP_PROBE=1"}
	if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), "probe complete") {
		t.Fatalf("Seatbelt child: %v %s", err, out)
	}
}

func TestSweepInstallationIDSeatbeltChild(t *testing.T) {
	if os.Getenv("LINGER_SWEEP_PROBE") != "1" {
		return
	}
	home, temp := os.Getenv("CODEX_HOME"), os.Getenv("TMPDIR")
	id := filepath.Join(home, "installation_id")
	file, err := os.OpenFile(id, os.O_RDWR|os.O_CREATE, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.WriteAt([]byte("a"), 0); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	replacement := filepath.Join(temp, "replacement")
	if err := os.WriteFile(replacement, []byte("replacement"), 0o600); err != nil {
		t.Fatal(err)
	}
	blocked := func(action string, err error) {
		t.Helper()
		if !errors.Is(err, os.ErrPermission) {
			t.Errorf("%s: expected permission denied, got %v", action, err)
		}
	}
	blocked("hard link", os.Link(id, filepath.Join(temp, "alias")))
	blocked("replace", os.Rename(replacement, id))
	blocked("delete", os.Remove(id))
	blocked("chmod", os.Chmod(id, 0o600))
	blocked("rename home", os.Rename(home, filepath.Join(temp, "moved")))
	blocked("symlink", os.Symlink(replacement, filepath.Join(home, "alias")))
	alias := filepath.Join(temp, "alias-to-credential")
	if err := os.Symlink(filepath.Join(home, "auth.json"), alias); err != nil {
		t.Fatal(err)
	}
	blocked("write through temp symlink", os.WriteFile(alias, []byte("write"), 0o600))
	for _, name := range []string{"new-file", "auth.json", "config.toml", "rules/default.rules", "skills/test/SKILL.md", "../../workspace/sentinel", "../.codex-sweep-2/installation_id"} {
		blocked(name, os.WriteFile(filepath.Join(home, name), []byte("write"), 0o600))
	}
	fmt.Println("probe complete")
}
