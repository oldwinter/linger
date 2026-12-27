//go:build !windows

package localskills

import (
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

func TestIsSafeSkillStatModePolicyMatrix(t *testing.T) {
	t.Parallel()

	upgYes := func(uint32, uint32) bool { return true }
	upgNo := func(uint32, uint32) bool { return false }

	cases := []struct {
		name       string
		mode       fs.FileMode
		fileUID    uint32
		fileGID    uint32
		currentUID uint32
		currentGID uint32
		isUPG      func(uint32, uint32) bool
		want       bool
	}{
		{"linux_upg_dir_0775_allowed", fs.ModeDir | 0o775, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_file_0664_allowed", 0o664, 1001, 1001, 1001, 1001, upgYes, true},
		{"linux_upg_dir_0770_allowed", fs.ModeDir | 0o770, 1001, 1001, 1001, 1001, upgYes, true},
		{"umask022_dir_0755_allowed", fs.ModeDir | 0o755, 501, 20, 501, 20, upgNo, true},
		{"umask022_file_0644_allowed", 0o644, 501, 20, 501, 20, upgNo, true},
		{"macos_staff_0775_rejected", fs.ModeDir | 0o775, 501, 20, 501, 20, upgNo, false},
		{"macos_staff_0664_rejected", 0o664, 501, 20, 501, 20, upgNo, false},
		{"shared_group_0664_rejected", 0o664, 1001, 100, 1001, 100, upgNo, false},
		{"supplementary_group_0664_rejected", 0o664, 1001, 137, 1001, 1001, upgYes, false},
		{"foreign_owner_0664_rejected", 0o664, 1002, 1001, 1001, 1001, upgYes, false},
		{"world_writable_file_0666_rejected", 0o666, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_dir_0777_rejected", fs.ModeDir | 0o777, 1001, 1001, 1001, 1001, upgYes, false},
		{"world_writable_0646_rejected", 0o646, 1001, 1001, 1001, 1001, upgYes, false},
		{"setgid_dir_2775_rejected", fs.ModeDir | os.ModeSetgid | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"sticky_dir_1775_rejected", fs.ModeDir | os.ModeSticky | 0o775, 1001, 1001, 1001, 1001, upgYes, false},
		{"setuid_file_4664_rejected", os.ModeSetuid | 0o664, 1001, 1001, 1001, 1001, upgYes, false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := privatefs.IsPrivateWriteMode(tc.mode, tc.fileUID, tc.fileGID, tc.currentUID, tc.currentGID, tc.isUPG)
			if got != tc.want {
				t.Fatalf("privatefs.IsPrivateWriteMode(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestInspectSkillUnderUmask0002MatchesUPGPolicy(t *testing.T) {
	prevUmask := syscall.Umask(0o002)
	defer syscall.Umask(prevUmask)

	uid := os.Geteuid()
	root := t.TempDir()
	skillDirPath := filepath.Join(root, "upg-skill")
	if err := os.MkdirAll(skillDirPath, 0o777); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(skillDirPath, "SKILL.md")
	if err := os.WriteFile(manifestPath, []byte("---\nname: upg-skill\ndescription: UPG skill\n---\n"), 0o666); err != nil {
		t.Fatal(err)
	}

	dirInfo, err := os.Lstat(skillDirPath)
	if err != nil {
		t.Fatal(err)
	}
	dirStat, ok := dirInfo.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatal("expected *syscall.Stat_t")
	}
	wantOK := privatefs.IsPrivateWriteMode(dirInfo.Mode(), dirStat.Uid, dirStat.Gid, uint32(uid), uint32(os.Getegid()), privatefs.IsLinuxUserPrivateGroup)

	inspected, err := inspectSkill(skillDirPath, uid)
	if wantOK {
		if err != nil {
			t.Fatalf("inspectSkill failed on Linux UPG umask 0002 skill (mode=%04o): %v", dirInfo.Mode().Perm(), err)
		}
		if inspected.Name != "upg-skill" {
			t.Fatalf("unexpected inspected skill: %+v", inspected)
		}
	} else {
		if err == nil {
			t.Fatalf("inspectSkill unexpectedly accepted non-UPG 0775/0664 skill (uid=%d, gid=%d)", dirStat.Uid, dirStat.Gid)
		}
		if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PERMISSIONS_UNSAFE" {
			t.Fatalf("expected LOCAL_SKILL_PERMISSIONS_UNSAFE, got %v", err)
		}
	}

	// World-writable SKILL.md must ALWAYS fail closed regardless of UPG.
	if err := os.Chmod(manifestPath, 0o666); err != nil {
		t.Fatal(err)
	}
	if _, err := inspectSkill(skillDirPath, uid); err == nil {
		t.Fatal("inspectSkill accepted world-writable 0666 SKILL.md")
	} else if typed := asCatalogError(err); typed == nil || typed.Code != "LOCAL_SKILL_PERMISSIONS_UNSAFE" {
		t.Fatalf("expected LOCAL_SKILL_PERMISSIONS_UNSAFE for 0666 file, got %v", err)
	}
}
