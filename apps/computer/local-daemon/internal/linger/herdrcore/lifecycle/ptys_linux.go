//go:build linux

package lifecycle

import (
	"os"
	"strconv"
	"strings"
)

const (
	linuxPTYNrPath  = "/proc/sys/kernel/pty/nr"
	linuxPTYMaxPath = "/proc/sys/kernel/pty/max"
)

// ReadPTYUsage reads Linux PTY allocation and limit from /proc/sys/kernel/pty
// without spawning any subprocess.
func ReadPTYUsage() (*PTYUsage, error) {
	return readLinuxPTYUsage(linuxPTYNrPath, linuxPTYMaxPath, os.ReadFile)
}

func readLinuxPTYUsage(
	nrPath string,
	maxPath string,
	readFile func(string) ([]byte, error),
) (*PTYUsage, error) {
	nrRaw, err := readFile(nrPath)
	if err != nil {
		return nil, err
	}
	maxRaw, err := readFile(maxPath)
	if err != nil {
		return nil, err
	}
	used, err := strconv.Atoi(strings.TrimSpace(string(nrRaw)))
	if err != nil || used < 0 {
		return nil, err
	}
	maxPTYs, err := strconv.Atoi(strings.TrimSpace(string(maxRaw)))
	if err != nil || maxPTYs <= 0 {
		return nil, err
	}
	return &PTYUsage{
		Used:    used,
		Max:     maxPTYs,
		Reserve: ComputePTYReserve(maxPTYs),
	}, nil
}
