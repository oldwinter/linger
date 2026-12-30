//go:build windows

package mcpproxy

import "os"

func openSpillNoFollow(path string) (*os.File, error) { return os.Open(path) }
