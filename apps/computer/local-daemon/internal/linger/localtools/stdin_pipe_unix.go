//go:build !windows

package localtools

import (
	"io"
	"os/exec"
)

// attachMCPStdinPipe attaches a pollable stdin pipe to cmd. On Unix,
// exec.Cmd.StdinPipe creates an os.Pipe whose write end supports
// SetWriteDeadline and whose child read end is closed automatically by
// cmd.Start.
func attachMCPStdinPipe(cmd *exec.Cmd) (io.WriteCloser, func(), error) {
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, nil, err
	}
	return stdin, func() {}, nil
}

// platformZeroByteDeadlineWriteAmbiguous reports false on Unix because POSIX
// write(2) reports the exact byte count transferred when interrupted by a
// deadline or close.
func platformZeroByteDeadlineWriteAmbiguous(io.Writer) bool {
	return false
}
