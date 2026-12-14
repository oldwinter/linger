//go:build linux

package process

import (
	"math"
	"os"
	"strconv"
	"strings"
)

func readHostPhysicalRAMBytes() int64 {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "MemTotal:") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			return 0
		}
		kb, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return 0
		}
		total := kb * 1024
		if total > math.MaxInt64 {
			return 0
		}
		return int64(total)
	}
	return 0
}
