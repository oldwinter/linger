//go:build !windows

package workspace

import (
	"os"
	"syscall"
)

const antigravitySeedReadFlags = os.O_RDONLY | syscall.O_NONBLOCK
