//go:build !darwin && !linux && !windows

package process

func readHostPhysicalRAMBytes() int64 {
	return 0
}
