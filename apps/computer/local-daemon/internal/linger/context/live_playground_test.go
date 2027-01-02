package lingercontext

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
)

func readWholePlaygroundFile(t *testing.T, store *ViewStore, folder PlaygroundFolder, relative string) []byte {
	t.Helper()
	var recovered []byte
	var offset int64
	for {
		result, err := store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, relative, offset, MaxPlaygroundReadBytes)
		if err != nil {
			t.Fatal(err)
		}
		encoded := result["data_base64"].(string)
		if len(encoded) > 256*1024 {
			t.Fatalf("one read is %d base64 characters, over the Runner Gateway string limit", len(encoded))
		}
		chunk, err := base64.StdEncoding.DecodeString(encoded)
		if err != nil {
			t.Fatal(err)
		}
		recovered = append(recovered, chunk...)
		offset = result["next_offset"].(int64)
		if result["eof"] == true {
			return recovered
		}
	}
}

func TestLivePlaygroundReadsTaskOutputWithoutMetaMountAndRejectsOtherScopes(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	alter := applyScoped(t, fixture.store, scopedView("alter-1", testAlterKey, alterScope("task-1", "room-1")))
	content := bytes.Repeat([]byte("output"), 100000)
	taskDir := filepath.Join(alter.WorkspacePath, "playground", "task-1")
	if err := os.WriteFile(filepath.Join(taskDir, "report.txt"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := fixture.store.Close(); err != nil {
		t.Fatal(err)
	}
	fixture.reopen(t)
	folder := PlaygroundFolder{TaskID: "task-1", OriginRoomID: "room-1"}
	if !bytes.Equal(readWholePlaygroundFile(t, fixture.store, folder, "report.txt"), content) {
		t.Fatal("Live did not read the actual Task output")
	}
	listed, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, "")
	if err != nil {
		t.Fatal(err)
	}
	files := listed["files"].([]map[string]any)
	if len(files) != 1 || files[0]["name"] != "report.txt" || files[0]["size"] != int64(len(content)) || files[0]["directory"] != false {
		t.Fatalf("list=%v", listed)
	}
	for _, wrong := range []struct {
		tenant, agent string
		folder        PlaygroundFolder
	}{
		{"other", "agent-1", folder},
		{"tenant-1", "other", folder},
		{"tenant-1", "agent-1", PlaygroundFolder{TaskID: "task-1", OriginRoomID: "other"}},
		{"tenant-1", "agent-1", PlaygroundFolder{TaskID: "task-2", OriginRoomID: "room-1"}},
		{"tenant-1", "agent-1", PlaygroundFolder{TaskID: "task-1", OriginRoomID: "room-1", RoomID: "room-1"}},
	} {
		if _, err := fixture.store.ReadPlayground(t.Context(), wrong.tenant, wrong.agent, wrong.folder, "report.txt", 0, 10); !errors.Is(err, ErrPlaygroundFolder) {
			t.Fatalf("cross-scope read %+v = %v", wrong, err)
		}
	}
	outside := filepath.Join(t.TempDir(), "secret")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := createTestFileLink(t, outside, filepath.Join(taskDir, "link")); err != nil {
		t.Fatal(err)
	}
	for _, filename := range []string{"../secret", outside, "link"} {
		if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, filename, 0, 10); err == nil {
			t.Fatalf("unsafe path accepted: %s", filename)
		}
	}
	if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, "report.txt", 0, MaxPlaygroundReadBytes+1); !errors.Is(err, ErrPlaygroundPath) {
		t.Fatalf("an over-limit read = %v", err)
	}
	if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, "missing.txt", 0, 10); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("a missing file = %v", err)
	}
}

func TestLivePlaygroundReadsTheMetaRoomFolder(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-1", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")
	if err := os.MkdirAll(filepath.Join(roomDir, "drafts"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roomDir, "drafts", "note.md"), []byte("# Note"), 0o600); err != nil {
		t.Fatal(err)
	}
	folder := PlaygroundFolder{RoomID: "room-1"}
	listed, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, "")
	if err != nil {
		t.Fatal(err)
	}
	if files := listed["files"].([]map[string]any); len(files) != 1 || files[0]["name"] != "drafts" || files[0]["directory"] != true {
		t.Fatalf("list=%v", listed)
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "drafts/note.md"); string(got) != "# Note" {
		t.Fatalf("read=%q", got)
	}
	if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, "drafts/note.md"); !errors.Is(err, ErrPlaygroundNotFolder) {
		t.Fatalf("listing a file = %v", err)
	}
	if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, "drafts", 0, 10); !errors.Is(err, ErrPlaygroundNotFile) {
		t.Fatalf("reading a folder = %v", err)
	}
	for _, wrong := range []struct {
		tenant, agent, room string
	}{{"other", "agent-1", "room-1"}, {"tenant-1", "agent-2", "room-1"}, {"tenant-1", "agent-1", "room-2"}} {
		if _, err := fixture.store.ListPlayground(t.Context(), wrong.tenant, wrong.agent, PlaygroundFolder{RoomID: wrong.room}, ""); !errors.Is(err, ErrPlaygroundFolder) {
			t.Fatalf("another Room folder %+v = %v", wrong, err)
		}
	}
}

func TestLivePlaygroundReadsCrossSpecialistDelegatedTaskForCoordinatorOnly(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	specScope := &SharedTaskScope{
		Version:      1,
		TenantID:     "tenant-1",
		AgentID:      "agent-1",
		OriginRoomID: "room-1",
		Role:         "alter_ego",
		TaskID:       "workitem_spec_live",
	}
	alter := applyScoped(t, fixture.store, scopedViewForAgent("spec-live", "tenant-1", "agent-specialist",
		`["alter_ego","agent-specialist","workitem_spec_live"]`, specScope))
	if err := os.WriteFile(filepath.Join(alter.WorkspacePath, "playground", "workitem_spec_live", "summary.md"), []byte("specialist output"), 0o600); err != nil {
		t.Fatal(err)
	}
	folder := PlaygroundFolder{TaskID: "workitem_spec_live", OriginRoomID: "room-1"}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "summary.md"); string(got) != "specialist output" {
		t.Fatalf("coordinator read = %q", got)
	}
	for _, wrong := range []struct {
		tenant, agent string
		folder        PlaygroundFolder
	}{
		{"tenant-1", "agent-specialist", folder},
		{"tenant-1", "agent-other", folder},
		{"tenant-2", "agent-1", folder},
		{"tenant-1", "agent-1", PlaygroundFolder{TaskID: "workitem_spec_live", OriginRoomID: "room-2"}},
	} {
		if _, err := fixture.store.ReadPlayground(t.Context(), wrong.tenant, wrong.agent, wrong.folder, "summary.md", 0, 32); !errors.Is(err, ErrPlaygroundFolder) {
			t.Fatalf("unauthorized cross-specialist read %+v = %v, want ErrPlaygroundFolder", wrong, err)
		}
	}
}

func TestLivePlaygroundNestedPathsAndFailClosedTraversal(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-nested", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")

	if err := os.MkdirAll(filepath.Join(roomDir, "drafts"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(roomDir, "a", "b"), 0o700); err != nil {
		t.Fatal(err)
	}
	notePath := filepath.Join(roomDir, "drafts", "note.md")
	deepPath := filepath.Join(roomDir, "a", "b", "c.txt")
	if err := os.WriteFile(notePath, []byte("# Initial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(deepPath, []byte("deep payload"), 0o600); err != nil {
		t.Fatal(err)
	}

	folder := PlaygroundFolder{RoomID: "room-1"}

	// Nested reads and PlaygroundFilePath resolution.
	if got := readWholePlaygroundFile(t, fixture.store, folder, "drafts/note.md"); string(got) != "# Initial" {
		t.Fatalf("read drafts/note.md = %q, want %q", got, "# Initial")
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "a/b/c.txt"); string(got) != "deep payload" {
		t.Fatalf("read a/b/c.txt = %q, want %q", got, "deep payload")
	}
	resolvedNote, err := fixture.store.PlaygroundFilePath(t.Context(), "tenant-1", "agent-1", folder, "drafts/note.md")
	if err != nil {
		t.Fatalf("PlaygroundFilePath(drafts/note.md): %v", err)
	}
	if resolvedNote != notePath {
		t.Fatalf("PlaygroundFilePath(drafts/note.md) = %q, want %q", resolvedNote, notePath)
	}

	// Updating a nested file through its resolved path is reflected on subsequent reads.
	if err := os.WriteFile(resolvedNote, []byte("# Updated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "drafts/note.md"); string(got) != "# Updated" {
		t.Fatalf("read updated drafts/note.md = %q, want %q", got, "# Updated")
	}

	// Nested directory listings (with and without trailing slash).
	for _, dirRel := range []string{"drafts", "drafts/", "a", "a/b"} {
		listed, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, dirRel)
		if err != nil {
			t.Fatalf("ListPlayground(%q): %v", dirRel, err)
		}
		files := listed["files"].([]map[string]any)
		if len(files) != 1 {
			t.Fatalf("ListPlayground(%q) = %v, want 1 entry", dirRel, listed)
		}
	}
	deepList, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, "a/b")
	if err != nil {
		t.Fatalf("ListPlayground(a/b): %v", err)
	}
	deepFiles := deepList["files"].([]map[string]any)
	if len(deepFiles) != 1 || deepFiles[0]["name"] != "c.txt" || deepFiles[0]["directory"] != false {
		t.Fatalf("ListPlayground(a/b) = %v", deepList)
	}

	// Plant decoy relative files matching rooted/drive-prefixed paths inside the
	// playground root to prove rejection happens before trimming or joining.
	if err := os.MkdirAll(filepath.Join(roomDir, "etc"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roomDir, "etc", "passwd"), []byte("decoy-passwd"), 0o600); err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" {
		if err := os.MkdirAll(filepath.Join(roomDir, "C:"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(roomDir, "C:", "Windows"), []byte("decoy-win"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(roomDir, "C:foo"), []byte("decoy-drive-rel"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Fail-closed rejection of rooted, drive-prefixed, backslash, and traversal inputs on all OSes.
	for _, bad := range []string{
		`/`,
		`/etc/passwd`,
		`/drafts/note.md`,
		`//server/share`,
		`C:/Windows`,
		`c:/Windows`,
		`C:\Windows`,
		`C:foo`,
		`foo\bar`,
		`drafts\note.md`,
		`a\b\c.txt`,
		`..\secret`,
		`drafts\..\secret`,
		`\`,
		`..`,
		`../escape`,
		`../secret`,
		`drafts/../../secret`,
	} {
		if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, bad, 0, 16); !errors.Is(err, ErrPlaygroundPath) {
			t.Fatalf("ReadPlayground(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, bad); !errors.Is(err, ErrPlaygroundPath) {
			t.Fatalf("ListPlayground(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
		if _, err := fixture.store.PlaygroundFilePath(t.Context(), "tenant-1", "agent-1", folder, bad); !errors.Is(err, ErrPlaygroundPath) {
			t.Fatalf("PlaygroundFilePath(%q) = %v, want ErrPlaygroundPath", bad, err)
		}
	}
}

func TestLivePlaygroundRejectsInteriorParentTraversalAndSymlinkHardLinkBypass(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-interior-dotdot", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")

	for _, dir := range []string{
		filepath.Join(roomDir, "sub", "dir"),
		filepath.Join(roomDir, "other", "nested"),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(roomDir, "other", "secret.txt"), []byte("internal-nlink1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roomDir, "sub", "dir", "ok.txt"), []byte("legit"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Plant an outside secret file and hard-link sub/secret.txt to it so any
	// lexical-vs-kernel divergence via interior ".." would bypass singleLinkFile.
	outsideSecret := filepath.Join(t.TempDir(), "outside-secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("outside-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	subSecret := filepath.Join(roomDir, "sub", "secret.txt")
	if linkErr := os.Link(outsideSecret, subSecret); linkErr != nil {
		if err := os.WriteFile(subSecret, []byte("fallback-secret"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	if runtime.GOOS != "windows" {
		if err := os.Symlink(filepath.Join("..", "other", "nested"), filepath.Join(roomDir, "sub", "link")); err != nil {
			t.Fatal(err)
		}
	}

	folder := PlaygroundFolder{RoomID: "room-1"}

	// Legitimate canonical paths without ".." continue to succeed.
	if got := readWholePlaygroundFile(t, fixture.store, folder, "other/secret.txt"); string(got) != "internal-nlink1" {
		t.Fatalf("read other/secret.txt = %q", got)
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "sub/dir/ok.txt"); string(got) != "legit" {
		t.Fatalf("read sub/dir/ok.txt = %q", got)
	}

	// Any interior or bare ".." segment must fail closed with ErrPlaygroundPath
	// across ReadPlayground, ListPlayground, OpenPlaygroundFile, and PlaygroundFilePath.
	for _, bad := range []string{
		"sub/link/../secret.txt",
		"sub/link/..",
		"sub/dir/../secret.txt",
		"sub/dir/..",
		"sub/dir/../dir/ok.txt",
		"..",
	} {
		if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, bad, 0, 64); !errors.Is(err, ErrPlaygroundPath) {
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
}

func TestCheckSingleLinkFileEvaluatesLinkStateFailClosed(t *testing.T) {
	probePath := filepath.Join(t.TempDir(), "probe.txt")
	if err := os.WriteFile(probePath, []byte("probe"), 0o600); err != nil {
		t.Fatal(err)
	}
	probe, err := os.Open(probePath)
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()

	if checkSingleLinkFile(nil, func(*os.File) (openFileLinkState, error) {
		return openFileLinkState{regular: true, linkCount: 1}, nil
	}) {
		t.Fatal("checkSingleLinkFile accepted nil *os.File")
	}
	if checkSingleLinkFile(probe, nil) {
		t.Fatal("checkSingleLinkFile accepted nil inspector")
	}

	cases := []struct {
		name  string
		state openFileLinkState
		err   error
		want  bool
	}{
		{
			name:  "regular single-link file",
			state: openFileLinkState{regular: true, reparsePoint: false, linkCount: 1},
			want:  true,
		},
		{
			name:  "hard-linked file (2 links)",
			state: openFileLinkState{regular: true, reparsePoint: false, linkCount: 2},
			want:  false,
		},
		{
			name:  "zero-link file",
			state: openFileLinkState{regular: true, reparsePoint: false, linkCount: 0},
			want:  false,
		},
		{
			name:  "reparse point",
			state: openFileLinkState{regular: true, reparsePoint: true, linkCount: 1},
			want:  false,
		},
		{
			name:  "non-regular entry",
			state: openFileLinkState{regular: false, reparsePoint: false, linkCount: 1},
			want:  false,
		},
		{
			name:  "query error fails closed",
			state: openFileLinkState{regular: true, reparsePoint: false, linkCount: 1},
			err:   errors.New("metadata query failed"),
			want:  false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := checkSingleLinkFile(probe, func(*os.File) (openFileLinkState, error) {
				return tc.state, tc.err
			})
			if got != tc.want {
				t.Fatalf("checkSingleLinkFile(%s) = %v, want %v", tc.name, got, tc.want)
			}
		})
	}
}

func TestSingleLinkFileAndPlaygroundRejectHardLinks(t *testing.T) {
	if singleLinkFile(nil) {
		t.Fatal("singleLinkFile(nil) = true, want false")
	}

	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-hardlink", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")
	if err := os.MkdirAll(filepath.Join(roomDir, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}

	normalPath := filepath.Join(roomDir, "normal.txt")
	nestedNormalPath := filepath.Join(roomDir, "sub", "normal.txt")
	if err := os.WriteFile(normalPath, []byte("normal-payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(nestedNormalPath, []byte("nested-normal"), 0o600); err != nil {
		t.Fatal(err)
	}

	outsideSecret := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("outside-secret-payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	hardTop := filepath.Join(roomDir, "hard-secret.txt")
	hardNested := filepath.Join(roomDir, "sub", "hard-secret.txt")
	if err := os.Link(outsideSecret, hardTop); err != nil {
		t.Fatalf("os.Link(%s, %s): %v", outsideSecret, hardTop, err)
	}
	if err := os.Link(outsideSecret, hardNested); err != nil {
		t.Fatalf("os.Link(%s, %s): %v", outsideSecret, hardNested, err)
	}

	normalFile, err := os.Open(normalPath)
	if err != nil {
		t.Fatal(err)
	}
	if !singleLinkFile(normalFile) {
		_ = normalFile.Close()
		t.Fatal("singleLinkFile rejected normal single-link file")
	}
	if err := normalFile.Close(); err != nil {
		t.Fatal(err)
	}
	if singleLinkFile(normalFile) {
		t.Fatal("singleLinkFile accepted closed *os.File")
	}

	dirFile, err := os.Open(roomDir)
	if err != nil {
		t.Fatal(err)
	}
	dirAccepted := singleLinkFile(dirFile)
	_ = dirFile.Close()
	if dirAccepted {
		t.Fatal("singleLinkFile accepted directory handle")
	}

	hardFile, err := os.Open(hardTop)
	if err != nil {
		t.Fatal(err)
	}
	hardAccepted := singleLinkFile(hardFile)
	_ = hardFile.Close()
	if hardAccepted {
		t.Fatal("singleLinkFile accepted hard-linked file")
	}

	folder := PlaygroundFolder{RoomID: "room-1"}

	for _, okRel := range []string{"normal.txt", "sub/normal.txt"} {
		f, err := openPlaygroundPath(roomDir, okRel)
		if err != nil {
			t.Fatalf("openPlaygroundPath(%q) = %v, want nil", okRel, err)
		}
		_ = f.Close()
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "normal.txt"); string(got) != "normal-payload" {
		t.Fatalf("ReadPlayground(normal.txt) = %q", got)
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "sub/normal.txt"); string(got) != "nested-normal" {
		t.Fatalf("ReadPlayground(sub/normal.txt) = %q", got)
	}

	for _, hardRel := range []string{"hard-secret.txt", "sub/hard-secret.txt"} {
		if f, err := openPlaygroundPath(roomDir, hardRel); !errors.Is(err, ErrPlaygroundNotFile) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("openPlaygroundPath(%q) = %v, want ErrPlaygroundNotFile", hardRel, err)
		}
		if f, _, err := fixture.store.OpenPlaygroundFile(t.Context(), "tenant-1", "agent-1", folder, hardRel); !errors.Is(err, ErrPlaygroundNotFile) {
			if f != nil {
				_ = f.Close()
			}
			t.Fatalf("OpenPlaygroundFile(%q) = %v, want ErrPlaygroundNotFile", hardRel, err)
		}
		if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, hardRel, 0, 64); !errors.Is(err, ErrPlaygroundNotFile) {
			t.Fatalf("ReadPlayground(%q) = %v, want ErrPlaygroundNotFile", hardRel, err)
		}
		if _, err := fixture.store.PlaygroundFilePath(t.Context(), "tenant-1", "agent-1", folder, hardRel); !errors.Is(err, ErrPlaygroundNotFile) {
			t.Fatalf("PlaygroundFilePath(%q) = %v, want ErrPlaygroundNotFile", hardRel, err)
		}
		if _, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", folder, hardRel); !errors.Is(err, ErrPlaygroundNotFolder) {
			t.Fatalf("ListPlayground(%q) = %v, want ErrPlaygroundNotFolder", hardRel, err)
		}
	}

	// Removing all other links restores NumberOfLinks == 1 so the remaining
	// file becomes readable; adding another link rejects it again immediately.
	if err := os.Remove(outsideSecret); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(hardNested); err != nil {
		t.Fatal(err)
	}
	if got := readWholePlaygroundFile(t, fixture.store, folder, "hard-secret.txt"); string(got) != "outside-secret-payload" {
		t.Fatalf("ReadPlayground(unlinked hard-secret.txt) = %q", got)
	}
	if err := os.Link(hardTop, outsideSecret); err != nil {
		t.Fatal(err)
	}
	if _, err := fixture.store.ReadPlayground(t.Context(), "tenant-1", "agent-1", folder, "hard-secret.txt", 0, 64); !errors.Is(err, ErrPlaygroundNotFile) {
		t.Fatalf("ReadPlayground(re-linked hard-secret.txt) = %v, want ErrPlaygroundNotFile", err)
	}
}

func assertPlaygroundListMatches(t *testing.T, listed map[string]any, wantTotal int, wantFiles map[string]struct {
	dir  bool
	size int64
}) {
	t.Helper()
	gotTotal, ok := listed["total"].(int)
	if !ok || gotTotal != wantTotal {
		t.Fatalf("list total = %v (%T), want %d (full=%v)", listed["total"], listed["total"], wantTotal, listed)
	}
	files, ok := listed["files"].([]map[string]any)
	if !ok {
		t.Fatalf("list files has unexpected type %T", listed["files"])
	}
	if len(files) != len(wantFiles) {
		t.Fatalf("list files = %v (len %d), want %d entries", files, len(files), len(wantFiles))
	}
	seen := make(map[string]bool, len(files))
	for _, item := range files {
		name, _ := item["name"].(string)
		want, expected := wantFiles[name]
		if !expected {
			t.Fatalf("unexpected entry %q exposed in ListPlayground: %v", name, item)
		}
		if seen[name] {
			t.Fatalf("duplicate entry %q in ListPlayground", name)
		}
		seen[name] = true
		gotDir, _ := item["directory"].(bool)
		if gotDir != want.dir {
			t.Fatalf("entry %q directory = %v, want %v", name, gotDir, want.dir)
		}
		modNS, _ := item["modified_ns"].(string)
		if _, err := strconv.ParseInt(modNS, 10, 64); err != nil {
			t.Fatalf("entry %q modified_ns = %q, parse err = %v", name, modNS, err)
		}
		if want.dir {
			if _, hasSize := item["size"]; hasSize {
				t.Fatalf("directory entry %q unexpectedly included size: %v", name, item)
			}
		} else {
			gotSize, ok := item["size"].(int64)
			if !ok || gotSize != want.size {
				t.Fatalf("file entry %q size = %v (%T), want %d", name, item["size"], item["size"], want.size)
			}
		}
	}
}

func TestListPlaygroundOmitsHardLinksAndLeaksZeroFDs(t *testing.T) {
	fixture := openSharedTaskFixture(t)
	meta := applyScoped(t, fixture.store, scopedView("meta-list-hardlink", testMetaKey, metaScope()))
	roomDir := filepath.Join(meta.WorkspacePath, "playground", "room-1")
	if err := os.MkdirAll(filepath.Join(roomDir, "nested"), 0o700); err != nil {
		t.Fatal(err)
	}
	alter := applyScoped(t, fixture.store, scopedView("alter-list-hardlink", testAlterKey, alterScope("task-1", "room-1")))
	taskDir := filepath.Join(alter.WorkspacePath, "playground", "task-1")

	outsideSecret := filepath.Join(t.TempDir(), "outside-secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("top-secret-metadata-oracle"), 0o600); err != nil {
		t.Fatal(err)
	}

	roomNormal := filepath.Join(roomDir, "normal.txt")
	nestedNormal := filepath.Join(roomDir, "nested", "child.txt")
	taskNormal := filepath.Join(taskDir, "task-normal.txt")
	for path, body := range map[string]string{
		roomNormal:   "room-normal",
		nestedNormal: "nested-normal",
		taskNormal:   "task-normal-body",
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	roomHard := filepath.Join(roomDir, "hard-secret.txt")
	nestedHard := filepath.Join(roomDir, "nested", "hard-child.txt")
	taskHard := filepath.Join(taskDir, "task-hard-secret.txt")
	for _, dst := range []string{roomHard, nestedHard, taskHard} {
		if err := os.Link(outsideSecret, dst); err != nil {
			t.Fatalf("os.Link(%s, %s): %v", outsideSecret, dst, err)
		}
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideSecret, filepath.Join(roomDir, "sym-secret.txt")); err != nil {
			t.Fatal(err)
		}
	}

	roomFolder := PlaygroundFolder{RoomID: "room-1"}
	taskFolder := PlaygroundFolder{TaskID: "task-1", OriginRoomID: "room-1"}

	// Root room listing omits hardlink and symlink from both files and total.
	listedRoot, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "")
	if err != nil {
		t.Fatalf("ListPlayground(room root): %v", err)
	}
	assertPlaygroundListMatches(t, listedRoot, 2, map[string]struct {
		dir  bool
		size int64
	}{
		"normal.txt": {dir: false, size: int64(len("room-normal"))},
		"nested":     {dir: true},
	})

	// Nested listing omits nested hardlink from both files and total.
	listedNested, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "nested")
	if err != nil {
		t.Fatalf("ListPlayground(nested): %v", err)
	}
	assertPlaygroundListMatches(t, listedNested, 1, map[string]struct {
		dir  bool
		size int64
	}{
		"child.txt": {dir: false, size: int64(len("nested-normal"))},
	})

	// Task folder listing omits task hardlink from both files and total.
	listedTask, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", taskFolder, "")
	if err != nil {
		t.Fatalf("ListPlayground(task root): %v", err)
	}
	assertPlaygroundListMatches(t, listedTask, 1, map[string]struct {
		dir  bool
		size int64
	}{
		"task-normal.txt": {dir: false, size: int64(len("task-normal-body"))},
	})

	// Removing all other links restores Nlink == 1 so the remaining file appears;
	// adding a second link hides it again immediately.
	if err := os.Remove(outsideSecret); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(nestedHard); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(taskHard); err != nil {
		t.Fatal(err)
	}
	listedAfterUnlink, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "")
	if err != nil {
		t.Fatalf("ListPlayground(after unlink): %v", err)
	}
	assertPlaygroundListMatches(t, listedAfterUnlink, 3, map[string]struct {
		dir  bool
		size int64
	}{
		"normal.txt":      {dir: false, size: int64(len("room-normal"))},
		"hard-secret.txt": {dir: false, size: int64(len("top-secret-metadata-oracle"))},
		"nested":          {dir: true},
	})
	if err := os.Link(roomHard, outsideSecret); err != nil {
		t.Fatal(err)
	}
	listedAfterRelink, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "")
	if err != nil {
		t.Fatalf("ListPlayground(after relink): %v", err)
	}
	assertPlaygroundListMatches(t, listedAfterRelink, 2, map[string]struct {
		dir  bool
		size int64
	}{
		"normal.txt": {dir: false, size: int64(len("room-normal"))},
		"nested":     {dir: true},
	})

	// Hardlinks past the 100-entry pagination cap must not leak into total either.
	cappedDir := filepath.Join(roomDir, "capped")
	if err := os.MkdirAll(cappedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	const wantCappedNormals = maxPlaygroundEntries + 5
	for i := 0; i < wantCappedNormals; i++ {
		name := fmt.Sprintf("file-%03d.txt", i)
		if err := os.WriteFile(filepath.Join(cappedDir, name), []byte("ok"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 6; i++ {
		name := fmt.Sprintf("zzz-hard-%02d.txt", i)
		if err := os.Link(outsideSecret, filepath.Join(cappedDir, name)); err != nil {
			t.Fatal(err)
		}
	}
	listedCapped, err := fixture.store.ListPlayground(t.Context(), "tenant-1", "agent-1", roomFolder, "capped")
	if err != nil {
		t.Fatalf("ListPlayground(capped): %v", err)
	}
	if gotTotal := listedCapped["total"].(int); gotTotal != wantCappedNormals {
		t.Fatalf("capped total = %d, want %d (hardlinks leaked into total)", gotTotal, wantCappedNormals)
	}
	if gotFiles := listedCapped["files"].([]map[string]any); len(gotFiles) != maxPlaygroundEntries {
		t.Fatalf("capped files len = %d, want %d", len(gotFiles), maxPlaygroundEntries)
	}

	// Stop ViewStore background discovery before checking process FD delta so
	// only inspectPlaygroundListEntry opens/closes descriptors during the loop.
	if err := fixture.store.Close(); err != nil {
		t.Fatal(err)
	}

	// Verify 0 FD leaks across repeated inspectPlaygroundListEntry calls in an
	// isolated directory (no ViewStore background goroutines).
	isolatedDir := t.TempDir()
	isoNormal := filepath.Join(isolatedDir, "ok.txt")
	isoHard := filepath.Join(isolatedDir, "hard.txt")
	isoSub := filepath.Join(isolatedDir, "sub")
	if err := os.Mkdir(isoSub, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(isoNormal, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outsideSecret, isoHard); err != nil {
		t.Fatal(err)
	}

	countOpenFDs := func() (int, bool) {
		switch runtime.GOOS {
		case "darwin":
			entries, err := os.ReadDir("/dev/fd")
			return len(entries), err == nil
		case "linux":
			entries, err := os.ReadDir("/proc/self/fd")
			return len(entries), err == nil
		default:
			return 0, false
		}
	}

	beforeFDs, checkFDs := countOpenFDs()
	const iterations = 256
	for i := 0; i < iterations; i++ {
		if info, ok := inspectPlaygroundListEntry(isolatedDir, "", "ok.txt"); !ok || info.Size() != 2 {
			t.Fatalf("iter %d: inspectPlaygroundListEntry(ok.txt) = (%v, %v), want size 2", i, info, ok)
		}
		if info, ok := inspectPlaygroundListEntry(isolatedDir, "", "hard.txt"); ok {
			t.Fatalf("iter %d: inspectPlaygroundListEntry(hard.txt) = (%v, true), want false", i, info)
		}
		if info, ok := inspectPlaygroundListEntry(isolatedDir, "", "sub"); !ok || !info.IsDir() {
			t.Fatalf("iter %d: inspectPlaygroundListEntry(sub) = (%v, %v), want dir", i, info, ok)
		}
	}
	if checkFDs {
		afterFDs, ok := countOpenFDs()
		if !ok {
			t.Fatal("failed to read open FDs after inspectPlaygroundListEntry loop")
		}
		if afterFDs > beforeFDs+4 {
			t.Fatalf("FD leak detected in inspectPlaygroundListEntry: before=%d after=%d over %d iterations", beforeFDs, afterFDs, iterations)
		}
	}
	for _, removable := range []string{isoHard, isoNormal, isoSub} {
		if err := os.Remove(removable); err != nil {
			t.Fatalf("os.Remove(%s) after inspect loop failed (possible handle leak): %v", removable, err)
		}
	}
}

func TestLivePlaygroundValidatesLegacyAndCompactRootsIndependently(t *testing.T) {
	state := t.TempDir()
	compactRoot := filepath.Join(state, "t")
	legacyRoot := filepath.Join(state, "task-workspaces")
	legacyRoom := legacyRoomTasksPath(legacyRoot, "tenant-1", "agent-1", "room-1")
	if err := os.MkdirAll(filepath.Join(legacyRoom, "task-1"), 0o700); err != nil {
		t.Fatal(err)
	}

	store, err := OpenViewStore(filepath.Join(state, "context-views.sqlite"), filepath.Join(state, "context-views"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.UseSharedTaskStorage(LocalSharedTaskStorage(compactRoot).WithLegacyRoot(legacyRoot)); err != nil {
		t.Fatal(err)
	}

	legacyAlter := applyScoped(t, store, scopedView("alter-1", testAlterKey, alterScope("task-1", "room-1")))
	compactAlter := applyScoped(t, store, scopedView("alter-2", `["alter_ego","agent-1","task-2"]`, alterScope("task-2", "room-2")))
	if err := os.WriteFile(filepath.Join(legacyAlter.WorkspacePath, "playground", "task-1", "legacy.txt"), []byte("legacy-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(compactAlter.WorkspacePath, "playground", "task-2", "compact.txt"), []byte("compact-data"), 0o600); err != nil {
		t.Fatal(err)
	}

	legacyFolder := PlaygroundFolder{TaskID: "task-1", OriginRoomID: "room-1"}
	compactFolder := PlaygroundFolder{TaskID: "task-2", OriginRoomID: "room-2"}
	if got := string(readWholePlaygroundFile(t, store, legacyFolder, "legacy.txt")); got != "legacy-data" {
		t.Fatalf("legacy read = %q", got)
	}
	if got := string(readWholePlaygroundFile(t, store, compactFolder, "compact.txt")); got != "compact-data" {
		t.Fatalf("compact read = %q", got)
	}

	// Replacing the legacy Room directory with a link must fail with ErrSharedTaskPathConflict.
	if err := os.RemoveAll(legacyRoom); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(outside, "task-1"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := createTestDirectoryLink(outside, legacyRoom); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ListPlayground(t.Context(), "tenant-1", "agent-1", legacyFolder, ""); !errors.Is(err, ErrSharedTaskPathConflict) {
		t.Fatalf("linked legacy room dir = %v, want ErrSharedTaskPathConflict", err)
	}
}
