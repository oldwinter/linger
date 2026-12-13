package mirror

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestMirrorRegionOrdering(t *testing.T) {
	primary := "https://github.com/oldwinter/linger/releases/download/v0.5.0/app.tar.zst"
	cnMirror := "https://cn-cdn.example.cn/linger/app.tar.zst"

	selGlobal := &Selector{Mode: ModeGlobal, DisableProbe: true}
	gotGlobal := selGlobal.OrderCandidates(context.Background(), primary, []string{cnMirror})
	if len(gotGlobal) != 2 || gotGlobal[0] != primary || gotGlobal[1] != cnMirror {
		t.Fatalf("global ordering mismatch: %v", gotGlobal)
	}

	selCN := &Selector{Mode: ModeCN, DisableProbe: true}
	gotCN := selCN.OrderCandidates(context.Background(), primary, []string{cnMirror})
	if len(gotCN) != 2 || gotCN[0] != cnMirror || gotCN[1] != primary {
		t.Fatalf("cn ordering mismatch: %v", gotCN)
	}
}

func TestReadSavedRegionPreference(t *testing.T) {
	home := t.TempDir()
	installerDir := filepath.Join(home, "installer")
	if err := os.MkdirAll(installerDir, 0o755); err != nil {
		t.Fatal(err)
	}
	content := `{"schema":"linger.installer-region/v1","region":"cn","method":"user","resolved_at":"2026-12-13T00:00:00Z"}`
	if err := os.WriteFile(filepath.Join(installerDir, "region.json"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}

	if got := ReadSavedRegion(home); got != "cn" {
		t.Fatalf("expected saved region cn, got %q", got)
	}

	selAuto := &Selector{Mode: ModeAuto, LingerHome: home, DisableProbe: true}
	primary := "https://github.com/oldwinter/linger/releases/download/v0.5.0/app.tar.zst"
	cnMirror := "https://mirror.ghproxy.com/https://github.com/oldwinter/linger/releases/download/v0.5.0/app.tar.zst"
	ordered := selAuto.OrderCandidates(context.Background(), primary, []string{cnMirror})
	if ordered[0] != cnMirror {
		t.Fatalf("expected auto mode with cn region.json to prioritize CN mirror, got %v", ordered)
	}
}

func TestAutoProbePrefersFastReachableMirror(t *testing.T) {
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(120 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}))
	defer slowSrv.Close()

	brokenSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer brokenSrv.Close()

	fastSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer fastSrv.Close()

	sel := &Selector{
		Mode:          ModeAuto,
		AllowLoopback: true,
	}
	ordered := sel.OrderCandidates(context.Background(), brokenSrv.URL+"/pkg.tar.zst", []string{
		slowSrv.URL + "/pkg.tar.zst",
		fastSrv.URL + "/pkg.tar.zst",
	})
	if len(ordered) != 3 {
		t.Fatalf("expected 3 candidates, got %d", len(ordered))
	}
	if ordered[0] != fastSrv.URL+"/pkg.tar.zst" {
		t.Fatalf("expected fast mirror first, got %v", ordered)
	}
	if ordered[2] != brokenSrv.URL+"/pkg.tar.zst" {
		t.Fatalf("expected broken 503 server last, got %v", ordered)
	}
}

func TestApplyMirrorPrefixValidation(t *testing.T) {
	gh := "https://github.com/oldwinter/linger/releases/latest/download/manifest.json"
	rewritten := ApplyMirrorPrefix(gh, "https://mirror.example.com", false)
	want := "https://mirror.example.com/" + gh
	if rewritten != want {
		t.Fatalf("got %q, want %q", rewritten, want)
	}
	// Non-GitHub URL stays unchanged.
	other := "https://cdn.example.com/manifest.json"
	if got := ApplyMirrorPrefix(other, "https://mirror.example.com", false); got != other {
		t.Fatalf("expected non-github URL unchanged, got %q", got)
	}
	// Invalid or restricted prefix is ignored.
	if got := ApplyMirrorPrefix(gh, "http://insecure.example.com", false); got != gh {
		t.Fatalf("expected insecure prefix ignored, got %q", got)
	}
	if got := ApplyMirrorPrefix(gh, "https://127.0.0.1:8443", false); got != gh {
		t.Fatalf("expected restricted prefix ignored when loopback disabled, got %q", got)
	}
}
