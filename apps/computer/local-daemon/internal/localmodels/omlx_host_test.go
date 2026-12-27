package localmodels

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestOMLXHostReportsModelVolumeFreeBytes(t *testing.T) {
	dir := t.TempDir()
	for _, tc := range []struct {
		name string
		free uint64
		err  error
		want uint64
	}{
		{"available", 13 << 30, nil, 13 << 30},
		{"full", 0, nil, 0},
		{"wire limit", 1 << 54, nil, maxWireInteger},
		{"failed probe discards partial result", 9 << 30, os.ErrPermission, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			host := omlxHostInfo(dir, func(path string) (uint64, error) {
				calls++
				if path != dir {
					t.Fatalf("unexpected volume path %q", path)
				}
				return tc.free, tc.err
			})
			if calls != 1 || host.DiskFreeBytes != tc.want || host.ModelsDirExists == nil || !*host.ModelsDirExists {
				t.Fatalf("calls=%d free=%d, want one probe and %d bytes", calls, host.DiskFreeBytes, tc.want)
			}
		})
	}
	for _, path := range []string{"", filepath.Join(dir, "missing")} {
		omlxHostInfo(path, func(string) (uint64, error) {
			t.Fatal("must not substitute another volume for an unknown model directory")
			return 0, nil
		})
	}
}

func TestOMLXSnapshotReportsModelVolumeFreeBytes(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models/status":
			_, _ = w.Write([]byte(`{"models":[]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	modelDir := t.TempDir()
	beforeFree, err := DiskFreeBytes(modelDir)
	if err != nil {
		t.Fatalf("DiskFreeBytes(%q) before Snapshot: %v", modelDir, err)
	}
	if beforeFree == 0 {
		t.Fatalf("DiskFreeBytes(%q) before Snapshot = 0, want positive free space on test volume", modelDir)
	}

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:  srv.URL,
		ModelDir: modelDir,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	defer func() { _ = backend.Close(context.Background()) }()

	snap, _, err := backend.Snapshot(context.Background(), time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatalf("Snapshot: %v", err)
	}
	afterFree, err := DiskFreeBytes(modelDir)
	if err != nil {
		t.Fatalf("DiskFreeBytes(%q) after Snapshot: %v", modelDir, err)
	}

	if snap.Host == nil {
		t.Fatal("Snapshot host is nil")
	}
	if snap.Host.ModelsDir != modelDir {
		t.Fatalf("host.ModelsDir = %q, want %q", snap.Host.ModelsDir, modelDir)
	}
	if snap.Host.ModelsDirExists == nil {
		t.Fatal("host.ModelsDirExists is nil, want true")
	}
	if !*snap.Host.ModelsDirExists {
		t.Fatal("host.ModelsDirExists = false, want true")
	}

	got := snap.Host.DiskFreeBytes
	beforeCapped := min(beforeFree, maxWireInteger)
	afterCapped := min(afterFree, maxWireInteger)
	low := min(beforeCapped, afterCapped)
	high := max(beforeCapped, afterCapped)
	tolerance := min(max(uint64(64<<20), high/10), high/2)
	var delta uint64
	switch {
	case got < low:
		delta = low - got
	case got > high:
		delta = got - high
	}
	if got == 0 || delta > tolerance {
		t.Fatalf("host.DiskFreeBytes = %d, want real DiskFreeBytes(%q) near [%d, %d] (tolerance %d)", got, modelDir, low, high, tolerance)
	}
}
