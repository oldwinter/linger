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
	if snap.Platform != runtime.GOOS {
		t.Fatalf("expected snapshot Platform=%q, got %q", runtime.GOOS, snap.Platform)
	}
	if snap.HasSwap && snap.SwapUsedBytes < 0 {
		t.Fatalf("expected non-negative swap usage, got %+v", snap)
	}
}

func TestEvaluateHostMemoryPressureWindowsPagefileGating(t *testing.T) {
	t.Parallel()
	const gib int64 = 1 << 30
	defaultThresholds := HostMemoryPressureThresholds{
		SwapWarningBytes:    4 * gib,
		SwapCriticalBytes:   8 * gib,
		RAMWarningAvailPct:  15,
		RAMCriticalAvailPct: 8,
	}

	makeSnap := func(platform string, totalGB, availPct, swapGB float64) HostMemorySnapshot {
		totalBytes := int64(totalGB * float64(gib))
		availBytes := int64(float64(totalBytes) * (availPct / 100.0))
		return HostMemorySnapshot{
			Platform:          platform,
			RAMTotalBytes:     totalBytes,
			RAMAvailableBytes: availBytes,
			SwapUsedBytes:     int64(swapGB * float64(gib)),
			HasRAMTotal:       true,
			HasRAMAvailable:   true,
			HasSwap:           true,
		}
	}

	cases := []struct {
		name       string
		snap       HostMemorySnapshot
		thresholds HostMemoryPressureThresholds
		want       string
	}{
		{
			name:       "windows 32GB with 45% free RAM and 12GB pagefile stays normal",
			snap:       makeSnap("windows", 32, 45, 12),
			thresholds: defaultThresholds,
			want:       "normal",
		},
		{
			name:       "windows 32GB with 35% free RAM and 12GB pagefile stays normal",
			snap:       makeSnap("windows", 32, 35, 12),
			thresholds: defaultThresholds,
			want:       "normal",
		},
		{
			name:       "windows wire platform win32 with 40% free RAM and 12GB pagefile stays normal",
			snap:       makeSnap("win32", 32, 40, 12),
			thresholds: defaultThresholds,
			want:       "normal",
		},
		{
			name:       "windows 100GB at exact 20% gate boundary with 12GB pagefile stays normal",
			snap:       makeSnap("windows", 100, 20, 12),
			thresholds: defaultThresholds,
			want:       "normal",
		},
		{
			name:       "windows 32GB with 18% free RAM and 5GB pagefile escalates to warning",
			snap:       makeSnap("windows", 32, 18, 5),
			thresholds: defaultThresholds,
			want:       "warning",
		},
		{
			name:       "windows 32GB with 18% free RAM and 12GB pagefile escalates to critical",
			snap:       makeSnap("windows", 32, 18, 12),
			thresholds: defaultThresholds,
			want:       "critical",
		},
		{
			name:       "windows 32GB with 12% free RAM and 12GB pagefile escalates to critical",
			snap:       makeSnap("windows", 32, 12, 12),
			thresholds: defaultThresholds,
			want:       "critical",
		},
		{
			name:       "windows 32GB with 12% free RAM and 0 pagefile escalates to warning",
			snap:       makeSnap("windows", 32, 12, 0),
			thresholds: defaultThresholds,
			want:       "warning",
		},
		{
			name:       "windows 32GB with 6% free RAM and 0 pagefile escalates to critical",
			snap:       makeSnap("windows", 32, 6, 0),
			thresholds: defaultThresholds,
			want:       "critical",
		},
		{
			name: "windows custom warn=5%/crit=2% gates pagefile at 10% avail",
			snap: makeSnap("windows", 64, 15, 12),
			thresholds: HostMemoryPressureThresholds{
				SwapWarningBytes:    4 * gib,
				SwapCriticalBytes:   8 * gib,
				RAMWarningAvailPct:  5,
				RAMCriticalAvailPct: 2,
			},
			want: "normal",
		},
		{
			name: "windows custom warn=5%/crit=2% escalates with 7% avail and 12GB pagefile",
			snap: makeSnap("windows", 64, 7, 12),
			thresholds: HostMemoryPressureThresholds{
				SwapWarningBytes:    4 * gib,
				SwapCriticalBytes:   8 * gib,
				RAMWarningAvailPct:  5,
				RAMCriticalAvailPct: 2,
			},
			want: "critical",
		},
		{
			name:       "darwin 32GB with 40% free RAM and 5GB swap still escalates to warning",
			snap:       makeSnap("darwin", 32, 40, 5),
			thresholds: defaultThresholds,
			want:       "warning",
		},
		{
			name:       "darwin 32GB with 40% free RAM and 12GB swap still escalates to critical",
			snap:       makeSnap("darwin", 32, 40, 12),
			thresholds: defaultThresholds,
			want:       "critical",
		},
		{
			name:       "linux 32GB with 40% free RAM and 5GB swap still escalates to warning",
			snap:       makeSnap("linux", 32, 40, 5),
			thresholds: defaultThresholds,
			want:       "warning",
		},
		{
			name:       "linux 32GB with 40% free RAM and 12GB swap still escalates to critical",
			snap:       makeSnap("linux", 32, 40, 12),
			thresholds: defaultThresholds,
			want:       "critical",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := EvaluateHostMemoryPressure(tc.snap, tc.thresholds); got != tc.want {
				t.Fatalf("EvaluateHostMemoryPressure(%+v) = %q, want %q", tc.snap, got, tc.want)
			}
		})
	}
}
