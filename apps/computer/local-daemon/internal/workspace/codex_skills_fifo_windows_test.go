//go:build windows

package workspace

import "errors"

func createTestFIFO(_ string) error {
	return errors.New("FIFO not supported on Windows")
}
