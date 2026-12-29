package lingercontext

import (
	"bytes"
	"encoding/base64"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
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
	// lexical-vs-kernel divergence via interior ".." would bypass singleLink.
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
