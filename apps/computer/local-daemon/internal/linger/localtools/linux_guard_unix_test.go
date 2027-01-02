//go:build !windows

package localtools

import (
	"io"
	"os"
)

func wrapBrokenOSPipeWriterForLinuxTest(w *os.File) io.WriteCloser {
	return w
}
