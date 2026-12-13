package main

import (
	"os"

	localprocess "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// closeInheritedFDs closes non-stdio file descriptors (Unix) or inherited
// File/Section handles (Windows) that survived parent process spawn so the
// daemon and its child runtimes never retain parent sockets or app files.
// On darwin resident daemon startups it also initializes the libsystem_malloc
// stderr guard before any subprocesses are spawned.
func closeInheritedFDs() {
	localprocess.CloseInheritedHandles()
	ensureDarwinMallocStackLoggingGuard(os.Args)
}
