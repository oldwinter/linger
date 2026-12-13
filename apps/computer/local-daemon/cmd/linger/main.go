// Command linger provides the standalone local CLI entrypoint for LingerX.
// The same implementation is also embedded in linger-computer-daemon via argv[0]
// multi-call dispatch so desktop installations need no duplicate binary.
package main

import (
	"os"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/lingercli"
)

func main() {
	os.Exit(lingercli.RunMain(os.Args[1:]))
}
