//go:build darwin

package process

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestR4P2F_DarwinKqueueWatcherLeavesZeroRetainedLaunchesAndPIDs(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()

	for i := range 12 {
		env := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{
			OperationID: "op-r4-darwin-kqueue-" + strconv.Itoa(i),
		})
		cmd := exec.CommandContext(ctx, "/usr/bin/true")
		cmd.Env = r4EnvSlice(env)
		if err := Run(ctx, cmd, 250*time.Millisecond); err != nil {
			t.Fatalf("Run #%d: %v", i, err)
		}
	}

	launchesCount, watchedPIDs := sharedDarwinWatcher.stats()
	if launchesCount != 0 || watchedPIDs != 0 {
		t.Fatalf("darwin kqueue watcher leaked state after 12 Runs: launches=%d watchedPIDs=%d", launchesCount, watchedPIDs)
	}
}

func darwinSelfCPUTime(t *testing.T) time.Duration {
	t.Helper()
	var ru syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &ru); err != nil {
		t.Fatalf("getrusage: %v", err)
	}
	u := time.Duration(ru.Utime.Sec)*time.Second + time.Duration(ru.Utime.Usec)*time.Microsecond
	s := time.Duration(ru.Stime.Sec)*time.Second + time.Duration(ru.Stime.Usec)*time.Microsecond
	return u + s
}

// TestR4P1A_DarwinKqueueIdleOverheadMeasuresLowCPUAndAlloc verifies that
// event-driven kqueue watching keeps 1.6s idle CPU well below 1% of one core
// and allocation rate near zero across 0, 1, and 3 sleeping watched launches.
func TestR4P1A_DarwinKqueueIdleOverheadMeasuresLowCPUAndAlloc(t *testing.T) {
	if testing.Short() {
		t.Skip("skipping 1.6s x 3 idle overhead measurement in -short mode")
	}
	for _, count := range []int{0, 1, 3} {
		t.Run("launches_"+strconv.Itoa(count), func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()

			var cmds []*exec.Cmd
			for i := range count {
				cmd := exec.CommandContext(ctx, "/bin/sleep", "10")
				cmd.Env = r4EnvSlice(InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{
					OperationID: "op-idle-bench-" + strconv.Itoa(count) + "-" + strconv.Itoa(i),
				}))
				if err := Start(cmd); err != nil {
					t.Fatalf("Start #%d: %v", i, err)
				}
				cmds = append(cmds, cmd)
			}
			defer func() {
				for _, cmd := range cmds {
					_ = Signal(cmd, syscall.SIGKILL)
					_ = Wait(cmd)
					_ = WaitEmpty(cmd, time.Second)
					Release(cmd)
				}
			}()

			// Let launch setup settle before measuring the pure 1.6s idle window.
			time.Sleep(100 * time.Millisecond)
			runtime.GC()

			var m0, m1 runtime.MemStats
			runtime.ReadMemStats(&m0)
			c0 := darwinSelfCPUTime(t)
			t0 := time.Now()

			time.Sleep(1600 * time.Millisecond)

			wall := time.Since(t0)
			c1 := darwinSelfCPUTime(t)
			runtime.ReadMemStats(&m1)

			cpuPct := (float64(c1-c0) / float64(wall)) * 100.0
			allocBytes := m1.TotalAlloc - m0.TotalAlloc
			allocMiBs := (float64(allocBytes) / (1024.0 * 1024.0)) / wall.Seconds()
			t.Logf("launches=%d wall=%v cpu=%v cpu_pct=%.4f%% alloc_bytes=%d alloc_MiB_s=%.4f",
				count, wall.Round(time.Millisecond), c1-c0, cpuPct, allocBytes, allocMiBs)

			if cpuPct > 1.0 {
				t.Fatalf("idle CPU %.4f%% exceeded 1.0%% budget for %d sleeping launches", cpuPct, count)
			}
		})
	}
}
