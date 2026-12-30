//go:build windows

package lingercontext

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsPlayground3254RejectsNTFSHardLink(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-win-3254", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")
	if err := os.MkdirAll(filepath.Join(roomDir, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}

	const task3254Key = `["alter_ego","agent-1","task-3254"]`
	alter := applyScoped(t, fixture.store, scopedView("alter-win-3254", task3254Key, alterScope("task-3254", "room-1")))
	taskDir := filepath.Join(alter.WorkspacePath, "playground", "task-3254")

	outsideSecret := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("win-outside-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideDir, "junc-secret.txt"), []byte("win-junc-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	roomJunction := filepath.Join(roomDir, "junction-dir")
	if err := createTestDirectoryLink(outsideDir, roomJunction); err != nil {
		t.Fatalf("createTestDirectoryLink(%s, %s): %v", outsideDir, roomJunction, err)
	}

	roomNormal := filepath.Join(roomDir, "allowed.txt")
	roomNestedNormal := filepath.Join(roomDir, "nested", "allowed.txt")
	taskNormal := filepath.Join(taskDir, "task-allowed.txt")
	for path, body := range map[string]string{
		roomNormal:       "room-single-link",
		roomNestedNormal: "nested-single-link",
		taskNormal:       "task-single-link",
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	roomHardSecret := filepath.Join(roomDir, "hard-secret.txt")
	roomNestedHardSecret := filepath.Join(roomDir, "nested", "hard-secret.txt")
	taskHardSecret := filepath.Join(taskDir, "hard-secret.txt")
	for _, hardTarget := range []string{roomHardSecret, roomNestedHardSecret, taskHardSecret} {
		if err := os.Link(outsideSecret, hardTarget); err != nil {
			t.Fatalf("os.Link(%s, %s): %v", outsideSecret, hardTarget, err)
		}
	}

	// Prove the test fixture actually created real NTFS hard links (NumberOfLinks > 1).
	verifyHandle, err := os.Open(roomHardSecret)
	if err != nil {
		t.Fatal(err)
	}
	state, err := inspectWindowsFileLinkState(verifyHandle, defaultWindowsFileLinkQuery)
	_ = verifyHandle.Close()
	if err != nil {
		t.Fatalf("inspectWindowsFileLinkState(hard-secret.txt): %v", err)
	}
	if state.linkCount < 2 {
		t.Fatalf("NTFS hard link reported NumberOfLinks=%d, want >= 2", state.linkCount)
	}

	// Normal single-link files remain allowed across Meta Room and Task folders.
	roomFolder := PlaygroundFolder{RoomID: "room-1"}
	taskFolder := PlaygroundFolder{TaskID: "task-3254", OriginRoomID: "room-1"}
	for _, tc := range []struct {
		dir      string
		folder   PlaygroundFolder
		relative string
		want     string
	}{
		{roomDir, roomFolder, "allowed.txt", "room-single-link"},
		{roomDir, roomFolder, "nested/allowed.txt", "nested-single-link"},
		{taskDir, taskFolder, "task-allowed.txt", "task-single-link"},
	} {
		opened, err := openPlaygroundPath(tc.dir, tc.relative)
		if err != nil {
			t.Fatalf("openPlaygroundPath(%q) = %v, want nil", tc.relative, err)
		}
		_ = opened.Close()

		f, _, err := fixture.store.OpenPlaygroundFile(t.Context(), "tenant-1", "agent-1", tc.folder, tc.relative)
		if err != nil {
			t.Fatalf("OpenPlaygroundFile(%q) = %v, want nil", tc.relative, err)
		}
		_ = f.Close()

		if got := readWholePlaygroundFile(t, fixture.store, tc.folder, tc.relative); string(got) != tc.want {
			t.Fatalf("ReadPlayground(%q) = %q, want %q", tc.relative, got, tc.want)
		}
	}

	// Real NTFS hard links must be rejected by openPlaygroundPath,
	// OpenPlaygroundFile, ReadPlayground, and PlaygroundFilePath.
	for _, tc := range []struct {
		dir      string
		folder   PlaygroundFolder
		relative string
	}{
		{roomDir, roomFolder, "hard-secret.txt"},
		{roomDir, roomFolder, "nested/hard-secret.txt"},
		{taskDir, taskFolder, "hard-secret.txt"},
	} {
		if f, err := openPlaygroundPath(tc.dir, tc.relative); !errors.Is(err, ErrPlaygroundNotFile) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("openPlaygroundPath(%q) = %v, want ErrPlaygroundNotFile", tc.relative, err)
		}
		if f, _, err := fixture.store.OpenPlaygroundFile(t.Context(), "tenant-1", "agent-1", tc.folder, tc.relative); !errors.Is(err, ErrPlaygroundNotFile) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("OpenPlaygroundFile(%q) = %v, want ErrPlaygroundNotFile", tc.relative, err)
		}
		if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", tc.folder, tc.relative, 0, 64); !errors.Is(err, ErrPlaygroundNotFile) {
			t.Fatalf("ReadPlayground(%q) = %v, want ErrPlaygroundNotFile", tc.relative, err)
		}
		if _, err := fixture.store.PlaygroundFilePath(t.Context(), "tenant-1", "agent-1", tc.folder, tc.relative); !errors.Is(err, ErrPlaygroundNotFile) {
			t.Fatalf("PlaygroundFilePath(%q) = %v, want ErrPlaygroundNotFile", tc.relative, err)
		}
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", tc.folder, tc.relative); !errors.Is(err, ErrPlaygroundNotFolder) {
			t.Fatalf("ListPlayground(%q) = %v, want ErrPlaygroundNotFolder", tc.relative, err)
		}
	}

	// ListPlayground must omit NTFS hard links and directory junctions from
	// both files and total across room root, nested dir, and task folder,
	// while keeping normal single-link files and real directories.
	listedRoom, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "")
	if err != nil {
		t.Fatalf("ListPlayground(room root): %v", err)
	}
	assertPlaygroundListMatches(t, listedRoom, 2, map[string]struct {
		dir  bool
		size int64
	}{
		"allowed.txt": {dir: false, size: int64(len("room-single-link"))},
		"nested":      {dir: true},
	})

	listedNested, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "nested")
	if err != nil {
		t.Fatalf("ListPlayground(room nested): %v", err)
	}
	assertPlaygroundListMatches(t, listedNested, 1, map[string]struct {
		dir  bool
		size int64
	}{
		"allowed.txt": {dir: false, size: int64(len("nested-single-link"))},
	})

	listedTask, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", taskFolder, "")
	if err != nil {
		t.Fatalf("ListPlayground(task root): %v", err)
	}
	assertPlaygroundListMatches(t, listedTask, 1, map[string]struct {
		dir  bool
		size int64
	}{
		"task-allowed.txt": {dir: false, size: int64(len("task-single-link"))},
	})

	if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "junction-dir"); !errors.Is(err, ErrPlaygroundPath) {
		t.Fatalf("ListPlayground(junction-dir) = %v, want ErrPlaygroundPath", err)
	}
	if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "junction-dir/junc-secret.txt", 0, 64); !errors.Is(err, ErrPlaygroundPath) {
		t.Fatalf("ReadPlayground(junction-dir/junc-secret.txt) = %v, want ErrPlaygroundPath", err)
	}

	// Directories have NumberOfLinks == 1 on NTFS but must still be rejected by singleLinkFile.
	dirHandle, err := os.Open(roomDir)
	if err != nil {
		t.Fatal(err)
	}
	dirAccepted := singleLinkFile(dirHandle)
	_ = dirHandle.Close()
	if dirAccepted {
		t.Fatal("singleLinkFile accepted Windows directory handle")
	}

	// Repeated ListPlayground calls must leak 0 Win32 handles: NTFS refuses
	// os.Remove on any file or junction that still has an open handle.
	for i := 0; i < 32; i++ {
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, ""); err != nil {
			t.Fatalf("repeat ListPlayground(room, iter=%d): %v", i, err)
		}
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "nested"); err != nil {
			t.Fatalf("repeat ListPlayground(nested, iter=%d): %v", i, err)
		}
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", taskFolder, ""); err != nil {
			t.Fatalf("repeat ListPlayground(task, iter=%d): %v", i, err)
		}
	}
	for _, removable := range []string{
		roomHardSecret,
		roomNestedHardSecret,
		taskHardSecret,
		roomNormal,
		roomNestedNormal,
		taskNormal,
		roomJunction,
	} {
		if err := os.Remove(removable); err != nil {
			t.Fatalf("os.Remove(%s) failed after ListPlayground (possible Win32 handle leak): %v", removable, err)
		}
	}
}

func TestWindowsPlayground3319RejectsReservedDeviceNames(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-win-3319-dos", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")
	if err := os.MkdirAll(filepath.Join(roomDir, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	folder := PlaygroundFolder{RoomID: "room-1"}

	for _, bad := range []string{
		"con .txt",
		"nul .txt",
		"aux .txt",
		"prn .txt",
		"com0 .txt",
		"com1 .txt",
		"lpt0 .txt",
		"lpt1 .txt",
		"CONIN",
		"CONOUT",
		"CONIN$",
		"CONOUT$",
		"COM0",
		"LPT0",
		"COM\u00b9.txt",
		"LPT\u00b3 .txt",
		"con ",
		"foo.",
		"nested/con .txt",
	} {
		if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, bad, 0, 32); !errors.Is(err, ErrPlaygroundPath) {
			t.Fatalf("ReadPlayground(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, bad); !errors.Is(err, ErrPlaygroundPath) {
			t.Fatalf("ListPlayground(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
		if f, _, err := fixture.store.OpenPlaygroundFile(t.Context(), "tenant-1", "agent-1", folder, bad); !errors.Is(err, ErrPlaygroundPath) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("OpenPlaygroundFile(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
		if _, err := fixture.store.PlaygroundFilePath(t.Context(), "tenant-1", "agent-1", folder, bad); !errors.Is(err, ErrPlaygroundPath) {
			t.Fatalf("PlaygroundFilePath(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
	}

	for _, allowed := range []string{
		"console.txt",
		"config.yaml",
		"community.md",
		"aux_notes.txt",
		"normal.txt",
	} {
		body := "allowed:" + allowed
		if err := os.WriteFile(filepath.Join(roomDir, allowed), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := readWholePlaygroundFile(t, fixture.store, folder, allowed); string(got) != body {
			t.Fatalf("ReadPlayground(%q) = %q, want %q", allowed, got, body)
		}
	}
}

func TestWindowsInspectHandleLinkStateFailClosed(t *testing.T) {
	probePath := filepath.Join(t.TempDir(), "probe.txt")
	if err := os.WriteFile(probePath, []byte("probe"), 0o600); err != nil {
		t.Fatal(err)
	}
	probe, err := os.Open(probePath)
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()

	const syntheticHandle = windows.Handle(0x1234)
	cases := []struct {
		name   string
		handle windows.Handle
		query  windowsFileLinkQuery
		want   bool
	}{
		{
			name:   "regular disk file with single link",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_ARCHIVE
					info.NumberOfLinks = 1
					return nil
				},
			},
			want: true,
		},
		{
			name:   "hard-linked file (NumberOfLinks == 2)",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_ARCHIVE
					info.NumberOfLinks = 2
					return nil
				},
			},
			want: false,
		},
		{
			name:   "zero-link file (NumberOfLinks == 0)",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_NORMAL
					info.NumberOfLinks = 0
					return nil
				},
			},
			want: false,
		},
		{
			name:   "reparse point rejected even when NumberOfLinks == 1",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_REPARSE_POINT
					info.NumberOfLinks = 1
					return nil
				},
			},
			want: false,
		},
		{
			name:   "directory rejected even when NumberOfLinks == 1",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_DIRECTORY
					info.NumberOfLinks = 1
					return nil
				},
			},
			want: false,
		},
		{
			name:   "device attribute rejected",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_DEVICE
					info.NumberOfLinks = 1
					return nil
				},
			},
			want: false,
		},
		{
			name:   "pipe file type rejected",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_PIPE, nil },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.FileAttributes = windows.FILE_ATTRIBUTE_NORMAL
					info.NumberOfLinks = 1
					return nil
				},
			},
			want: false,
		},
		{
			name:   "GetFileType error fails closed",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return 0, windows.ERROR_INVALID_HANDLE },
				getFileInfo: func(_ windows.Handle, info *windows.ByHandleFileInformation) error {
					info.NumberOfLinks = 1
					return nil
				},
			},
			want: false,
		},
		{
			name:   "GetFileInformationByHandle error fails closed",
			handle: syntheticHandle,
			query: windowsFileLinkQuery{
				getFileType: func(windows.Handle) (uint32, error) { return windows.FILE_TYPE_DISK, nil },
				getFileInfo: func(windows.Handle, *windows.ByHandleFileInformation) error {
					return windows.ERROR_ACCESS_DENIED
				},
			},
			want: false,
		},
		{
			name:   "zero handle fails closed",
			handle: 0,
			query:  defaultWindowsFileLinkQuery,
			want:   false,
		},
		{
			name:   "InvalidHandle fails closed",
			handle: windows.InvalidHandle,
			query:  defaultWindowsFileLinkQuery,
			want:   false,
		},
		{
			name:   "nil query callbacks fail closed",
			handle: syntheticHandle,
			query:  windowsFileLinkQuery{},
			want:   false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state, err := inspectWindowsHandleLinkState(tc.handle, tc.query)
			if got := isSingleLinkFileState(state, err); got != tc.want {
				t.Fatalf("isSingleLinkFileState(%+v, %v) = %v, want %v", state, err, got, tc.want)
			}
			if tc.handle == syntheticHandle && tc.query.getFileType != nil && tc.query.getFileInfo != nil {
				gotFile := checkSingleLinkFile(probe, func(f *os.File) (openFileLinkState, error) {
					return inspectWindowsFileLinkState(f, tc.query)
				})
				if gotFile != tc.want {
					t.Fatalf("checkSingleLinkFile(probe, %s) = %v, want %v", tc.name, gotFile, tc.want)
				}
			}
		})
	}

	if _, err := inspectWindowsFileLinkState(nil, defaultWindowsFileLinkQuery); err == nil {
		t.Fatal("inspectWindowsFileLinkState(nil) unexpectedly succeeded")
	}
	if _, err := inspectWindowsFileLinkState(probe, windowsFileLinkQuery{}); err == nil {
		t.Fatal("inspectWindowsFileLinkState with empty query unexpectedly succeeded")
	}
}
