package localvault

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func mountSearchVault(t *testing.T, disabled bool) (*Service, string, string) {
	t.Helper()
	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	root := createTestVault(t, false)
	for dir, body := range map[string]string{
		"allowed":      "ALPHA_ALLOWED_BODY quarterly",
		"excluded":     "SECRET_EXCLUDED_BODY",
		"private-1":    "SECRET_EXCLUDED_BODY",
		".hidden":      "SECRET_EXCLUDED_BODY",
		"node_modules": "SECRET_EXCLUDED_BODY",
		"../outside":   "OUTSIDE_FORBIDDEN_BODY",
	} {
		folder := filepath.Join(root, dir)
		if err := os.MkdirAll(folder, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(folder, "report-q4.md"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(root, "../outside"), filepath.Join(root, "linked")); err != nil {
		t.Fatal(err)
	}
	st, err := svc.Mount(context.Background(), MountRequest{RootPath: root, DisableContentIndex: disabled, Exclude: []string{"excluded", "private-*"}, TenantID: "tenant", OwnerActorID: "owner"})
	if err != nil {
		t.Fatal(err)
	}
	return svc, root, st.VaultID
}

func TestScopedSearch(t *testing.T) {
	svc, root, id := mountSearchVault(t, false)
	ctx := context.Background()
	for _, tc := range []struct{ mode, query, kind string }{
		{"filename", "report-q4.md", "filename"},
		{"filename", "allowed/report", "filename"},
		{"content", "report-q4.md", ""},
		{"content", "ALPHA_ALLOWED_BODY", "content"},
		{"filename", "ALPHA_ALLOWED_BODY", ""},
		{"content", "SECRET_EXCLUDED_BODY", ""},
		{"content", "OUTSIDE_FORBIDDEN_BODY", ""},
		{"all", "report-q4.md", "filename"},
		{"all", "ALPHA_ALLOWED_BODY", "content"},
		{"all", "allowed", "both"},
		{"", "report-q4.md", "filename"},
		{"", "ALPHA_ALLOWED_BODY", "content"},
	} {
		res, err := svc.Search(ctx, SearchRequest{Mode: tc.mode, Query: tc.query}, []string{id})
		if err != nil || res.Degraded || (tc.kind == "" && len(res.Hits) != 0) || (tc.kind != "" && (len(res.Hits) != 1 || res.Hits[0].RelPath != "allowed/report-q4.md" || res.Hits[0].MatchKind != tc.kind)) {
			t.Fatalf("%s %s: %+v err=%v", tc.mode, tc.query, res, err)
		}
		if tc.kind == "filename" && res.Hits[0].Snippet != "" {
			t.Fatal("filename hit exposed a body")
		}
	}
	for _, mode := range []string{"filename", "content", "all"} {
		req := SearchRequest{Query: "allowed", Mode: mode, Vault: id}
		if _, err := svc.Search(ctx, req, []string{}); err == nil {
			t.Fatal("empty grant accepted")
		}
		req.Caller = &SearchCaller{TenantID: "other", OwnerActorID: "owner"}
		if _, err := svc.Search(ctx, req, nil); err == nil {
			t.Fatal("cross-tenant search accepted")
		}
		req.Caller.TenantID = "tenant"
		req.Caller.OwnerActorID = "other"
		if _, err := svc.Search(ctx, req, nil); err == nil {
			t.Fatal("cross-owner search accepted")
		}
	}
	if err := os.Rename(filepath.Join(root, "allowed"), filepath.Join(root, ".old")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "../outside"), filepath.Join(root, "allowed")); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"filename", "content", "all"} {
		res, err := svc.Search(ctx, SearchRequest{Query: "allowed", Mode: mode}, nil)
		if err != nil || len(res.Hits) > 0 {
			t.Fatalf("stale symlink result: %+v %v", res, err)
		}
	}
}

func TestSearchIndexGap(t *testing.T) {
	for _, state := range []string{"disabled", "unavailable", "unindexed"} {
		t.Run(state, func(t *testing.T) {
			svc, _, id := mountSearchVault(t, state == "disabled")
			store := svc.vaults[id].store
			switch state {
			case "disabled":
				if notes, _, _, _, _, _, _ := store.Stats(context.Background()); notes != 0 {
					t.Fatal("disabled mount indexed notes")
				}
			case "unavailable":
				if _, err := store.db.Exec("DROP TABLE vault_chunks_fts"); err != nil {
					t.Fatal(err)
				}
			case "unindexed":
				if _, err := store.db.Exec("DELETE FROM vault_meta WHERE key='indexed_at'"); err != nil {
					t.Fatal(err)
				}
			}
			store.readNoteFn = func(*os.Root, string, int64) ([]byte, error) { panic("search attempted an index build") }
			for _, mode := range []string{"content", "all", "filename", ""} {
				res, err := svc.Search(context.Background(), SearchRequest{Mode: mode, Query: "report-q4.md"}, nil)
				if err != nil {
					t.Fatal(err)
				}
				if mode != "filename" && (!res.Degraded || res.ContentIndexState != state) {
					t.Fatalf("%s: %+v", mode, res)
				}
				if mode == "content" {
					if len(res.Hits) != 0 || res.SearchedScope != "none" {
						t.Fatalf("content: %+v", res)
					}
				} else if res.SearchedScope != "filename_only" || len(res.Hits) != 1 || res.Hits[0].RelPath != "allowed/report-q4.md" || res.Hits[0].MatchKind != "filename" || (mode == "filename" && res.Degraded) {
					t.Fatalf("%s: %+v", mode, res)
				}
			}
		})
	}
}

func TestSearchModeHTTP(t *testing.T) {
	svc, _, _ := mountSearchVault(t, true)
	for mode, status := range map[string]int{"content": http.StatusOK, "invalid": http.StatusBadRequest} {
		req := httptest.NewRequest(http.MethodPost, "/vaults/search", strings.NewReader(`{"query":"report","mode":"`+mode+`"}`))
		w := httptest.NewRecorder()
		svc.HTTPHandler().ServeHTTP(w, req)
		if w.Code != status {
			t.Fatal(w.Code)
		}
		var result map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if status == http.StatusOK && (result["contentIndexState"] != "disabled" || result["searchedScope"] != "none" || result["degraded"] != true) {
			t.Fatal(result)
		}
	}
}

func TestSearchPartialIndexAndGrants(t *testing.T) {
	svc, _, id := mountSearchVault(t, true)
	ctx := context.Background()
	other := createTestVault(t, false)
	if err := os.WriteFile(filepath.Join(other, "review.md"), []byte("report"), 0o600); err != nil {
		t.Fatal(err)
	}
	enabled, err := svc.Mount(ctx, MountRequest{RootPath: other, Label: "Other"})
	if err != nil {
		t.Fatal(err)
	}
	req := SearchRequest{Mode: "all", Query: "report"}
	both, err := svc.Search(ctx, req, []string{id, enabled.VaultID})
	if err != nil || !both.Degraded || both.SearchedScope != "partial" || len(both.Hits) != 2 {
		t.Fatalf("combined: %+v %v", both, err)
	}
	req.Mode = "content"
	limited, err := svc.Search(ctx, req, []string{enabled.VaultID})
	if err != nil || limited.Degraded || len(limited.Hits) != 1 || limited.Hits[0].VaultID != enabled.VaultID {
		t.Fatalf("limited: %+v %v", limited, err)
	}
}

func TestSearchRejectsReplacedMountRoot(t *testing.T) {
	svc, root, _ := mountSearchVault(t, false)
	if err := os.Rename(root, root+"-previous"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "../outside"), root); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"filename", "content", "all"} {
		if _, err := svc.Search(context.Background(), SearchRequest{Query: "report", Mode: mode}, nil); err == nil {
			t.Fatal("replaced root accepted")
		}
	}
}

func mountNoteSet(t *testing.T, notes map[string]string, req MountRequest) (*Service, *mountedVault) {
	t.Helper()
	req.RootPath = createTestVault(t, false)
	for rel, body := range notes {
		name := filepath.Join(req.RootPath, rel)
		if err := os.MkdirAll(filepath.Dir(name), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	svc, err := NewService(ServiceOptions{StateDirectory: t.TempDir(), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	st, err := svc.Mount(t.Context(), req)
	if err != nil {
		t.Fatal(err)
	}
	return svc, svc.vaults[st.VaultID]
}

func TestVaultExclusionsAcrossOperations(t *testing.T) {
	ctx := t.Context()
	const allowed = "allowed/report-q4.md"
	const secret = "PRIVATE_SENTINEL"
	svc, mv := mountNoteSet(t, map[string]string{
		allowed:                  "public [[hidden-source]]",
		"allowed/source.md":      "[[allowed/report-q4]] #public",
		"excluded/report-q4.md":  secret,
		"private-1/report-q4.md": secret,
		"hidden-source.md":       "---\naliases: [restricted]\n---\n[[allowed/report-q4]] #restricted",
	}, MountRequest{Exclude: []string{"excluded/*", "private-*", "allowed/blocked-*"}})
	// Simulate a stale index entry with a resolved link in each direction.
	if _, err := mv.store.db.Exec("UPDATE vault_notes SET rel_path='private-1/hidden-source.md' WHERE rel_path='hidden-source.md'"); err != nil {
		t.Fatal(err)
	}
	checkDenied := func(op string, err error) {
		t.Helper()
		var ve *VaultError
		if !errors.As(err, &ve) || (ve.HTTPStatus != http.StatusForbidden && ve.HTTPStatus != http.StatusNotFound) || strings.Contains(err.Error(), mv.record.RootPath) || strings.Contains(err.Error(), secret) {
			t.Errorf("%s: expected safe denial, got %v", op, err)
		}
	}
	inbox := func(dir string) {
		t.Helper()
		if _, err := svc.UpdateAccess(ctx, AccessUpdateRequest{VaultID: mv.record.VaultID, AccessMode: AccessAppendInbox, WritableSubpath: dir}); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range []string{"excluded", "private-1"} {
		rel := dir + "/report-q4.md"
		read, err := svc.Read(ctx, ReadRequest{Path: rel}, nil)
		checkDenied("read "+dir, err)
		file, err := svc.ResolveFile(ctx, mv.record.VaultID, rel)
		checkDenied("resolve "+dir, err)
		if read.Content != "" || file.RealPath != "" {
			t.Error("excluded data disclosed")
		}
		_, err = svc.Backlinks(ctx, BacklinksRequest{Path: rel}, nil)
		checkDenied("backlinks "+dir, err)
		for _, prefix := range []string{dir, rel} {
			_, err = svc.Outline(ctx, OutlineRequest{PathPrefix: prefix}, nil)
			checkDenied("outline "+prefix, err)
		}
		inbox(dir)
		for _, target := range []string{rel, "report-q4.md", "new/report.md"} {
			_, err = svc.AppendInbox(ctx, AppendInboxRequest{RelativePath: target, Content: "change"}, nil)
			checkDenied("append "+target, err)
		}
		body, err := os.ReadFile(filepath.Join(mv.record.RootPath, rel))
		if err != nil || string(body) != secret {
			t.Errorf("modified excluded note: %v", err)
		}
		if _, err := os.Stat(filepath.Join(mv.record.RootPath, dir, "new")); !errors.Is(err, os.ErrNotExist) {
			t.Error("created excluded directory")
		}
	}
	for _, link := range []string{"[[restricted]]", "[[hidden-source]]", "[[private-1/hidden-source]]"} {
		_, err := svc.Read(ctx, ReadRequest{Wikilink: link}, nil)
		checkDenied("wikilink read", err)
		_, err = svc.Backlinks(ctx, BacklinksRequest{Wikilink: link}, nil)
		checkDenied("wikilink backlinks", err)
	}
	inbox("allowed")
	_, err := svc.AppendInbox(ctx, AppendInboxRequest{RelativePath: "blocked-file.md", Content: "change"}, nil)
	checkDenied("excluded leaf", err)
	links, err := svc.Backlinks(ctx, BacklinksRequest{Path: allowed, IncludeOutgoing: true}, nil)
	if err != nil || len(links.Incoming) != 1 || links.Incoming[0].SourceRelPath != "allowed/source.md" || len(links.Outgoing) != 0 {
		t.Errorf("filtered links: %+v %v", links, err)
	}
	out, err := svc.Outline(ctx, OutlineRequest{}, nil)
	if err != nil || out.NoteCount != 2 || len(out.RecentNotes) != 2 || len(out.Folders) != 1 || len(out.TopTags) != 1 || out.TopTags[0].Tag != "public" {
		t.Errorf("filtered outline: %+v %v", out, err)
	}
	if out, err := svc.Outline(ctx, OutlineRequest{PathPrefix: allowed}, nil); err != nil || out.NoteCount != 1 {
		t.Errorf("allowed outline: %+v %v", out, err)
	}
	if file, err := svc.ResolveFile(ctx, mv.record.VaultID, allowed); err != nil || file.RelPath != allowed {
		t.Errorf("allowed resolve: %+v %v", file, err)
	}
	if res, err := svc.AppendInbox(ctx, AppendInboxRequest{RelativePath: allowed, Content: "approved"}, nil); err != nil || res.RelPath != allowed {
		t.Errorf("allowed append: %+v %v", res, err)
	}
	if read, err := svc.Read(ctx, ReadRequest{Wikilink: "[[report-q4]]"}, nil); err != nil || read.RelPath != allowed || !strings.Contains(read.Content, "approved") {
		t.Errorf("allowed read: %+v %v", read, err)
	}
}

func TestExactFilenameSurvivesSearchLimit(t *testing.T) {
	const exact = "allowed/report-q4.md"
	notes := map[string]string{exact: "quarterly summary"}
	for i := range 13 {
		notes[fmt.Sprintf("body-%02d.md", i)] = "report-q4 report-q4"
		notes[fmt.Sprintf("a/%02d-report-q4-archive.md", i)] = "earlier filename"
	}
	svc, mv := mountNoteSet(t, notes, MountRequest{})
	for _, mode := range []string{"all", ""} {
		for _, limit := range []int{5, 8, 10} {
			req := SearchRequest{Mode: mode, Query: "report-q4", Limit: limit}
			hits, err := mv.store.Search(t.Context(), mv.record, req, limit)
			res, serr := svc.Search(t.Context(), req, nil)
			if err != nil || serr != nil || len(hits) != limit || hits[0].RelPath != exact || hits[0].MatchKind != "filename" || hits[0].Snippet != "" || !reflect.DeepEqual(hits, res.Hits) {
				t.Errorf("mode=%q limit=%d: store=%v service=%v errors=%v %v", mode, limit, hits, res.Hits, err, serr)
			}
		}
	}
}

func TestSearchIndexedMetadataAlongsideBody(t *testing.T) {
	svc, mv := mountNoteSet(t, map[string]string{
		"one.md":             "---\ntitle: sapphire\n---\n",
		"two.md":             "---\naliases: [sapphire]\n---\nplain",
		"three.md":           "---\ntags: [sapphire]\n---\nplain",
		"four.md":            "sapphire",
		"sapphire.md":        "plain",
		"folder/sapphire.md": "sapphire",
	}, MountRequest{})
	for _, mode := range []string{"all", "", "content"} {
		want := map[string]string{"four.md": "content", "folder/sapphire.md": "content"}
		if mode != "content" {
			want["one.md"], want["two.md"], want["three.md"] = "content", "content", "content"
			want["sapphire.md"], want["folder/sapphire.md"] = "filename", "both"
		}
		req := SearchRequest{Mode: mode, Query: "sapphire"}
		res, err := svc.Search(t.Context(), req, nil)
		hits, serr := mv.store.Search(t.Context(), mv.record, req, 0)
		got := map[string]string{}
		for _, hit := range res.Hits {
			got[hit.RelPath] = hit.MatchKind
		}
		if err != nil || serr != nil || res.Degraded || !reflect.DeepEqual(got, want) || !reflect.DeepEqual(hits, res.Hits) {
			t.Errorf("mode=%q got %v want %v, errors %v %v", mode, got, want, err, serr)
		}
	}
}

func TestRestoredSearchDoesNotTreatLegacyPathTokensAsContent(t *testing.T) {
	svc, mv := mountNoteSet(t, map[string]string{
		"archive/report.md": "---\naliases: [blueprint]\n---\nsummary",
	}, MountRequest{})
	// Reproduce the prior token layout without changing the note on disk.
	if _, err := mv.store.db.Exec(`UPDATE vault_chunks_fts SET title_tok='report blueprint archive report md';
		DELETE FROM vault_meta WHERE key='title_tokens'`); err != nil {
		t.Fatal(err)
	}
	if err := svc.Close(); err != nil {
		t.Fatal(err)
	}
	restored, err := NewService(ServiceOptions{StateDirectory: filepath.Dir(svc.stateDir), DisableWatcher: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = restored.Close() })
	for query, kind := range map[string]string{"archive": "filename", "report": "filename", "blueprint": "content"} {
		res, err := restored.Search(t.Context(), SearchRequest{Query: query, Mode: "all"}, nil)
		if err != nil || res.Degraded || len(res.Hits) != 1 || res.Hits[0].MatchKind != kind {
			t.Errorf("%q: %+v %v", query, res, err)
		}
	}
}

func TestEmptyIndexReadyAfterRestart(t *testing.T) {
	for _, excludedOnly := range []bool{false, true} {
		notes := map[string]string{}
		if excludedOnly {
			notes["private-1/secret.md"] = "secret"
		}
		svc, mv := mountNoteSet(t, notes, MountRequest{Exclude: []string{"private-*"}})
		if err := svc.Close(); err != nil {
			t.Fatal(err)
		}
		reopened, err := NewService(ServiceOptions{StateDirectory: filepath.Dir(svc.stateDir), DisableWatcher: true})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = reopened.Close() })
		restored := reopened.vaults[mv.record.VaultID]
		if restored == nil || !restored.store.lastSyncedAt.IsZero() {
			t.Fatal("expected a restored, unsynced mount")
		}
		res, err := reopened.Search(t.Context(), SearchRequest{Query: "secret", Mode: "content"}, nil)
		if err != nil || res.Degraded || res.ContentIndexState != "ready" || res.SearchedScope != "content" || len(res.Hits) != 0 {
			t.Errorf("excludedOnly=%t: %+v %v", excludedOnly, res, err)
		}
	}
}

func TestRemountIndexChangeAndSearchActivity(t *testing.T) {
	for _, disabled := range []bool{true, false} {
		svc, mv := mountNoteSet(t, nil, MountRequest{DisableContentIndex: disabled})
		_, err := svc.Mount(t.Context(), MountRequest{RootPath: mv.record.RootPath, DisableContentIndex: !disabled})
		if err == nil || err.Error() != "Unmount before changing vault indexing or exclusions." {
			t.Errorf("disabled=%t: %v", disabled, err)
		}
		if disabled {
			continue
		}
		mv.watcher = newDebouncedWatcher(func(context.Context) {}, svc.now)
		if mv.watcher.nextPeriod() != watcherIdleInterval {
			t.Fatal("watcher started active")
		}
		if _, err := svc.Search(t.Context(), SearchRequest{Query: "report"}, nil); err != nil || mv.watcher.nextPeriod() != watcherActiveInterval {
			t.Fatalf("search did not activate watcher: %v", err)
		}
	}
}

func TestFilteredFilenameIndexStates(t *testing.T) {
	for _, tc := range []struct{ state, damage string }{
		{"disabled", ""},
		{"unindexed", "DELETE FROM vault_meta WHERE key='indexed_at'"},
		{"unavailable", "DROP TABLE vault_notes"},
		{"unavailable", "UPDATE vault_notes SET frontmatter_json='{'"},
		{"unavailable", "DROP TABLE vault_tags"},
		{"unavailable", "ALTER TABLE vault_notes RENAME COLUMN frontmatter_json TO broken"},
		{"ready", ""},
	} {
		t.Run(tc.state, func(t *testing.T) {
			svc, mv := mountNoteSet(t, map[string]string{"report.md": "---\ntags: [blue]\nstatus: final\n---\ntext"}, MountRequest{DisableContentIndex: tc.state == "disabled"})
			if tc.damage != "" {
				if _, err := mv.store.db.Exec(tc.damage); err != nil {
					t.Fatal(err)
				}
			}
			for _, filter := range []string{"", `,"tags":["blue"]`, `,"frontmatter":{"status":"final"}`} {
				req := httptest.NewRequest(http.MethodPost, "/vaults/search", strings.NewReader(`{"mode":"filename","query":"report"`+filter+"}"))
				w := httptest.NewRecorder()
				svc.HTTPHandler().ServeHTTP(w, req)
				var res SearchResponse
				if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || w.Code != http.StatusOK || res.Hits == nil {
					t.Errorf("filter %q: %d %s", filter, w.Code, w.Body.String())
					continue
				}
				if filter == "" || tc.state == "ready" {
					if res.Degraded || res.SearchedScope != "filename_only" || len(res.Hits) != 1 || res.Hits[0].MatchKind != "filename" || res.Hits[0].Snippet != "" {
						t.Errorf("filename result: %s", w.Body.String())
					}
				} else if !res.Degraded || res.DegradedReason != "content_index_"+tc.state || res.ContentIndexState != tc.state || res.SearchedScope != "none" || len(res.Hits) != 0 {
					t.Errorf("filter %q: %s", filter, w.Body.String())
				}
			}
		})
	}
}
