//go:build windows

package herdrcore

import "os"

func openConfigFileNonBlocking(path string) (*os.File, error) {
	return os.Open(path)
}
