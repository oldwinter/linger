package localvault

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
