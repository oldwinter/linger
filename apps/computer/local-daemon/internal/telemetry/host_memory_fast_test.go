package telemetry

import (
	"runtime"
	"testing"
)

func TestSampleHostMemoryFast(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" && runtime.GOOS != "windows" {
		t.Skip("unsupported OS")
	}
	ram := HostPhysicalRAMBytes()
	if ram <= 0 {
		t.Fatalf("expected positive physical RAM, got %d", ram)
	}
	snap := SampleHostMemoryFast()
	if !snap.HasRAMTotal || snap.RAMTotalBytes <= 0 {
		t.Fatalf("expected valid RAMTotalBytes, got %+v", snap)
	}
	if !snap.HasRAMAvailable || snap.RAMAvailableBytes < 0 || snap.RAMAvailableBytes > snap.RAMTotalBytes {
		t.Fatalf("expected valid RAMAvailableBytes within [0, total], got %+v", snap)
	}
	if runtime.GOOS == "darwin" {
		if !snap.HasPressure || !snap.NativePressure || (snap.Pressure != "normal" && snap.Pressure != "warning" && snap.Pressure != "critical") {
			t.Fatalf("expected valid native macOS kernel memory pressure, got %+v", snap)
		}
	} else {
		if snap.HasPressure || snap.NativePressure || snap.Pressure != "" {
			t.Fatalf("expected no ratio-derived pressure masquerading as native kernel pressure on %s, got %+v", runtime.GOOS, snap)
		}
	}
	if snap.HasSwap && snap.SwapUsedBytes < 0 {
		t.Fatalf("expected non-negative swap usage, got %+v", snap)
	}
}
