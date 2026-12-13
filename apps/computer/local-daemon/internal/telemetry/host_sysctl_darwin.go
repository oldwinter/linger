//go:build darwin

package telemetry

import (
	"encoding/binary"
	"math"
	"strings"

	"golang.org/x/sys/unix"
)

func darwinSysctlString(name string) (string, bool) {
	val, err := unix.Sysctl(name)
	if err != nil {
		return "", false
	}
	trimmed := strings.TrimSpace(strings.TrimRight(val, "\x00"))
	if trimmed == "" {
		return "", false
	}
	return trimmed, true
}

func darwinSysctlUint64(name string) (uint64, bool) {
	raw, err := unix.SysctlRaw(name)
	if err != nil {
		return 0, false
	}
	return decodeDarwinSysctlUint(raw)
}

// decodeDarwinSysctlUint decodes 32-bit or 64-bit little-endian integer sysctl
// payloads returned by unix.SysctlRaw on darwin (amd64 / arm64).
func decodeDarwinSysctlUint(raw []byte) (uint64, bool) {
	switch len(raw) {
	case 4:
		return uint64(binary.LittleEndian.Uint32(raw)), true
	case 8:
		return binary.LittleEndian.Uint64(raw), true
	default:
		return 0, false
	}
}

func darwinSysctlLoadAvg() ([]float64, bool) {
	raw, err := unix.SysctlRaw("vm.loadavg")
	if err != nil {
		return nil, false
	}
	return decodeDarwinLoadAvg(raw)
}

// decodeDarwinLoadAvg decodes macOS struct loadavg from unix.SysctlRaw("vm.loadavg"):
//
//	struct loadavg {
//	    fixpt_t ldavg[3]; // 3 x uint32 (offsets 0, 4, 8)
//	    // 4-byte alignment padding on 64-bit darwin (offsets 12..15)
//	    long    fscale;   // int64 (offsets 16..23)
//	};
func decodeDarwinLoadAvg(raw []byte) ([]float64, bool) {
	if len(raw) < 24 {
		return nil, false
	}
	scale := int64(binary.LittleEndian.Uint64(raw[16:24]))
	if scale <= 0 {
		return nil, false
	}
	fscale := float64(scale)
	out := make([]float64, 3)
	for i := range 3 {
		v := float64(binary.LittleEndian.Uint32(raw[i*4:(i+1)*4])) / fscale
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return nil, false
		}
		out[i] = math.Round(v*100) / 100
	}
	return out, true
}

func darwinSysctlSwapUsage() (usedBytes, totalBytes uint64, ok bool) {
	raw, err := unix.SysctlRaw("vm.swapusage")
	if err != nil {
		return 0, 0, false
	}
	return decodeDarwinSwapUsage(raw)
}

// decodeDarwinSwapUsage decodes macOS struct xsw_usage from unix.SysctlRaw("vm.swapusage"):
//
//	struct xsw_usage {
//	    u_int64_t xsu_total;     // offsets 0..7
//	    u_int64_t xsu_avail;     // offsets 8..15
//	    u_int64_t xsu_used;      // offsets 16..23
//	    u_int32_t xsu_pagesize;  // offsets 24..27
//	    boolean_t xsu_encrypted; // offsets 28..31
//	};
func decodeDarwinSwapUsage(raw []byte) (usedBytes, totalBytes uint64, ok bool) {
	if len(raw) < 24 {
		return 0, 0, false
	}
	totalBytes = binary.LittleEndian.Uint64(raw[0:8])
	usedBytes = binary.LittleEndian.Uint64(raw[16:24])
	return usedBytes, totalBytes, true
}

func darwinSysctlMemoryPressure() (string, bool) {
	level, ok := darwinSysctlUint64("kern.memorystatus_vm_pressure_level")
	if !ok {
		return "", false
	}
	return memoryPressureLevelFromUint(level)
}

func memoryPressureLevelFromUint(level uint64) (string, bool) {
	switch level {
	case 1:
		return "normal", true
	case 2:
		return "warning", true
	case 4:
		return "critical", true
	default:
		return "", false
	}
}
