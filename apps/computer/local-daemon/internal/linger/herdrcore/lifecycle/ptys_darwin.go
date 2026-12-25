//go:build darwin

package lifecycle

import (
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

// ReadPTYUsage reads macOS kernel PTY limits via sysctl kern.tty.ptmx_max and
// counts allocated /dev/ttys* devices without spawning any subprocess.
func ReadPTYUsage() (*PTYUsage, error) {
	return readDarwinPTYUsage(
		func() (int, error) {
			val, err := unix.SysctlUint32("kern.tty.ptmx_max")
			if err != nil {
				return 0, err
			}
			return int(val), nil
		},
		func() ([]string, error) {
			entries, err := os.ReadDir("/dev")
			if err != nil {
				return nil, err
			}
			names := make([]string, 0, len(entries))
			for _, entry := range entries {
				names = append(names, entry.Name())
			}
			return names, nil
		},
	)
}

func readDarwinPTYUsage(
	readMax func() (int, error),
	readDevNames func() ([]string, error),
) (*PTYUsage, error) {
	maxPTYs, err := readMax()
	if err != nil || maxPTYs <= 0 {
		return nil, err
	}
	names, err := readDevNames()
	if err != nil {
		return nil, err
	}
	used := countDarwinTTYS(names)
	return &PTYUsage{
		Used:    used,
		Max:     maxPTYs,
		Reserve: ComputePTYReserve(maxPTYs),
	}, nil
}

func countDarwinTTYS(devNames []string) int {
	count := 0
	for _, name := range devNames {
		if isDarwinTTYSDevice(name) {
			count++
		}
	}
	return count
}

func isDarwinTTYSDevice(name string) bool {
	rest, ok := strings.CutPrefix(name, "ttys")
	if !ok || rest == "" {
		return false
	}
	for i := 0; i < len(rest); i++ {
		if rest[i] < '0' || rest[i] > '9' {
			return false
		}
	}
	return true
}
