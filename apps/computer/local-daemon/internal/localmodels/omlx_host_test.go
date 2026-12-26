package localmodels

import (
	"os"
	"path/filepath"
	"testing"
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
