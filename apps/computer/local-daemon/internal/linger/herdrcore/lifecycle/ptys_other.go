//go:build !darwin && !linux

package lifecycle

// ReadPTYUsage reports nil on platforms without POSIX PTY kernel counters.
func ReadPTYUsage() (*PTYUsage, error) {
	return nil, nil
}
