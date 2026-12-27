//go:build !windows

package localmodels

import (
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"pgregory.net/rapid"
)

type propFakeUnixFileInfo struct {
	name  string
	mode  fs.FileMode
	uid   uint32
	gid   uint32
	nlink uint64
}

func (f propFakeUnixFileInfo) Name() string       { return f.name }
func (f propFakeUnixFileInfo) Size() int64        { return 16 }
func (f propFakeUnixFileInfo) Mode() fs.FileMode  { return f.mode }
func (f propFakeUnixFileInfo) ModTime() time.Time { return time.Unix(0, 0) }
func (f propFakeUnixFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f propFakeUnixFileInfo) Sys() any {
	st := &syscall.Stat_t{Uid: f.uid, Gid: f.gid}
	reflect.ValueOf(&st.Nlink).Elem().SetUint(f.nlink)
	return st
}

// Regression property test for commit 6ea5049d3 (bug classes: go-bounded-regular-nofollow-file-ops, go-kit-path-and-filesystem-confinement).
func TestPropertyKitActiveUnix6ea5049d3NoFollowFIFOAndPermissions(t *testing.T) {
	t.Run("ReadBoundedRegularNoFollowRejectsFIFOAndUnowned", func(t *testing.T) {
		dir := t.TempDir()
		fifoPath := filepath.Join(dir, "pipe.fifo")
		if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
			t.Fatalf("mkfifo: %v", err)
		}

		// Locate an existing regular file not owned by current user when non-root.
		unownedPath := ""
		if os.Getuid() != 0 {
			for _, candidate := range []string{"/etc/hosts", "/etc/passwd"} {
				if info, err := os.Lstat(candidate); err == nil && info.Mode().IsRegular() && !ownedByCurrentUser(info) {
					unownedPath = candidate
					break
				}
			}
		}

		rapid.Check(t, func(t *rapid.T) {
			limit := rapid.Int64Range(1, 65536).Draw(t, "limit")
			if _, err := readBoundedRegularNoFollow(fifoPath, limit); err == nil {
				t.Fatalf("expected FIFO read to fail with limit=%d", limit)
			}
			if unownedPath != "" {
				if _, err := readBoundedRegularNoFollow(unownedPath, limit); err == nil {
					t.Fatalf("expected unowned file %s read to fail", unownedPath)
				}
			}
		})
	})

	t.Run("CheckKitEntryPermissionsAndVerifyHardlinkWritable", func(t *testing.T) {
		myUID := uint32(os.Getuid())
		myGID := uint32(os.Getgid())
		hostStrictUPG := runtime.GOOS == "linux" && privatefs.IsUserPrivateGroup(myUID, myGID)
		rapid.Check(t, func(t *rapid.T) {
			expectDir := rapid.Bool().Draw(t, "expectDir")
			perm := fs.FileMode(rapid.Uint32Range(0, 0o777).Draw(t, "perm"))
			special := rapid.SampledFrom([]fs.FileMode{0, os.ModeSetuid, os.ModeSetgid, os.ModeSticky}).Draw(t, "special")
			foreignOwner := rapid.Bool().Draw(t, "foreignOwner")
			otherGroup := rapid.Bool().Draw(t, "otherGroup")
			nlink := rapid.Uint64Range(1, 4).Draw(t, "nlink")

			uid := myUID
			if foreignOwner {
				uid = myUID + 1
			}
			gid := myGID
			if otherGroup {
				gid = myGID + 1
			}
			mode := perm | special
			if expectDir {
				mode |= fs.ModeDir
			}
			info := propFakeUnixFileInfo{
				name:  "entry",
				mode:  mode,
				uid:   uid,
				gid:   gid,
				nlink: nlink,
			}
			err := checkKitEntryPermissions(info, expectDir)
			permAllowed := perm&0o002 == 0 && (perm&0o020 == 0 || (hostStrictUPG && !otherGroup && special == 0))
			wantOK := !foreignOwner && permAllowed && (expectDir || nlink == 1)
			if wantOK && err != nil {
				t.Fatalf("expected checkKitEntryPermissions ok for dir=%v perm=%#o special=%v otherGroup=%v nlink=%d, got %v", expectDir, perm, special, otherGroup, nlink, err)
			}
			if !wantOK && err == nil {
				t.Fatalf("expected checkKitEntryPermissions error for dir=%v perm=%#o special=%v foreign=%v otherGroup=%v nlink=%d", expectDir, perm, special, foreignOwner, otherGroup, nlink)
			}
		})

		// Real filesystem check with hardlink and group/world-writable file via verifyRelativeKitEntry + chmodNoFollowOwned.
		kitDir := t.TempDir()
		resolvedKit, err := filepath.EvalSymlinks(kitDir)
		if err != nil {
			t.Fatal(err)
		}
		var seq atomic.Int64
		rapid.Check(t, func(t *rapid.T) {
			id := strconv.FormatInt(seq.Add(1), 10)
			orig := filepath.Join(kitDir, "orig_"+id)
			hard := filepath.Join(kitDir, "hard_"+id)
			if err := os.WriteFile(orig, []byte("x"), 0o600); err != nil {
				t.Fatalf("write orig: %v", err)
			}
			defer func() { _ = os.Remove(orig) }()
			if err := os.Link(orig, hard); err != nil {
				t.Fatalf("hardlink: %v", err)
			}
			defer func() { _ = os.Remove(hard) }()

			// Hard-linked file must be rejected by verifyRelativeKitEntry.
			if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "orig_"+id, false); err == nil {
				t.Fatalf("expected hard-linked entry to be rejected")
			}

			// chmodNoFollowOwned must not chmod a multi-hardlink file.
			if err := chmodNoFollowOwned(orig, 0o700, 0o400); err != nil {
				t.Fatalf("chmodNoFollowOwned on hardlink returned unexpected error: %v", err)
			}
			if info, err := os.Lstat(orig); err == nil && info.Mode().Perm() == 0o400 {
				t.Fatalf("chmodNoFollowOwned unexpectedly modified multi-hardlink file permissions")
			}

			// Single-link world-writable (or non-UPG group-writable) file must be rejected by
			// verifyRelativeKitEntry, then accepted after chmodNoFollowOwned tightens it to 0o600.
			writable := filepath.Join(kitDir, "w_"+id)
			if err := os.WriteFile(writable, []byte("y"), 0o600); err != nil {
				t.Fatalf("write writable: %v", err)
			}
			defer func() { _ = os.Remove(writable) }()
			badBit := rapid.SampledFrom([]fs.FileMode{0o020, 0o002, 0o022}).Draw(t, "badBit")
			if err := os.Chmod(writable, 0o600|badBit); err != nil {
				t.Fatalf("chmod writable: %v", err)
			}
			wInfo, statErr := os.Lstat(writable)
			if statErr != nil {
				t.Fatalf("lstat writable: %v", statErr)
			}
			wantAllowed := privatefs.HasTrustedUnixWritePermissions(writable, wInfo)
			if badBit&0o002 != 0 && wantAllowed {
				t.Fatalf("world-writable mode %#o must never be trusted", 0o600|badBit)
			}
			_, verifyErr := verifyRelativeKitEntry(kitDir, resolvedKit, "w_"+id, false)
			if wantAllowed && verifyErr != nil {
				t.Fatalf("expected Linux UPG writable (%#o) kit entry to pass, got %v", 0o600|badBit, verifyErr)
			}
			if !wantAllowed && verifyErr == nil {
				t.Fatalf("expected unsafe writable (%#o) kit entry to be rejected", 0o600|badBit)
			}
			if err := chmodNoFollowOwned(writable, 0o700, 0o600); err != nil {
				t.Fatalf("chmodNoFollowOwned regular file failed: %v", err)
			}
			if _, err := verifyRelativeKitEntry(kitDir, resolvedKit, "w_"+id, false); err != nil {
				t.Fatalf("expected tightened entry to pass, got %v", err)
			}
		})
	})
}
