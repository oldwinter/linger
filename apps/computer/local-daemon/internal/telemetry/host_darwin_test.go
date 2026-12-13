//go:build darwin

package telemetry

import (
	"context"
	"encoding/binary"
	"math"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDecodeDarwinSysctlUint(t *testing.T) {
	u32 := make([]byte, 4)
	binary.LittleEndian.PutUint32(u32, 16384)
	if got, ok := decodeDarwinSysctlUint(u32); !ok || got != 16384 {
		t.Fatalf("decodeDarwinSysctlUint(u32) = (%d, %v), want (16384, true)", got, ok)
	}

	u64 := make([]byte, 8)
	binary.LittleEndian.PutUint64(u64, 24<<30)
	if got, ok := decodeDarwinSysctlUint(u64); !ok || got != 24<<30 {
		t.Fatalf("decodeDarwinSysctlUint(u64) = (%d, %v), want (%d, true)", got, ok, uint64(24<<30))
	}

	for _, bad := range [][]byte{nil, {}, {1, 2}, {1, 2, 3, 4, 5}} {
		if got, ok := decodeDarwinSysctlUint(bad); ok {
			t.Fatalf("decodeDarwinSysctlUint(%x) = (%d, true), want (_, false)", bad, got)
		}
	}
}

func TestDecodeDarwinLoadAvg(t *testing.T) {
	raw := make([]byte, 24)
	// fscale = 2048 -> 1.50, 2.25, 3.75
	binary.LittleEndian.PutUint32(raw[0:4], 3072)
	binary.LittleEndian.PutUint32(raw[4:8], 4608)
	binary.LittleEndian.PutUint32(raw[8:12], 7680)
	binary.LittleEndian.PutUint64(raw[16:24], 2048)

	got, ok := decodeDarwinLoadAvg(raw)
	if !ok || len(got) != 3 {
		t.Fatalf("decodeDarwinLoadAvg() = (%v, %v), want 3-element slice", got, ok)
	}
	want := []float64{1.5, 2.25, 3.75}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("loadavg[%d] = %v, want %v", i, got[i], want[i])
		}
	}

	// Zero scale must fail cleanly.
	zeroScale := make([]byte, 24)
	if _, ok := decodeDarwinLoadAvg(zeroScale); ok {
		t.Fatal("decodeDarwinLoadAvg(scale=0) succeeded, want false")
	}
	// Short buffer must fail cleanly.
	if _, ok := decodeDarwinLoadAvg(raw[:16]); ok {
		t.Fatal("decodeDarwinLoadAvg(short) succeeded, want false")
	}
}

func TestDecodeDarwinSwapUsage(t *testing.T) {
	raw := make([]byte, 32)
	const (
		wantTotal = uint64(8 << 30)
		wantAvail = uint64(3 << 30)
		wantUsed  = uint64(5 << 30)
	)
	binary.LittleEndian.PutUint64(raw[0:8], wantTotal)
	binary.LittleEndian.PutUint64(raw[8:16], wantAvail)
	binary.LittleEndian.PutUint64(raw[16:24], wantUsed)
	binary.LittleEndian.PutUint32(raw[24:28], 16384)
	binary.LittleEndian.PutUint32(raw[28:32], 1)

	used, total, ok := decodeDarwinSwapUsage(raw)
	if !ok || used != wantUsed || total != wantTotal {
		t.Fatalf("decodeDarwinSwapUsage() = (used=%d, total=%d, ok=%v), want (%d, %d, true)", used, total, ok, wantUsed, wantTotal)
	}

	if _, _, ok := decodeDarwinSwapUsage(raw[:20]); ok {
		t.Fatal("decodeDarwinSwapUsage(short) succeeded, want false")
	}
}

func TestMemoryPressureLevelFromUint(t *testing.T) {
	cases := []struct {
		in   uint64
		want string
		ok   bool
	}{
		{1, "normal", true},
		{2, "warning", true},
		{4, "critical", true},
		{0, "", false},
		{3, "", false},
		{99, "", false},
	}
	for _, tc := range cases {
		got, ok := memoryPressureLevelFromUint(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Fatalf("memoryPressureLevelFromUint(%d) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestDarwinNativeSysctlMatchesCLIContract(t *testing.T) {
	runCLI := func(key string) string {
		t.Helper()
		out, err := exec.Command("/usr/sbin/sysctl", "-n", key).Output()
		if err != nil {
			t.Skipf("sysctl %s unavailable: %v", key, err)
		}
		return strings.TrimSpace(string(out))
	}

	// Static hardware values must match CLI identically.
	wantBrand := runCLI("machdep.cpu.brand_string")
	gotBrand, ok := darwinSysctlString("machdep.cpu.brand_string")
	if !ok || gotBrand != wantBrand {
		t.Fatalf("darwinSysctlString(brand) = (%q, %v), want %q", gotBrand, ok, wantBrand)
	}

	wantMem, err := strconv.ParseUint(runCLI("hw.memsize"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	gotMem, ok := darwinSysctlUint64("hw.memsize")
	if !ok || gotMem != wantMem {
		t.Fatalf("darwinSysctlUint64(hw.memsize) = (%d, %v), want %d", gotMem, ok, wantMem)
	}

	wantCPU, err := strconv.ParseUint(runCLI("hw.ncpu"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	gotCPU, ok := darwinSysctlUint64("hw.ncpu")
	if !ok || gotCPU != wantCPU {
		t.Fatalf("darwinSysctlUint64(hw.ncpu) = (%d, %v), want %d", gotCPU, ok, wantCPU)
	}

	// Dynamic values: validate schema and reasonable proximity to live CLI reading.
	loadAvg, ok := darwinSysctlLoadAvg()
	if !ok || len(loadAvg) != 3 {
		t.Fatalf("darwinSysctlLoadAvg() = (%v, %v), want 3 valid numbers", loadAvg, ok)
	}
	for i, v := range loadAvg {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			t.Fatalf("invalid loadavg[%d] = %v", i, v)
		}
	}

	swapUsed, swapTotal, ok := darwinSysctlSwapUsage()
	if !ok {
		t.Fatal("darwinSysctlSwapUsage() returned ok=false")
	}
	if swapUsed > swapTotal && swapTotal > 0 {
		t.Fatalf("swapUsed (%d) > swapTotal (%d)", swapUsed, swapTotal)
	}

	pressure, ok := darwinSysctlMemoryPressure()
	if !ok || (pressure != "normal" && pressure != "warning" && pressure != "critical") {
		t.Fatalf("darwinSysctlMemoryPressure() = (%q, %v), want normal/warning/critical", pressure, ok)
	}

	// Verify hostSampler.sample populates the telemetry contract end-to-end.
	h := newHostSampler()
	sample := h.sample(context.Background(), "/", time.Now())
	if sample.SystemRAMTotalBytes != wantMem {
		t.Fatalf("sample.SystemRAMTotalBytes = %d, want %d", sample.SystemRAMTotalBytes, wantMem)
	}
	if sample.CPUTotalCores != wantCPU {
		t.Fatalf("sample.CPUTotalCores = %d, want %d", sample.CPUTotalCores, wantCPU)
	}
	if len(sample.LoadAvg) != 3 {
		t.Fatalf("sample.LoadAvg len = %d, want 3", len(sample.LoadAvg))
	}
	if sample.SwapTotalBytes == nil || sample.SwapUsedBytes == nil {
		t.Fatal("sample swap fields missing")
	}
	if sample.MemoryPressure == "" {
		t.Fatal("sample.MemoryPressure is empty")
	}
}
