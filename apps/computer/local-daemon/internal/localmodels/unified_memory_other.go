//go:build !darwin

package localmodels

func detectHostUnifiedMemory() (totalBytes, metalWorkingSetBytes uint64) {
	return 0, 0
}
